import fs from 'node:fs/promises';
import path from 'node:path';

import type { Config } from './config.js';
import { downloadToFile } from './http.js';
import { createLogger, type Logger } from './logger.js';
import {
  discardStaged,
  placeStaged,
  stageFile,
  type Placement,
  type PublishOverrides,
  type StagedFile,
} from './publish.js';
import type { ArchiveFileRef, SongItem } from './types.js';
import { archiveDownloadUrl, describeError } from './util.js';

export class DownloadCanceledError extends Error {
  constructor(message = 'Download canceled') {
    super(message);
    this.name = 'DownloadCanceledError';
  }
}

export class ArchiveDownloadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ArchiveDownloadError';
  }
}

export interface DownloadHooks {
  /** Library directory (`MEDIA_ROOT`) that receives the pair. */
  directory: string;
  /**
   * Unsuffixed `Artist - Title` base name. The pair is published under the first base whose `.cdg`
   * and `.mp3` names are both free — `<base>`, `<base> (2)` … `<base> (50)`, then a timestamped
   * one — and never replaces an existing file.
   */
  baseName: string;
  signal: AbortSignal;
  /** Fraction in `[0, 1]` plus an ETA in seconds, when it can be estimated. */
  onProgress: (progress: number, eta?: number) => void;
  /** Verifying / moving the finished files into the library; still `downloading` on the wire. */
  onPhase: (phase: 'processing') => void;
}

export interface Downloader {
  /** Resolves with the absolute path of the published `.mp3`; its `.cdg` is the sibling with the same base. */
  download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }>;
}

export type DownloadUrlBuilder = (identifier: string, fileName: string) => string;

export interface ArchiveDownloaderOptions {
  /** Injectable for offline tests; defaults to the canonical archive.org download URL. */
  downloadUrl?: DownloadUrlBuilder;
  /** Injectable `link`/`rename` for offline tests of the no-hard-link and cross-device paths. */
  publish?: PublishOverrides;
}

/** Numbered bases ` (2)` … ` (50)` are tried before a timestamped one. */
const MAX_NUMBERED_BASE = 50;

function candidateBase(baseName: string, attempt: number): string {
  if (attempt === 1) return baseName;
  if (attempt <= MAX_NUMBERED_BASE) return `${baseName} (${attempt})`;
  return `${baseName} (${Date.now()})`;
}

/** The base must stay a single file name, so `directory` is the only place anything is written. */
function isPlainFileName(name: string): boolean {
  return (
    name.trim() !== '' && name !== '.' && name !== '..' && !name.includes('\u0000') && path.basename(name) === name
  );
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DownloadCanceledError();
}

async function fsyncFile(file: string): Promise<void> {
  const handle = await fs.open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fileSize(file: string): Promise<number | null> {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** True when any entry, including a dangling symlink, uses the name. */
async function nameTaken(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Downloads both halves of an MP3+G pair into a private job directory in `TMP_DIR`. Nothing is
 * written into the library until both files are complete, MD5-verified and fsynced.
 *
 * Publication never replaces anything: each file is staged under a job-owned hidden name in the
 * library directory and then placed under the first free `<base>.cdg` + `<base>.mp3` names — the
 * `.cdg` first and the `.mp3` last, because Karaoke Eternal scans the MP3 on `complete` and looks for
 * its CDG sidecar at that moment. A failure or cancellation takes back only what this job placed.
 */
export class ArchiveDownloader implements Downloader {
  readonly #config: Config;
  readonly #logger: Logger;
  readonly #downloadUrl: DownloadUrlBuilder;
  readonly #publish: PublishOverrides;

  constructor(config: Config, logger: Logger = createLogger(config.logLevel), options: ArchiveDownloaderOptions = {}) {
    this.#config = config;
    this.#logger = logger;
    this.#downloadUrl = options.downloadUrl ?? archiveDownloadUrl;
    this.#publish = options.publish ?? {};
  }

  async download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }> {
    const { baseName, signal, onProgress, onPhase } = hooks;
    const directory = path.resolve(hooks.directory);

    if (signal.aborted) throw new DownloadCanceledError();
    if (!isPlainFileName(baseName)) throw new ArchiveDownloadError(`Invalid song file name: "${baseName}"`);

    await fs.mkdir(directory, { recursive: true });
    await fs.mkdir(this.#config.tempDir, { recursive: true });

    const jobTemp = await fs.mkdtemp(path.join(this.#config.tempDir, 'job-'));
    const deadline = Date.now() + this.#config.downloadTimeoutMs;

    const controller = new AbortController();
    let timedOut = false;

    const onAbort = (): void => controller.abort(new DownloadCanceledError());
    signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new ArchiveDownloadError(`Download timed out after ${Math.round(this.#config.downloadTimeoutMs / 1000)}s`));
    }, this.#config.downloadTimeoutMs);
    timer.unref();

    const staged: StagedFile[] = [];
    const placed: Placement[] = [];

    try {
      const files: Array<{ file: ArchiveFileRef; temp: string }> = [
        { file: item.mp3, temp: path.join(jobTemp, 'audio.mp3') },
        { file: item.cdg, temp: path.join(jobTemp, 'lyrics.cdg') },
      ];

      const totalBytes = (item.mp3.size ?? 0) + (item.cdg.size ?? 0);
      const sizesKnown = (item.mp3.size ?? 0) > 0 && (item.cdg.size ?? 0) > 0;
      const startedAt = Date.now();

      let completedBytes = 0;

      for (const [index, entry] of files.entries()) {
        const remaining = Math.max(1_000, deadline - Date.now());

        await downloadToFile(this.#downloadUrl(item.collectionId, entry.file.name), {
          destination: entry.temp,
          expectedSize: entry.file.size,
          expectedMd5: entry.file.md5,
          timeoutMs: remaining,
          attempts: this.#config.downloadRetries + 1,
          signal: controller.signal,
          onProgress: ({ downloaded, total }) => {
            const fileTotal = total ?? entry.file.size;

            let progress: number;
            if (sizesKnown) {
              progress = (completedBytes + downloaded) / totalBytes;
            } else {
              const fraction = fileTotal !== null && fileTotal > 0 ? downloaded / fileTotal : 0;
              progress = (index + fraction) / files.length;
            }

            const elapsedSeconds = Math.max(1, (Date.now() - startedAt) / 1000);
            const speed = (completedBytes + downloaded) / elapsedSeconds;
            const eta = sizesKnown && speed > 0 ? Math.round((totalBytes - completedBytes - downloaded) / speed) : undefined;

            onProgress(progress, eta !== undefined && eta >= 0 ? eta : undefined);
          },
        });

        const size = await fileSize(entry.temp);
        if (size === null || size <= 0) {
          throw new ArchiveDownloadError(`archive.org returned an empty file for ${entry.file.name}`);
        }
        completedBytes += size;
      }

      const [audio, lyrics] = files;
      if (audio === undefined || lyrics === undefined) {
        throw new ArchiveDownloadError('The MP3+G pair is incomplete');
      }

      onPhase('processing');

      for (const entry of files) await fsyncFile(entry.temp);
      throwIfAborted(controller.signal);

      // Job-owned hidden names in the library directory; no song name is touched yet.
      const stagedLyrics = await stageFile(lyrics.temp, directory, this.#publish);
      staged.push(stagedLyrics);
      const stagedAudio = await stageFile(audio.temp, directory, this.#publish);
      staged.push(stagedAudio);

      const mp3Path = await this.#placePair(directory, baseName, stagedLyrics, stagedAudio, placed, controller.signal);
      throwIfAborted(controller.signal);

      // Both names are published; dropping the staging names is housekeeping only.
      for (const placement of placed) {
        await placement.finalize().catch((error: unknown) => {
          this.#logger.warn('could not remove a staging file', {
            path: placement.target,
            error: describeError(error),
          });
        });
      }

      this.#logger.info('archive download complete', {
        id: item.id,
        path: mp3Path,
        bytes: completedBytes,
      });

      return { path: mp3Path };
    } catch (error) {
      // Newest first, so the MP3 leaves the library before its CDG. Only names that still refer to
      // this job's staged files are removed.
      for (const placement of [...placed].reverse()) await placement.undo().catch(() => undefined);
      for (const file of staged) await discardStaged(file).catch(() => undefined);

      if (signal.aborted) throw new DownloadCanceledError();
      if (timedOut) {
        throw new ArchiveDownloadError(
          `Download timed out after ${Math.round(this.#config.downloadTimeoutMs / 1000)}s`,
        );
      }
      if (error instanceof DownloadCanceledError) throw error;

      this.#logger.warn('archive download failed', { id: item.id, error: describeError(error) });
      throw new ArchiveDownloadError(`Download failed: ${describeError(error)}`, { cause: error });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      await fs.rm(jobTemp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Claims the first base whose `.cdg` and `.mp3` names are both free, CDG first, without ever
   * replacing an existing entry. When the MP3 name turns out to be taken, this job's CDG is taken
   * back and the next base is tried. Every placement is recorded in `placed` for the caller's undo.
   */
  async #placePair(
    directory: string,
    baseName: string,
    lyrics: StagedFile,
    audio: StagedFile,
    placed: Placement[],
    signal: AbortSignal,
  ): Promise<string> {
    for (let attempt = 1; attempt <= MAX_NUMBERED_BASE + 1; attempt += 1) {
      throwIfAborted(signal);

      const base = candidateBase(baseName, attempt);
      const mp3Path = path.join(directory, `${base}.mp3`);

      // Only a hint (the placements below decide): keeps this job's CDG from appearing, even
      // briefly, next to somebody else's MP3.
      if (await nameTaken(mp3Path)) continue;

      const cdg = await placeStaged(lyrics, path.join(directory, `${base}.cdg`), this.#publish);
      if (cdg === null) continue;
      placed.push(cdg);

      const mp3 = await placeStaged(audio, mp3Path, this.#publish);
      if (mp3 === null) {
        await cdg.undo();
        placed.pop();
        continue;
      }
      placed.push(mp3);

      return mp3Path;
    }

    throw new ArchiveDownloadError(`No free file name for "${baseName}"`);
  }
}

/**
 * Removes job directories left behind by a crash. Only directories older than `maxAgeMs` are
 * touched, so a second provider instance sharing TMP_DIR is not disturbed.
 */
export async function cleanupStaleJobs(tempDir: string, maxAgeMs = 3_600_000): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(tempDir);
  } catch {
    return 0;
  }

  let removed = 0;
  const cutoff = Date.now() - maxAgeMs;

  for (const name of entries) {
    if (!name.startsWith('job-')) continue;

    const full = path.join(tempDir, name);
    const stat = await fs.stat(full).catch(() => null);
    if (stat === null || !stat.isDirectory() || stat.mtimeMs > cutoff) continue;

    await fs.rm(full, { recursive: true, force: true }).catch(() => undefined);
    removed += 1;
  }

  return removed;
}
