import fs from 'node:fs/promises';
import path from 'node:path';

import type { Config } from './config.js';
import { downloadToFile } from './http.js';
import { createLogger, type Logger } from './logger.js';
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
  /** Final absolute path of the `.mp3`; the `.cdg` is written next to it with the same base name. */
  destinationPath: string;
  signal: AbortSignal;
  /** Fraction in `[0, 1]` plus an ETA in seconds, when it can be estimated. */
  onProgress: (progress: number, eta?: number) => void;
  /** Verifying / moving the finished files into the library; still `downloading` on the wire. */
  onPhase: (phase: 'processing') => void;
}

export interface Downloader {
  download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }>;
}

export type DownloadUrlBuilder = (identifier: string, fileName: string) => string;

export interface ArchiveDownloaderOptions {
  /** Injectable for offline tests; defaults to the canonical archive.org download URL. */
  downloadUrl?: DownloadUrlBuilder;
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

/** Atomic move; a cross-device copy is staged as `.part` first so a crash cannot leave a partial library file. */
async function moveIntoPlace(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;

    const partial = `${to}.part`;
    await fs.copyFile(from, partial);
    await fsyncFile(partial);
    await fs.rename(partial, to);
    await fs.unlink(from);
  }
}

function replaceExtension(file: string, extension: string): string {
  return `${file.slice(0, file.length - path.extname(file).length)}${extension}`;
}

/**
 * Downloads both halves of an MP3+G pair. The `.cdg` is moved into the library first and the `.mp3`
 * last, because Karaoke Eternal scans the MP3 and looks for its CDG sidecar when it handles the
 * `complete` event: by then both files must already be in place.
 *
 * Nothing is written into the library until both files are complete and MD5-verified; the transfer
 * runs in `TMP_DIR` and is fsynced before the atomic rename.
 */
export class ArchiveDownloader implements Downloader {
  readonly #config: Config;
  readonly #logger: Logger;
  readonly #downloadUrl: DownloadUrlBuilder;

  constructor(config: Config, logger: Logger = createLogger(config.logLevel), options: ArchiveDownloaderOptions = {}) {
    this.#config = config;
    this.#logger = logger;
    this.#downloadUrl = options.downloadUrl ?? archiveDownloadUrl;
  }

  async download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }> {
    const { destinationPath, signal, onProgress, onPhase } = hooks;

    if (signal.aborted) throw new DownloadCanceledError();

    const destinationDir = path.dirname(destinationPath);
    const cdgPath = replaceExtension(destinationPath, '.cdg');

    await fs.mkdir(destinationDir, { recursive: true });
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

    const moved: string[] = [];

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

      // Refuse to clobber a file that appeared after the destination was resolved.
      for (const target of [cdgPath, destinationPath]) {
        if ((await fileSize(target)) !== null) {
          throw new ArchiveDownloadError(`Refusing to overwrite an existing file: ${target}`);
        }
      }

      // CDG first: an MP3 without its sidecar must never become visible to the library scanner.
      await moveIntoPlace(lyrics.temp, cdgPath);
      moved.push(cdgPath);

      await moveIntoPlace(audio.temp, destinationPath);
      moved.push(destinationPath);

      this.#logger.info('archive download complete', {
        id: item.id,
        path: destinationPath,
        bytes: completedBytes,
      });

      return { path: destinationPath };
    } catch (error) {
      for (const target of moved) {
        await fs.rm(target, { force: true }).catch(() => undefined);
      }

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
