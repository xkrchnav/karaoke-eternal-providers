import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';

export const USER_AGENT =
  'karaoke-eternal-archive-provider/0.1.0 (self-hosted Karaoke Eternal song provider)';

const DEFAULT_MAX_JSON_BYTES = 64 * 1024 * 1024;
const RETRY_AFTER_CAP_MS = 30_000;

/** A non-2xx response from archive.org. `retryAfterMs` comes from the Retry-After header, if any. */
export class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** The per-request timeout fired. Retryable, unlike a caller-initiated abort. */
export class RequestTimeoutError extends Error {
  constructor() {
    super(`Request timed out`);
    this.name = 'RequestTimeoutError';
  }
}

/** The transfer ended short of the advertised size. Retryable, and resumes from the partial file. */
export class IncompleteDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncompleteDownloadError';
  }
}

/** The MD5 from the metadata document does not match the bytes on disk. Retryable from scratch. */
export class ChecksumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChecksumError';
  }
}

export interface GetJsonOptions {
  timeoutMs: number;
  /** Total attempts, including the first one. */
  attempts: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface DownloadProgress {
  /** Bytes on disk, including a resumed prefix. */
  downloaded: number;
  /** Full resource size when known. */
  total: number | null;
}

export interface DownloadToFileOptions {
  destination: string;
  expectedSize?: number | null;
  expectedMd5?: string | null;
  /** Per-attempt timeout for the whole body transfer. */
  timeoutMs: number;
  /** Total attempts, including the first one. */
  attempts: number;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof RequestTimeoutError) return true;
  if (error instanceof IncompleteDownloadError) return true;
  if (error instanceof ChecksumError) return true;

  if (error instanceof HttpError) {
    return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError') return false;

    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN' || code === 'ENOTFOUND') {
      return true;
    }

    return /fetch failed|network|socket|terminated|other side closed|timed? ?out/i.test(error.message);
  }

  return false;
}

function backoffMs(attempt: number, error: unknown): number {
  if (error instanceof HttpError && error.retryAfterMs !== undefined) {
    return Math.min(RETRY_AFTER_CAP_MS, error.retryAfterMs);
  }

  const base = Math.min(8_000, 500 * 2 ** attempt);
  return base + Math.floor(Math.random() * 250);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('The operation was aborted'));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('The operation was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Creates an abort signal that also aborts when the caller's signal does or the timeout fires. */
function withTimeout(
  timeoutMs: number,
  signal: AbortSignal | undefined,
): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new RequestTimeoutError());
  }, timeoutMs);
  timer.unref();

  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted === true) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);

  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());

  return undefined;
}

function responseError(url: string, status: number, retryAfter: string | null, body: string): HttpError {
  const detail = body.trim().replace(/\s+/g, ' ').slice(0, 200);
  const suffix = detail === '' ? '' : `: ${detail}`;
  return new HttpError(`archive.org responded HTTP ${status} for ${url}${suffix}`, status, parseRetryAfter(retryAfter));
}

async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Response is too large (${declared} bytes, limit ${maxBytes})`);
  }

  const body = response.body;
  if (body === null) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done === true) break;
      if (value === undefined) continue;

      total += value.byteLength;
      if (total > maxBytes) throw new Error(`Response is too large (limit ${maxBytes} bytes)`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function getJsonOnce<T>(url: string, options: GetJsonOptions): Promise<T> {
  const timeout = withTimeout(options.timeoutMs, options.signal);

  try {
    const response = await fetch(url, {
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        'accept-encoding': 'gzip, deflate',
      },
      redirect: 'follow',
      signal: timeout.signal,
    });

    if (!response.ok) {
      const body = await readTextLimited(response, 4_096).catch(() => '');
      throw responseError(url, response.status, response.headers.get('retry-after'), body);
    }

    const text = await readTextLimited(response, options.maxBytes ?? DEFAULT_MAX_JSON_BYTES);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`archive.org returned invalid JSON for ${url}`);
    }
  } catch (error) {
    if (timeout.timedOut()) throw new RequestTimeoutError();
    if (options.signal?.aborted === true) throw new Error('The operation was aborted');
    throw error;
  } finally {
    timeout.dispose();
  }
}

/**
 * GETs and parses a JSON document, retrying transient failures (timeouts, network errors, 429 and
 * 5xx) with exponential backoff. A caller abort is never retried.
 */
export async function getJson<T>(url: string, options: GetJsonOptions): Promise<T> {
  const attempts = Math.max(1, options.attempts);
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await getJsonOnce<T>(url, options);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || options.signal?.aborted === true || attempt === attempts - 1) throw error;
      await sleep(backoffMs(attempt, error), options.signal);
    }
  }

  throw lastError;
}

interface ContentRange {
  start: number;
  total: number | null;
}

function parseContentRange(header: string | null): ContentRange | null {
  if (header === null) return null;

  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (match === null) return null;

  const start = Number(match[1]);
  const totalRaw = match[3];
  const total = totalRaw === undefined || totalRaw === '*' ? null : Number(totalRaw);

  if (!Number.isFinite(start)) return null;
  return { start, total: total !== null && Number.isFinite(total) ? total : null };
}

async function existingBytes(file: string): Promise<number> {
  try {
    const stat = await fsPromises.stat(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/**
 * One transfer attempt. Resumes from an existing partial file with a Range request; a server that
 * ignores the range restarts the file from zero.
 */
async function downloadOnce(url: string, options: DownloadToFileOptions): Promise<number> {
  const partial = await existingBytes(options.destination);
  const timeout = withTimeout(options.timeoutMs, options.signal);

  const headers: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept: '*/*',
    // No compression: the byte count must match the advertised file size.
    'accept-encoding': 'identity',
  };
  if (partial > 0) headers.range = `bytes=${partial}-`;

  try {
    const response = await fetch(url, { headers, redirect: 'follow', signal: timeout.signal });

    if (response.status === 416) {
      // The partial already covers the whole resource; let the caller's checksum decide.
      if (options.expectedSize !== null && options.expectedSize !== undefined && partial === options.expectedSize) {
        return partial;
      }
      await fsPromises.rm(options.destination, { force: true });
      throw new IncompleteDownloadError(`Stale partial file for ${url}; restarting`);
    }

    if (!response.ok) {
      const body = await readTextLimited(response, 4_096).catch(() => '');
      throw responseError(url, response.status, response.headers.get('retry-after'), body);
    }

    let start = 0;
    let total: number | null = null;

    if (response.status === 206) {
      const range = parseContentRange(response.headers.get('content-range'));
      start = range?.start ?? partial;
      total = range?.total ?? null;

      if (start !== partial) {
        await fsPromises.rm(options.destination, { force: true });
        throw new IncompleteDownloadError(`Range mismatch for ${url}; restarting`);
      }
    } else {
      // 200: the server sent the whole file, even if a range was requested.
      start = 0;
      const declared = Number(response.headers.get('content-length'));
      total = Number.isFinite(declared) && declared >= 0 ? declared : null;
    }

    if (total === null && options.expectedSize !== null && options.expectedSize !== undefined) {
      total = options.expectedSize;
    }

    const body = response.body;
    if (body === null) throw new IncompleteDownloadError(`Empty response body for ${url}`);

    const handle = await fsPromises.open(options.destination, start > 0 ? 'r+' : 'w');
    let downloaded = 0;

    try {
      const reader = body.getReader();

      for (;;) {
        const { value, done } = await reader.read();
        if (done === true) break;
        if (value === undefined) continue;

        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(
            value,
            offset,
            value.byteLength - offset,
            start + downloaded + offset,
          );
          if (bytesWritten <= 0) throw new IncompleteDownloadError(`Short write while downloading ${url}`);
          offset += bytesWritten;
        }

        downloaded += offset;
        options.onProgress?.({ downloaded: start + downloaded, total });
      }

      await handle.sync();
    } finally {
      await handle.close();
    }

    const finalSize = start + downloaded;
    if (total !== null && finalSize !== total) {
      throw new IncompleteDownloadError(`Incomplete transfer for ${url}: ${finalSize} of ${total} bytes`);
    }

    return finalSize;
  } catch (error) {
    if (timeout.timedOut()) throw new RequestTimeoutError();
    if (options.signal?.aborted === true) throw new Error('The operation was aborted');
    throw error;
  } finally {
    timeout.dispose();
  }
}

export async function md5File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('md5');
    const stream = fs.createReadStream(file);

    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Downloads one file, resuming partial transfers between attempts and verifying the metadata MD5
 * when one is known. The final file exists only after a complete, verified transfer.
 */
export async function downloadToFile(url: string, options: DownloadToFileOptions): Promise<{ bytes: number }> {
  const attempts = Math.max(1, options.attempts);
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const bytes = await downloadOnce(url, options);

      if (options.expectedMd5 !== null && options.expectedMd5 !== undefined) {
        const actual = await md5File(options.destination);
        if (actual !== options.expectedMd5) {
          await fsPromises.rm(options.destination, { force: true });
          throw new ChecksumError(
            `MD5 mismatch for ${url}: expected ${options.expectedMd5}, got ${actual}`,
          );
        }
      }

      return { bytes };
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || options.signal?.aborted === true || attempt === attempts - 1) throw error;
      await sleep(backoffMs(attempt, error), options.signal);
    }
  }

  throw lastError;
}
