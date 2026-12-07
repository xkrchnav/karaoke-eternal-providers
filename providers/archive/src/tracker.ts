/**
 * Client for the optional media-tracker service.
 *
 * When `MEDIA_TRACKER_URL` is set, provider search results are compared against the
 * tracker's original-names feed and results the tracker already has on disk (or on a
 * volume Karaoke Eternal scans) are hidden from the search stream. The tracker is a pure
 * enhancement: when it is unreachable, slow or returns garbage, searches keep working
 * unfiltered and a single warning is logged per cache period.
 *
 * Providers are standalone packages, so the lookup normalization below is copied (not
 * shared) from `services/media-tracker-service/src/normalize.ts`. Keep the two in sync.
 */

import type { Logger } from './logger.js';

/** Articles Karaoke Eternal's default parser moves/removes. */
const DEFAULT_ARTICLES: readonly string[] = ['A', 'An', 'The'];

const EMPTY_KEYS: ReadonlySet<string> = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lossy normalization for lookups and provider filtering.
 *
 * Copied from `services/media-tracker-service/src/normalize.ts`; the tracker's
 * `artistTitleKeys` / `filenameKeys` are produced with this exact algorithm, so a
 * divergence would silently stop matching.
 *
 * `"The Beatles" -> "beatles"`, `"Beatles, The" -> "beatles"`,
 * `"AC/DC" -> "ac dc"`, `"Beyoncé" -> "beyonce"`.
 */
export function normalizeLookupKey(value: string): string {
  let normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*&\s*/g, ' and ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Leading article ("the beatles") and moved article ("beatles, the").
  for (const article of DEFAULT_ARTICLES) {
    const lower = article.toLowerCase();
    if (normalized.startsWith(`${lower} `)) {
      normalized = normalized.substring(lower.length + 1);
      break;
    }
    if (normalized.endsWith(` ${lower}`)) {
      normalized = normalized.substring(0, normalized.length - lower.length - 1);
      break;
    }
  }

  return normalized.replace(/\s+/g, ' ').trim();
}

/** Splits a filename extension (last dot) from its base name; no dot means no extension. */
export function splitFilename(filename: string): { baseName: string; extension: string } {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return { baseName: filename, extension: '' };
  return { baseName: filename.substring(0, dot), extension: filename.substring(dot).toLowerCase() };
}

/** Normalized lookup keys for one physical filename: with and without extension. */
export function filenameLookupKeys(filename: string): string[] {
  const { baseName } = splitFilename(filename);
  const keys = new Set<string>();
  const withExt = normalizeLookupKey(filename);
  const withoutExt = normalizeLookupKey(baseName);
  if (withExt) keys.add(withExt);
  if (withoutExt) keys.add(withoutExt);
  return [...keys];
}

/** Key used to match one artist/title combination; `\n` cannot appear in normalized values. */
export function artistTitleKey(artist: string | null | undefined, title: string | null | undefined): string | null {
  if (typeof artist !== 'string' || typeof title !== 'string') return null;
  const artistKey = normalizeLookupKey(artist);
  const titleKey = normalizeLookupKey(title);
  if (!artistKey || !titleKey) return null;
  return `${artistKey}\n${titleKey}`;
}

/** The parts of a provider search result the tracker filter needs. */
export interface TrackableResult {
  artist: string;
  title: string;
  /** Filename this provider would write for the result, extension included. */
  filename: string;
}

export interface TrackedSongsFilterOptions {
  /** Base URL of the tracker; empty/`undefined` disables filtering entirely. */
  baseUrl?: string | undefined;
  /** Sent as `Authorization: Bearer <token>` when the tracker requires a feed token. */
  token?: string | undefined;
  timeoutMs: number;
  cacheTtlMs: number;
  logger: Logger;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests; defaults to `Date.now`. */
  now?: () => number;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const strings: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry !== '') strings.push(entry);
  }
  return strings;
}

/**
 * Collects the normalized keys that identify one tracked unit. The tracker already ships
 * `artistTitleKeys`/`filenameKeys`; the raw name fields are also normalized here so a
 * slightly older feed shape (or a hand-written test fixture) still filters.
 */
function addUnitKeys(unit: Record<string, unknown>, keys: Set<string>): void {
  for (const key of readStringArray(unit.artistTitleKeys)) keys.add(key);
  for (const key of readStringArray(unit.filenameKeys)) keys.add(key);

  for (const [artist, title] of [
    [unit.originalArtist, unit.originalTitle],
    [unit.currentArtist, unit.currentTitle],
  ] as const) {
    const key = artistTitleKey(typeof artist === 'string' ? artist : null, typeof title === 'string' ? title : null);
    if (key !== null) keys.add(key);
  }

  for (const filename of [
    unit.originalFilename,
    unit.currentFilename,
    unit.originalSidecarFilename,
    unit.currentSidecarFilename,
  ]) {
    if (typeof filename !== 'string' || filename === '') continue;
    for (const key of filenameLookupKeys(filename)) keys.add(key);
  }
}

export interface TrackedKeysFeed {
  /** Number of units in the feed (including `missing` ones), for debug logging. */
  units: number;
  /** Normalized lookup keys of every unit that is not `missing`. */
  keys: ReadonlySet<string>;
}

/**
 * Turns `GET /api/tracked/original-names` into a set of normalized lookup keys.
 *
 * A unit with status `missing` is a stale row: the files are gone from the media volume,
 * so it must not hide a search result. Every other status is treated as tracked.
 */
export function parseOriginalNamesFeed(payload: unknown): TrackedKeysFeed {
  if (!isRecord(payload) || !Array.isArray(payload.units)) {
    throw new Error('malformed response: expected an object with a units array');
  }

  let units = 0;
  const keys = new Set<string>();
  for (const rawUnit of payload.units) {
    if (!isRecord(rawUnit)) continue;
    units += 1;
    if (typeof rawUnit.status === 'string' && rawUnit.status.toLowerCase() === 'missing') continue;
    addUnitKeys(rawUnit, keys);
  }

  return { units, keys };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Caches the tracker's tracked-songs feed and answers "is this search result already in
 * the library?".
 *
 * Failure behaviour is deliberate: one warning per `cacheTtlMs`, an empty result set (so
 * searches stay unfiltered) and no retry until the cache period is over. A tracker outage
 * must never break or slow down search beyond `timeoutMs`.
 */
export class TrackedSongsFilter {
  readonly #baseUrl: string | undefined;
  readonly #token: string | undefined;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #logger: Logger;
  readonly #fetchImpl: typeof fetch;
  readonly #now: () => number;

  #cache: ReadonlySet<string> | null = null;
  #cacheExpiresAt = 0;
  /** Earliest timestamp of the next attempt after a failed refresh. */
  #retryAt = 0;
  #inFlight: Promise<ReadonlySet<string>> | null = null;

  constructor(options: TrackedSongsFilterOptions) {
    this.#baseUrl = options.baseUrl === undefined || options.baseUrl === '' ? undefined : options.baseUrl.replace(/\/+$/, '');
    this.#token = options.token === undefined || options.token === '' ? undefined : options.token;
    this.#timeoutMs = options.timeoutMs;
    this.#cacheTtlMs = options.cacheTtlMs;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  /** False when `MEDIA_TRACKER_URL` is empty; filtering is then a no-op. */
  get enabled(): boolean {
    return this.#baseUrl !== undefined;
  }

  /**
   * Starts loading the feed without waiting for it. Called when a search begins so the
   * tracker round-trip overlaps the upstream search instead of delaying the first result.
   * Never rejects; failures surface as a warning and an unfiltered result set.
   */
  prefetch(): void {
    if (!this.enabled) return;
    void this.#getKeys();
  }

  /**
   * Returns the results that are not already tracked. Order is preserved. The selector maps
   * an arbitrary provider result to the artist/title/filename the tracker would have seen.
   */
  async filterResults<T>(results: readonly T[], select: (result: T) => TrackableResult): Promise<T[]> {
    if (!this.enabled || results.length === 0) return [...results];

    const keys = await this.#getKeys();
    if (keys.size === 0) return [...results];

    const visible: T[] = [];
    for (const result of results) {
      if (!isTracked(select(result), keys)) visible.push(result);
    }
    return visible;
  }

  async #getKeys(): Promise<ReadonlySet<string>> {
    const baseUrl = this.#baseUrl;
    if (baseUrl === undefined) return EMPTY_KEYS;

    const now = this.#now();
    if (this.#cache !== null && now < this.#cacheExpiresAt) return this.#cache;
    if (now < this.#retryAt) return EMPTY_KEYS;
    if (this.#inFlight !== null) return this.#inFlight;

    const refresh = this.#refresh(baseUrl);
    this.#inFlight = refresh;
    void refresh.finally(() => {
      if (this.#inFlight === refresh) this.#inFlight = null;
    });
    return refresh;
  }

  async #refresh(baseUrl: string): Promise<ReadonlySet<string>> {
    const url = `${baseUrl}/api/tracked/original-names`;
    const startedAt = this.#now();

    try {
      const response = await this.#fetchImpl(url, {
        headers: {
          accept: 'application/json',
          ...(this.#token === undefined ? {} : { authorization: `Bearer ${this.#token}` }),
        },
        // Never carry the token to wherever a redirect points.
        redirect: this.#token === undefined ? 'follow' : 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const feed = parseOriginalNamesFeed(await response.json());
      this.#cache = feed.keys;
      this.#cacheExpiresAt = this.#now() + this.#cacheTtlMs;
      this.#retryAt = 0;

      this.#logger.debug('media tracker feed loaded', {
        units: feed.units,
        keys: feed.keys.size,
        durationMs: this.#now() - startedAt,
      });
      return feed.keys;
    } catch (error) {
      // Do not keep filtering with a feed we failed to refresh: it may be arbitrarily stale.
      this.#cache = null;
      this.#cacheExpiresAt = 0;
      this.#retryAt = this.#now() + this.#cacheTtlMs;

      this.#logger.warn('media tracker unavailable; search results are not filtered', {
        url,
        error: describeError(error),
      });
      return EMPTY_KEYS;
    }
  }
}

function isTracked(result: TrackableResult, tracked: ReadonlySet<string>): boolean {
  const artistKey = artistTitleKey(result.artist, result.title);
  if (artistKey !== null && tracked.has(artistKey)) return true;
  return filenameLookupKeys(result.filename).some((key) => tracked.has(key));
}
