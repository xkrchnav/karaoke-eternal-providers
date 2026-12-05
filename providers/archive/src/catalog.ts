import type { Config } from './config.js';
import {
  fetchCollectionMetadata,
  type FetchCollectionOptions,
  type SongRecord,
} from './archive.js';
import { createLogger, type Logger } from './logger.js';
import { searchRecords, songIdentity } from './search.js';
import type { SongItem } from './types.js';
import { archiveDetailsUrl, decodeItemId, describeError } from './util.js';

export const SOURCE_NAME = 'Archive.org';

/** The configured collections yielded no usable index, so a search cannot be answered. */
export class CatalogUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogUnavailableError';
  }
}

export interface CatalogStats {
  collections: number;
  songs: number;
  /** Collections whose index has been loaded at least once. */
  ready: number;
  /** Collections whose most recent refresh failed. */
  failing: number;
}

export interface ArchiveCatalogOptions {
  logger?: Logger;
  /** Injectable for offline tests; defaults to the real archive.org metadata API. */
  fetcher?: (identifier: string, options: FetchCollectionOptions) => Promise<SongRecord[]>;
  now?: () => number;
  sourceName?: string;
}

interface CollectionState {
  identifier: string;
  records: SongRecord[];
  byItemId: Map<string, SongRecord>;
  fetchedAt: number;
  lastAttemptAt: number;
  lastError?: string;
  inFlight?: Promise<void>;
}

const FORCE_REFRESH_GUARD_MS = 5_000;

/** Waits for `promise`, but rejects as soon as the caller aborts. Background work keeps going. */
async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * In-memory index of every MP3+CDG pair in the configured archive.org collections.
 *
 * The index is refreshed lazily (and warmed at startup) by downloading each collection's metadata
 * document. A refresh failure never discards a previously loaded index: search keeps working on
 * stale data and the next attempt is delayed by `CATALOG_RETRY_MS`, so an archive.org outage does
 * not hammer the API or empty the provider.
 */
export class ArchiveCatalog {
  readonly #config: Config;
  readonly #logger: Logger;
  readonly #fetcher: (identifier: string, options: FetchCollectionOptions) => Promise<SongRecord[]>;
  readonly #now: () => number;
  readonly #sourceName: string;
  readonly #states = new Map<string, CollectionState>();

  constructor(config: Config, options: ArchiveCatalogOptions = {}) {
    this.#config = config;
    this.#logger = options.logger ?? createLogger(config.logLevel);
    this.#fetcher = options.fetcher ?? fetchCollectionMetadata;
    this.#now = options.now ?? Date.now;
    this.#sourceName = options.sourceName ?? SOURCE_NAME;

    for (const identifier of config.archiveIdentifiers) {
      this.#states.set(identifier, {
        identifier,
        records: [],
        byItemId: new Map(),
        fetchedAt: 0,
        lastAttemptAt: 0,
      });
    }
  }

  get collectionCount(): number {
    return this.#states.size;
  }

  get songCount(): number {
    let total = 0;
    for (const state of this.#states.values()) total += state.records.length;
    return total;
  }

  stats(): CatalogStats {
    let songs = 0;
    let ready = 0;
    let failing = 0;

    for (const state of this.#states.values()) {
      songs += state.records.length;
      if (state.fetchedAt > 0) ready += 1;
      if (state.lastError !== undefined) failing += 1;
    }

    return { collections: this.#states.size, songs, ready, failing };
  }

  /** Loads every collection that needs it; failures are logged and never thrown. */
  async warmUp(): Promise<CatalogStats> {
    if (this.#states.size === 0) return this.stats();

    await Promise.all([...this.#states.values()].map((state) => this.#ensureFresh(state, false)));

    const stats = this.stats();
    this.#logger.info('archive catalog ready', {
      collections: stats.collections,
      songs: stats.songs,
      failing: stats.failing,
    });

    return stats;
  }

  /**
   * Searches every loaded collection, merges the hits by relevance, and collapses duplicates that
   * several collections offer under the same artist and title.
   */
  async search(
    query: string,
    options: { signal?: AbortSignal; limit?: number } = {},
  ): Promise<SongItem[]> {
    if (this.#states.size === 0) {
      throw new CatalogUnavailableError('No archive.org collections are configured');
    }

    await raceWithAbort(
      Promise.all([...this.#states.values()].map((state) => this.#ensureFresh(state, false))),
      options.signal,
    );

    const records: SongRecord[] = [];
    for (const state of this.#states.values()) records.push(...state.records);

    if (records.length === 0) {
      const details = [...this.#states.values()]
        .map((state) => `${state.identifier}: ${state.lastError ?? 'not loaded yet'}`)
        .join('; ');
      throw new CatalogUnavailableError(`No archive.org collection could be indexed (${details})`);
    }

    const limit = options.limit ?? this.#config.searchLimit;
    const seen = new Set<string>();
    const results: SongItem[] = [];

    for (const record of searchRecords(records, query)) {
      const identity = songIdentity(record);
      if (seen.has(identity)) continue;
      seen.add(identity);

      results.push(this.#toItem(record));
      if (results.length >= limit) break;
    }

    return results;
  }

  /**
   * Resolves an item id to its pair, refreshing that one collection when the id is valid but not in
   * the index (e.g. after a restart). Ids are self-describing, so this needs no persisted catalog.
   */
  async resolve(itemId: string, options: { signal?: AbortSignal } = {}): Promise<SongItem | null> {
    const decoded = decodeItemId(itemId);
    if (decoded === null) return null;

    const state = this.#states.get(decoded.identifier);
    if (state === undefined) return null;

    const cached = state.byItemId.get(itemId);
    if (cached !== undefined) return this.#toItem(cached);

    if (this.#now() - state.lastAttemptAt >= FORCE_REFRESH_GUARD_MS) {
      await raceWithAbort(this.#ensureFresh(state, true), options.signal);
    }

    const record = state.byItemId.get(itemId);
    return record === undefined ? null : this.#toItem(record);
  }

  #toItem(record: SongRecord): SongItem {
    return {
      id: record.itemId,
      title: record.title,
      artist: record.artist,
      source: this.#sourceName,
      iconUrl: this.#config.iconUrl,
      collectionId: record.identifier,
      collectionTitle: record.collectionTitle,
      baseName: record.baseName,
      mp3: record.mp3,
      cdg: record.cdg,
      webpageUrl: archiveDetailsUrl(record.identifier),
    };
  }

  #ensureFresh(state: CollectionState, force: boolean): Promise<void> {
    if (state.inFlight !== undefined) return state.inFlight;

    const now = this.#now();

    if (!force) {
      if (state.fetchedAt > 0 && now - state.fetchedAt < this.#config.catalogTtlMs) return Promise.resolve();

      if (state.lastError !== undefined && now - state.lastAttemptAt < this.#config.catalogRetryMs) {
        return Promise.resolve();
      }
    } else if (now - state.lastAttemptAt < FORCE_REFRESH_GUARD_MS) {
      return Promise.resolve();
    }

    state.lastAttemptAt = now;

    state.inFlight = (async () => {
      try {
        const records = await this.#fetcher(state.identifier, {
          timeoutMs: this.#config.metadataTimeoutMs,
          attempts: this.#config.metadataRetries + 1,
        });

        state.records = records;
        state.byItemId = new Map(records.map((record) => [record.itemId, record]));
        state.fetchedAt = this.#now();
        state.lastError = undefined;

        this.#logger.info('archive collection indexed', {
          identifier: state.identifier,
          songs: records.length,
        });
      } catch (error) {
        state.lastError = describeError(error);
        this.#logger.warn('archive collection refresh failed', {
          identifier: state.identifier,
          error: state.lastError,
          keepingPreviousIndex: state.records.length > 0,
          songs: state.records.length,
        });
      } finally {
        state.inFlight = undefined;
      }
    })();

    return state.inFlight;
  }
}
