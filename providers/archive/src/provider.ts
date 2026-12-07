import path from 'node:path';

import { Router, type NextFunction, type Request, type Response } from 'express';

import { ArchiveCatalog, type CatalogStats } from './catalog.js';
import type { Config } from './config.js';
import { DownloadCanceledError, type Downloader } from './downloader.js';
import { createLogger, type Logger } from './logger.js';
import { DownloadStore, type Download } from './status.js';
import { TrackedSongsFilter, type TrackableResult } from './tracker.js';
import type { DiscoveryResponse, DownloadState, SongItem, SongSearchResult } from './types.js';
import {
  buildSongBase,
  describeError,
  fileExists,
  findReusablePair,
  hashApiKey,
  parseSince,
  safeEqual,
} from './util.js';

declare module 'express-serve-static-core' {
  interface Request {
    /** Derived from the bearer token; never the raw key. */
    consumerId: string;
  }
}

/** NDJSON lines larger than this are rejected by consumers. */
const MAX_LINE_BYTES = 64 * 1024;
const MAX_META_BYTES = 4 * 1024;
const KEEPALIVE_INTERVAL_MS = 20_000;

export interface ProviderOptions {
  config: Config;
  catalog: ArchiveCatalog;
  downloader: Downloader;
  store?: DownloadStore;
  logger?: Logger;
  /** Injectable for tests; defaults to a client built from `MEDIA_TRACKER_*`. */
  tracker?: TrackedSongsFilter;
}

export interface StartDownloadInput {
  consumerId: string;
  item: SongItem;
  timestamp: number;
  meta?: Record<string, unknown>;
}

function text(res: Response, status: number, message: string): void {
  res.status(status).type('text/plain').send(message);
}

function cdgPathFor(mp3Path: string): string {
  return `${mp3Path.slice(0, mp3Path.length - path.extname(mp3Path).length)}.cdg`;
}

/** Express types `req.params` values as `string | string[]`; the routes only use single segments. */
function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0] ?? '';
  return '';
}

function toSearchResult(item: SongItem): SongSearchResult {
  const {
    collectionId: _collectionId,
    collectionTitle: _collectionTitle,
    baseName: _baseName,
    mp3: _mp3,
    cdg: _cdg,
    webpageUrl: _webpageUrl,
    ...result
  } = item;
  return result;
}

/** What the media tracker compares a result against: the artist, title and saved MP3 filename. */
function toTrackableResult(item: SongItem): TrackableResult {
  return { artist: item.artist, title: item.title, filename: `${buildSongBase(item.artist, item.title)}.mp3` };
}

/** Runs jobs with a fixed concurrency; the rest stay `queued` (= `pending` on the wire). */
class JobQueue {
  #limit: number;
  #active = 0;
  #waiting: Array<() => void> = [];

  constructor(limit: number) {
    this.#limit = Math.max(1, limit);
  }

  add(task: () => Promise<void>): void {
    const start = (): void => {
      this.#active += 1;
      void task()
        .catch(() => undefined)
        .finally(() => {
          this.#active -= 1;
          this.#waiting.shift()?.();
        });
    };

    if (this.#active < this.#limit) start();
    else this.#waiting.push(start);
  }
}

/**
 * Implements the Karaoke Eternal Song Provider API (auth v0, song v0), plus a few
 * plain-JSON convenience routes that make the provider testable with `curl`.
 */
export class SongProvider {
  readonly router: Router;

  readonly #config: Config;
  readonly #catalog: ArchiveCatalog;
  readonly #downloader: Downloader;
  readonly #store: DownloadStore;
  readonly #logger: Logger;
  readonly #tracker: TrackedSongsFilter;
  readonly #queue: JobQueue;
  readonly #jobs = new Map<string, AbortController>();

  constructor(options: ProviderOptions) {
    this.#config = options.config;
    this.#catalog = options.catalog;
    this.#downloader = options.downloader;
    this.#store = options.store ?? new DownloadStore();
    this.#logger = options.logger ?? createLogger(options.config.logLevel);
    this.#tracker =
      options.tracker ??
      new TrackedSongsFilter({
        baseUrl: options.config.mediaTrackerUrl,
        token: options.config.mediaTrackerToken,
        timeoutMs: options.config.mediaTrackerTimeoutMs,
        cacheTtlMs: options.config.mediaTrackerCacheTtlMs,
        logger: this.#logger,
      });
    this.#queue = new JobQueue(options.config.maxConcurrentDownloads);

    this.router = this.#buildRouter();
  }

  get store(): DownloadStore {
    return this.#store;
  }

  get catalog(): ArchiveCatalog {
    return this.#catalog;
  }

  catalogStats(): CatalogStats {
    return this.#catalog.stats();
  }

  /** Aborts every in-flight transfer; used on SIGINT/SIGTERM. */
  shutdown(): void {
    for (const controller of this.#jobs.values()) controller.abort();
    this.#jobs.clear();
  }

  /**
   * Starts (or joins) a download. This is the state machine front door for both the
   * contract endpoints and the convenience ones.
   */
  async startDownload(input: StartDownloadInput): Promise<Download> {
    const existing = this.#store.get(input.consumerId, input.item.id);

    if (existing !== undefined) {
      if (!existing.isTerminal) {
        existing.updateRequest(input.timestamp, input.meta);
        return existing;
      }

      // A "complete" download is only reusable while both halves of the pair are on disk.
      const stillOnDisk =
        existing.phase === 'done' &&
        existing.path !== undefined &&
        (await fileExists(existing.path)) &&
        (await fileExists(cdgPathFor(existing.path)));

      if (stillOnDisk) {
        existing.updateRequest(input.timestamp, input.meta);
        return existing;
      }

      this.#store.delete(input.consumerId, input.item.id);
    }

    const download = this.#store.create({
      id: input.item.id,
      consumerId: input.consumerId,
      item: input.item,
      timestamp: input.timestamp,
      ...(input.meta === undefined ? {} : { meta: input.meta }),
    });

    const controller = new AbortController();
    this.#jobs.set(download.key, controller);

    this.#queue.add(async () => {
      try {
        if (download.phase !== 'queued') return;

        const reusable = await findReusablePair(this.#config.mediaRoot, input.item);

        download.transition('downloading');

        if (reusable !== null) {
          // Already in the library at exactly the expected sizes: report completion without
          // touching the network, so a provider restart does not duplicate an existing song.
          download.setProgress(0.99);
          download.transition('processing');
          download.transition('done', { path: reusable.mp3Path });
          return;
        }

        // The downloader claims a free `Artist - Title` (or ` (2)`, …) pair when it publishes.
        const result = await this.#downloader.download(input.item, {
          directory: this.#config.mediaRoot,
          baseName: buildSongBase(input.item.artist, input.item.title),
          signal: controller.signal,
          onProgress: (progress, eta) => download.setProgress(progress, eta),
          onPhase: (phase) => {
            if (phase === 'processing' && download.phase === 'downloading') download.transition('processing');
          },
        });

        if (!download.isCanceled) download.transition('done', { path: result.path });
      } catch (error) {
        if (download.phase === 'canceled') return;

        if (error instanceof DownloadCanceledError || controller.signal.aborted) {
          if (!download.isTerminal) download.transition('canceled');
          return;
        }

        const message = describeError(error);
        this.#logger.error('download failed', { id: download.id, error: message });
        if (!download.isTerminal) download.transition('error', { error: message });
      } finally {
        this.#jobs.delete(download.key);
      }
    });

    return download;
  }

  #buildRouter(): Router {
    const router = Router();

    // Unversioned discovery; never authenticated.
    router.get('/api', this.#discovery);
    router.get('/api/', this.#discovery);

    router.get('/api/auth/v0', this.#authenticate, (_req: Request, res: Response) => {
      res.status(204).end();
    });

    router.post('/api/song/v0/search', this.#authenticate, this.#search);
    router.post('/api/song/v0/items/:itemId/fetch', this.#authenticate, this.#fetch);
    router.post('/api/song/v0/items/:itemId/cancel', this.#authenticate, this.#cancel);
    router.get('/api/song/v0/status', this.#authenticate, this.#status);

    // Convenience aliases documented in the README. Not part of the KE contract.
    router.get('/search', this.#authenticate, this.#legacySearch);
    router.post('/fetch', this.#authenticate, this.#legacyFetch);
    router.post('/fetch/cancel', this.#authenticate, this.#legacyCancel);
    router.get('/status', this.#authenticate, this.#legacyStatus);

    return router;
  }

  #discovery = (_req: Request, res: Response): void => {
    const body: DiscoveryResponse = {
      name: this.#config.name,
      auth: { versions: [0] },
      types: { song: { versions: [0] } },
    };
    res.status(200).json(body);
  };

  #authenticate = (req: Request, res: Response, next: NextFunction): void => {
    const keys = this.#config.apiKeys;

    if (keys.length === 0) {
      req.consumerId = 'anonymous';
      next();
      return;
    }

    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const token = match?.[1]?.trim() ?? '';

    if (token !== '' && keys.some((key) => safeEqual(token, key))) {
      req.consumerId = hashApiKey(token);
      next();
      return;
    }

    res.status(401).set('WWW-Authenticate', 'Bearer').type('text/plain').send('Unauthorized');
  };

  #search = async (req: Request, res: Response): Promise<void> => {
    const body = req.body as { query?: unknown } | undefined;
    const query = typeof body?.query === 'string' ? body.query.trim() : '';

    if (query === '') {
      text(res, 400, 'query must be a non-empty string');
      return;
    }

    res
      .status(200)
      .type('application/x-ndjson')
      .set({ 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();

    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new Error(`Search timed out after ${this.#config.searchTimeoutMs} ms`));
    }, this.#config.searchTimeoutMs);
    timeout.unref();

    res.on('close', () => controller.abort());

    // Start the tracked-songs feed fetch while the catalog search runs; the filter below
    // reuses that request instead of adding a round-trip after the results arrive.
    this.#tracker.prefetch();

    try {
      const items = await this.#catalog.search(query, { signal: controller.signal });

      // Hide MP3+G pairs the media tracker already has on disk. No-op when MEDIA_TRACKER_URL is unset.
      const visible = await this.#tracker.filterResults(items, toTrackableResult);
      this.#writeResults(res, visible.map(toSearchResult));
      res.end();
    } catch (error) {
      this.#logger.warn('search failed', { query, error: describeError(error) });
      // Drop the connection: the consumer must see an incomplete stream, not a clean EOF.
      res.destroy();
    } finally {
      clearTimeout(timeout);
    }
  };

  #fetch = async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const timestamp = body.timestamp;

    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0) {
      text(res, 400, 'timestamp is required and must be a non-negative finite number');
      return;
    }

    const meta = body.meta;
    if (meta !== undefined) {
      if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
        text(res, 400, 'meta must be a JSON object');
        return;
      }
      if (Buffer.byteLength(JSON.stringify(meta), 'utf8') > MAX_META_BYTES) {
        text(res, 400, 'meta is too large (maximum 4 KiB as JSON)');
        return;
      }
    }

    const itemId = routeParam(req, 'itemId');
    const item = await this.#catalog.resolve(itemId);
    if (item === null) {
      text(res, 404, 'Unknown item; run a new search');
      return;
    }

    await this.startDownload({
      consumerId: req.consumerId,
      item,
      timestamp,
      ...(meta === undefined ? {} : { meta: meta as Record<string, unknown> }),
    });

    res.status(202).end();
  };

  #cancel = (req: Request, res: Response): void => {
    const itemId = routeParam(req, 'itemId');
    const download = this.#store.get(req.consumerId, itemId);

    if (download === undefined) {
      text(res, 404, 'No download for this item');
      return;
    }

    const controller = this.#jobs.get(download.key);

    if (download.isTerminal) {
      // Terminal states are immutable, but are re-emitted so the consumer can reconcile.
      download.reemit();
    } else if (controller !== undefined) {
      controller.abort();
      if (download.phase !== 'canceled') download.transition('canceled');
    } else {
      download.transition('canceled');
    }

    res.status(202).end();
  };

  #status = (req: Request, res: Response): void => {
    const since = parseSince(req.query.since);
    const consumerId = req.consumerId;

    res.status(200).type('text/event-stream').set({
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const write = (state: DownloadState): void => {
      if (res.writableEnded) return;
      if (since !== null && state.timestamp < since) return;
      res.write(`data: ${JSON.stringify(state)}\n\n`);
    };

    // Snapshot first, then subscribe. Both are synchronous, so no event can slip between them.
    for (const download of this.#store.list(consumerId)) write(download.toWire());
    const unsubscribe = this.#store.subscribe(consumerId, write);

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, KEEPALIVE_INTERVAL_MS);
    heartbeat.unref();

    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };

    req.on('close', close);
    res.on('close', close);
  };

  #writeResults(res: Response, results: SongSearchResult[]): void {
    let batch: SongSearchResult[] = [];
    let batchBytes = 2; // "[]"

    const flush = (): void => {
      if (batch.length === 0) return;
      res.write(`${JSON.stringify(batch)}\n`);
      batch = [];
      batchBytes = 2;
    };

    for (const result of results) {
      const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8') + 1;
      if (bytes > MAX_LINE_BYTES) continue; // a single oversized result is dropped, per the contract

      if (batch.length > 0 && batchBytes + bytes > MAX_LINE_BYTES) flush();
      batch.push(result);
      batchBytes += bytes;
    }

    flush();
  }

  // --- Convenience API (not part of the Karaoke Eternal contract) -------------------

  #legacySearch = async (req: Request, res: Response): Promise<void> => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query === '') {
      text(res, 400, 'q is required');
      return;
    }

    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : Number.NaN;
    const limit = Number.isInteger(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : this.#config.searchLimit;

    try {
      this.#tracker.prefetch();
      const items = await this.#catalog.search(query, { limit });
      const visible = await this.#tracker.filterResults(items, toTrackableResult);
      res.status(200).json({ query, results: visible.map(toSearchResult) });
    } catch (error) {
      text(res, 502, describeError(error));
    }
  };

  #legacyFetch = async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const itemId = typeof body.id === 'string' ? body.id.trim() : '';

    if (itemId === '') {
      text(res, 400, 'id is required (an item id from a search result)');
      return;
    }

    const item = await this.#catalog.resolve(itemId);
    if (item === null) {
      text(res, 404, 'Unknown item; run a new search');
      return;
    }

    const download = await this.startDownload({
      consumerId: req.consumerId,
      item,
      timestamp: typeof body.timestamp === 'number' ? body.timestamp : Date.now(),
    });

    res.status(202).json(download.toWire());
  };

  #legacyCancel = (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id : '';
    const download = this.#store.get(req.consumerId, id);

    if (download === undefined) {
      text(res, 404, 'No download for this item');
      return;
    }

    const controller = this.#jobs.get(download.key);
    if (!download.isTerminal) {
      controller?.abort();
      if (download.phase !== 'canceled') download.transition('canceled');
    } else {
      download.reemit();
    }

    res.status(202).json(download.toWire());
  };

  #legacyStatus = (req: Request, res: Response): void => {
    if (req.query.stream !== undefined) {
      this.#status(req, res);
      return;
    }

    const id = typeof req.query.id === 'string' ? req.query.id : undefined;
    const downloads =
      id === undefined
        ? this.#store.list(req.consumerId)
        : [this.#store.get(req.consumerId, id)].filter((download): download is Download => download !== undefined);

    res.status(200).json({ downloads: downloads.map((download) => download.toWire()) });
  };
}
