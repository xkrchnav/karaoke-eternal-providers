import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { Config } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { candidateFilenames, discardStaged, publishFirstFree, stageFile, type StagedFile } from './publish.js';
import type { SongItem } from './types.js';
import { VIDEO_ID_RE, apiTitle, deriveArtist, extractVideoId, isInside } from './util.js';

export const SOURCE_NAME = 'YouTube';

/** yt-dlp writes merged files itself, so a missing ffmpeg surfaces only as a text error. */
export class YtDlpError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'YtDlpError';
  }
}

export class BotChallengeError extends YtDlpError {
  constructor(message: string) {
    super(message);
    this.name = 'BotChallengeError';
  }
}

export class DownloadCanceledError extends Error {
  constructor(message = 'Download canceled') {
    super(message);
    this.name = 'DownloadCanceledError';
  }
}

export interface DownloadHooks {
  /** Library directory the finished file is published into (MEDIA_ROOT). */
  directory: string;
  /** Preferred plain file name such as `Artist - Title.mp4`; ` (2)`, ` (3)`, … are used when it is taken. */
  filename: string;
  signal: AbortSignal;
  /** Fraction in `[0, 1]` plus yt-dlp's ETA in seconds, when known. */
  onProgress: (progress: number, eta?: number) => void;
  /** Remuxing / publishing; keeps reporting `downloading` on the wire. */
  onPhase: (phase: 'processing') => void;
}

export interface Downloader {
  search(query: string, options?: { signal?: AbortSignal; limit?: number }): Promise<SongItem[]>;
  probe(id: string, options?: { signal?: AbortSignal }): Promise<SongItem>;
  /** Resolves with the absolute path the file was actually published to. */
  download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }>;
}

interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
  maxBufferBytes?: number;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const PROGRESS_PREFIX = '@@PROGRESS@@';
const PROGRESS_TEMPLATE = [
  'download:' + PROGRESS_PREFIX,
  'downloaded=%(progress.downloaded_bytes)s',
  'total=%(progress.total_bytes)s',
  'estimate=%(progress.total_bytes_estimate)s',
  'percent=%(progress._percent_str)s',
  'eta=%(progress.eta)s',
].join('\t');

const MEDIA_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4a', '.mp3']);

/**
 * Does the output look like YouTube's "prove you are not a bot" wall?
 * This is what we retry with alternate player clients instead of using cookies.
 */
export function isBotChallenge(output: string): boolean {
  return [
    /sign in to confirm (?:that )?you(?:'|’|&#39;)re not a bot/i,
    /confirm you(?:'|’|&#39;)re not a bot/i,
    /this video requires login/i,
    /http error 403/i,
    /too many requests/i,
  ].some((pattern) => pattern.test(output));
}

const ANSI_RE = /\u001b\[[0-9;]*m/g;

export function stripAnsi(value: string): string {
  return value.replace(ANSI_RE, '');
}

/** Parses one `--progress-template` line, or returns `null` for anything else. */
export function parseProgressLine(line: string): { progress: number; eta?: number } | null {
  const marker = line.indexOf(PROGRESS_PREFIX);
  if (marker === -1) return null;

  const payload = stripAnsi(line.slice(marker + PROGRESS_PREFIX.length)).trim();
  const fields = new Map<string, string>();

  for (const token of payload.split('\t')) {
    const separator = token.indexOf('=');
    if (separator > 0) fields.set(token.slice(0, separator).trim(), token.slice(separator + 1).trim());
  }

  const numeric = (name: string): number | undefined => {
    const raw = fields.get(name);
    if (raw === undefined || raw === '' || raw === 'NA' || raw === 'None') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };

  const downloaded = numeric('downloaded');
  const total = numeric('total') ?? numeric('estimate');

  let progress: number | undefined;
  if (downloaded !== undefined && total !== undefined && total > 0) {
    progress = downloaded / total;
  } else {
    const percent = fields.get('percent');
    if (percent !== undefined) {
      const parsed = Number.parseFloat(percent);
      if (Number.isFinite(parsed)) progress = parsed / 100;
    }
  }

  if (progress === undefined) return null;

  const eta = numeric('eta');
  return {
    progress: Math.max(0, Math.min(1, progress)),
    ...(eta === undefined ? {} : { eta: Math.round(eta) }),
  };
}

function summarize(output: string): string {
  const lines = output
    .split('\n')
    .map((line) => stripAnsi(line).trim())
    .filter((line) => line.startsWith('ERROR:') || line.startsWith('WARNING:'));

  const errors = lines.filter((line) => line.startsWith('ERROR:'));
  const chosen = (errors.length > 0 ? errors : lines).slice(-2);

  const text = chosen.join(' ').replace(/^(ERROR|WARNING):\s*/g, '').trim();
  return text.length > 0 ? text.slice(0, 500) : 'yt-dlp exited without an error message';
}

function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid === undefined) return;

  if (process.platform === 'win32') {
    // yt-dlp spawns ffmpeg; on Windows the whole tree has to die.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }

  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  timer.unref();
}

/**
 * Finds the file yt-dlp produced inside the job's private output directory. The printed
 * `after_move:filepath` is used only when it resolves inside `outputDir` and is a regular file;
 * otherwise the newest regular media file directly inside `outputDir` is used. Nothing outside
 * that directory (in particular the media library) is ever returned.
 */
export async function locateJobOutput(stdout: string, outputDir: string): Promise<string | null> {
  const root = await fs.realpath(outputDir).catch(() => null);
  if (root === null) return null;

  const printed = stdout
    .split('\n')
    .map((line) => stripAnsi(line).trim())
    .filter((line) => line !== '' && !line.includes(PROGRESS_PREFIX))
    .filter((line) => line.startsWith('/') || /^[A-Za-z]:[\\/]/.test(line))
    .reverse()
    .find((line) => path.isAbsolute(line));

  if (printed !== undefined) {
    const stats = await fs.lstat(printed).catch(() => null);
    const resolved = stats?.isFile() === true ? await fs.realpath(printed).catch(() => null) : null;
    if (resolved !== null && isInside(root, resolved)) return resolved;
  }

  let newest: { file: string; mtimeMs: number } | null = null;
  for (const name of await fs.readdir(root)) {
    if (!MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    const file = path.join(root, name);
    const stats = await fs.lstat(file).catch(() => null);
    if (stats?.isFile() !== true) continue;
    if (newest === null || stats.mtimeMs > newest.mtimeMs) newest = { file, mtimeMs: stats.mtimeMs };
  }

  return newest?.file ?? null;
}

/**
 * yt-dlp/ffmpeg bridge.
 *
 * Every argument is passed as an array element, never through a shell, and the URL is
 * always the last argument after `--`, so a query or id can never become an option.
 */
export class YtDlpDownloader implements Downloader {
  readonly #config: Config;
  readonly #logger: Logger;

  constructor(config: Config, logger: Logger = createLogger(config.logLevel)) {
    this.#config = config;
    this.#logger = logger;
  }

  async search(query: string, options: { signal?: AbortSignal; limit?: number } = {}): Promise<SongItem[]> {
    const term = this.#searchTerm(query);
    const limit = options.limit ?? this.#config.searchLimit;
    const args = [
      ...this.#commonArgs(),
      '--dump-single-json',
      '--flat-playlist',
      '--skip-download',
      '--no-warnings',
      '--',
      `ytsearch${limit}:${term}`,
    ];

    const result = await this.#runWithFallback(args, {
      timeoutMs: this.#config.searchTimeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.code !== 0) throw this.#errorFor('search', result);

    const parsed = this.#parseJson(result.stdout);
    const entries: unknown[] = Array.isArray(parsed?.entries) ? parsed.entries : parsed ? [parsed] : [];

    const items: SongItem[] = [];
    const seen = new Set<string>();

    for (const entry of entries) {
      const item = this.#toItem(entry);
      if (item === null || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }

    return items;
  }

  async probe(id: string, options: { signal?: AbortSignal } = {}): Promise<SongItem> {
    const videoId = extractVideoId(id);
    if (videoId === null) throw new YtDlpError(`Not a valid YouTube video id: "${id}"`);

    const args = [
      ...this.#commonArgs(),
      '--dump-single-json',
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--',
      this.#watchUrl(videoId),
    ];

    const result = await this.#runWithFallback(args, {
      timeoutMs: this.#config.searchTimeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.code !== 0) throw this.#errorFor('probe', result);

    const parsed = this.#parseJson(result.stdout);
    const item = this.#toItem(Array.isArray(parsed?.entries) ? parsed.entries[0] : parsed);
    if (item === null) throw new YtDlpError(`YouTube returned no playable video for "${videoId}"`);

    return item;
  }

  async download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }> {
    const { directory, filename, signal, onProgress, onPhase } = hooks;

    await fs.mkdir(directory, { recursive: true });
    await fs.mkdir(this.#config.tempDir, { recursive: true });

    // yt-dlp only ever writes inside this private job directory; the library is touched
    // solely by the no-replace publication at the end.
    const jobTemp = await fs.mkdtemp(path.join(this.#config.tempDir, 'job-'));
    const outputDir = path.join(jobTemp, 'out');
    const workDir = path.join(jobTemp, 'work');
    let staged: StagedFile | undefined;

    let processing = false;
    const markProcessing = (): void => {
      if (processing) return;
      processing = true;
      onPhase('processing');
    };

    const args = [
      ...this.#commonArgs(),
      '--no-simulate',
      '--newline',
      '--progress',
      '--progress-template',
      PROGRESS_TEMPLATE,
      '--print',
      'after_move:filepath',
      '--paths',
      `temp:${workDir}`,
      '--paths',
      `home:${outputDir}`,
      '--output',
      '%(id)s.%(ext)s',
      '--format',
      this.#formatSelector(),
      '--merge-output-format',
      'mp4',
      '--force-overwrites',
      '--no-playlist',
      '--',
      this.#watchUrl(item.id),
    ];

    try {
      await fs.mkdir(outputDir);
      await fs.mkdir(workDir);

      const result = await this.#runWithFallback(args, {
        timeoutMs: this.#config.downloadTimeoutMs,
        signal,
        onLine: (line) => {
          const progress = parseProgressLine(line);
          if (progress === null) return;
          onProgress(progress.progress, progress.eta);
        },
      });

      if (result.code !== 0) throw this.#errorFor('download', result);

      markProcessing();

      let produced = await locateJobOutput(result.stdout, outputDir);
      if (produced === null) throw new YtDlpError('yt-dlp finished but no media file was produced');

      if (path.extname(produced).toLowerCase() !== '.mp4') {
        // Convert inside the scratch directory: a half-written file must never appear
        // in the media folder, where Karaoke Eternal's scanner could pick it up.
        const converted = path.join(jobTemp, 'converted.mp4');
        await this.#transcodeToMp4(produced, converted, signal);
        produced = converted;
      }

      staged = await stageFile(produced, directory);
      const published = await publishFirstFree(staged, directory, candidateFilenames(filename));
      return { path: published };
    } finally {
      // After a successful publication this is a no-op; after a failure it removes our staging file.
      const leftover = staged;
      if (leftover !== undefined) {
        await discardStaged(leftover).catch((error: unknown) => {
          this.#logger.warn('could not remove a staging file', {
            path: leftover.path,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      await fs.rm(jobTemp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  #searchTerm(query: string): string {
    const trimmed = query.trim();
    const suffix = this.#config.searchSuffix;

    if (suffix === '' || trimmed.toLowerCase().includes(suffix.toLowerCase())) return trimmed;
    return `${trimmed} ${suffix}`;
  }

  #watchUrl(videoId: string): string {
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  #commonArgs(): string[] {
    const args = [
      '--ignore-config',
      '--no-playlist',
      '--no-mtime',
      '--socket-timeout',
      '15',
      '--retries',
      '3',
      '--fragment-retries',
      '3',
    ];

    if (this.#config.proxy !== undefined) args.push('--proxy', this.#config.proxy);
    if (this.#config.cookiesFile !== undefined) args.push('--cookies', this.#config.cookiesFile);
    if (this.#config.ffmpegPath !== undefined) args.push('--ffmpeg-location', this.#config.ffmpegPath);

    for (const extra of this.#config.extractorArgs) args.push('--extractor-args', extra);

    if (this.#config.poTokenProviderUrl !== undefined) {
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${this.#config.poTokenProviderUrl}`);
    }

    return args;
  }

  /** Prefers H.264 + AAC in MP4, because browsers play that without transcoding. */
  #formatSelector(): string {
    const height = this.#config.maxHeight > 0 ? `[height<=${this.#config.maxHeight}]` : '';
    return [
      `bv*[ext=mp4][vcodec^=avc1]${height}+ba[ext=m4a]`,
      `bv*[ext=mp4]${height}+ba[ext=m4a]`,
      `b[ext=mp4]${height}`,
      'bv*+ba/b',
    ].join('/');
  }

  #parseJson(stdout: string): Record<string, unknown> | null {
    const text = stdout.trim();
    if (text === '') return null;

    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      // `--dump-single-json` should only print JSON; be resilient to leading log lines.
      const start = text.indexOf('{');
      if (start === -1) return null;
      try {
        return JSON.parse(text.slice(start)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }

  #toItem(entry: unknown): SongItem | null {
    if (typeof entry !== 'object' || entry === null) return null;
    const info = entry as Record<string, unknown>;

    const id = typeof info.id === 'string' ? info.id : '';
    if (!VIDEO_ID_RE.test(id)) return null;
    if (info.live_status === 'is_live' || info.live_status === 'is_upcoming') return null;

    const title = apiTitle(typeof info.track === 'string' && info.track.trim() !== '' ? info.track : info.title);
    const artist = deriveArtist(info);
    const duration = typeof info.duration === 'number' && Number.isFinite(info.duration) ? Math.round(info.duration) : undefined;

    return {
      id,
      title,
      artist,
      source: SOURCE_NAME,
      iconUrl: this.#config.iconUrl,
      ...(duration === undefined ? {} : { duration }),
      webpageUrl: this.#watchUrl(id),
    };
  }

  async #transcodeToMp4(source: string, destination: string, signal: AbortSignal): Promise<void> {
    const ffmpeg = this.#config.ffmpegPath ?? 'ffmpeg';
    const base = ['-hide_banner', '-loglevel', 'error', '-y', '-i', source];

    const remux = await this.#runProcess(ffmpeg, [...base, '-c', 'copy', '-movflags', '+faststart', destination], {
      timeoutMs: 10 * 60_000,
      signal,
    });

    if (remux.code === 0) return;

    this.#logger.warn('Remux failed, falling back to a full transcode', { source, error: summarize(remux.stderr) });

    const transcode = await this.#runProcess(
      ffmpeg,
      [
        ...base,
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        destination,
      ],
      { timeoutMs: 30 * 60_000, signal },
    );

    if (transcode.code !== 0) {
      throw new YtDlpError(`ffmpeg could not convert the video to MP4: ${summarize(transcode.stderr)}`);
    }
  }

  async #runProcess(binary: string, args: string[], options: RunOptions): Promise<RunResult> {
    const { timeoutMs, signal, onLine, maxBufferBytes = 8 * 1024 * 1024 } = options;

    return new Promise<RunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        reject(new YtDlpError(`Failed to start ${binary}: ${(error as Error).message}`));
        return;
      }

      let settled = false;
      let stdout = '';
      let stderr = '';
      let buffer = '';
      let timedOut = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        action();
      };

      const onAbort = (): void => {
        killProcessTree(child);
        finish(() => reject(new DownloadCanceledError()));
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
      timer.unref();

      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');

      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < maxBufferBytes) stdout += chunk;
        if (onLine === undefined) return;

        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          const line = buffer.slice(0, index).replace(/\r$/, '');
          buffer = buffer.slice(index + 1);
          onLine(line);
          index = buffer.indexOf('\n');
        }
      });

      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < maxBufferBytes) stderr += chunk;
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        const message =
          error.code === 'ENOENT'
            ? `${binary} was not found. Install it or set ${binary === 'ffmpeg' ? 'FFMPEG_PATH' : 'YTDLP_PATH'}.`
            : `Failed to run ${binary}: ${error.message}`;
        finish(() => reject(new YtDlpError(message)));
      });

      child.on('close', (code) => {
        if (settled) return;
        if (buffer !== '' && onLine !== undefined) onLine(buffer.replace(/\r$/, ''));

        if (timedOut) {
          finish(() => reject(new YtDlpError(`${binary} timed out after ${Math.round(timeoutMs / 1_000)}s`)));
          return;
        }

        finish(() => resolve({ code: code ?? -1, stdout, stderr }));
      });
    });
  }

  /**
   * Runs yt-dlp once; if YouTube answers with a bot check, retries with alternate
   * player clients. No cookies, no account: only the extractor changes.
   */
  async #runWithFallback(args: string[], options: RunOptions): Promise<RunResult> {
    const attempts: string[][] = [args];

    const hasClientOverride = this.#config.extractorArgs.some((value) => value.includes('player_client'));
    if (!hasClientOverride) {
      for (const clients of ['tv,web_safari', 'android_vr']) {
        attempts.push([...args, '--extractor-args', `youtube:player_client=${clients}`]);
      }
    }

    let last: RunResult | undefined;

    for (const [index, attempt] of attempts.entries()) {
      const result = await this.#runProcess(this.#config.ytDlpPath, attempt, options);
      last = result;

      if (result.code === 0) return result;

      const output = `${result.stderr}\n${result.stdout}`;
      if (!isBotChallenge(output)) return result;
      if (index === attempts.length - 1) break;

      this.#logger.warn('YouTube requested a bot check, retrying with a different player client', {
        attempt: index + 1,
      });
    }

    return last as RunResult;
  }

  #errorFor(kind: 'search' | 'probe' | 'download', result: RunResult): YtDlpError {
    const output = `${result.stderr}\n${result.stdout}`;

    if (isBotChallenge(output)) {
      return new BotChallengeError(
        'YouTube requested a sign-in to prove this client is not a bot. ' +
          'Run a bgutil PO token provider and set YTDLP_PO_TOKEN_PROVIDER_URL, or set YTDLP_PROXY. ' +
          'This provider never uses account cookies.',
      );
    }

    if (/ffmpeg (?:is )?not (?:found|installed)|ffmpeg-location|merging of multiple formats/i.test(output)) {
      return new YtDlpError('ffmpeg is required to merge the video and audio streams. Install ffmpeg or set FFMPEG_PATH.');
    }

    const detail = summarize(output);
    switch (kind) {
      case 'search':
        return new YtDlpError(`YouTube search failed: ${detail}`);
      case 'probe':
        return new YtDlpError(`Could not read video metadata: ${detail}`);
      case 'download':
        return new YtDlpError(`Download failed: ${detail}`);
    }
  }
}
