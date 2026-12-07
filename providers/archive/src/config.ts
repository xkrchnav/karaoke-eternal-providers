import os from 'node:os';
import path from 'node:path';

import { isLogLevel, type LogLevel } from './logger.js';
import { parseArchiveIdentifier } from './util.js';

export const DEFAULT_ARCHIVE_URL = 'https://archive.org/download/ModernRockPopKaraokeCollection1630';
export const DEFAULT_ICON_URL = 'https://archive.org/favicon.ico';
export const DEFAULT_PROVIDER_NAME = 'Archive.org Karaoke';

export interface Config {
  /** HTTP port. */
  port: number;
  /** Interface to bind; 0.0.0.0 so Docker can publish it. */
  host: string;
  /** Name reported by `GET /api` and shown in Karaoke Eternal. */
  name: string;
  /** Accepted bearer tokens. Empty means "no authentication". */
  apiKeys: string[];
  /** Directory that Karaoke Eternal has configured as a library path. */
  mediaRoot: string;
  /** Scratch space for in-progress downloads. */
  tempDir: string;
  /** archive.org item identifiers to search, in configured order. */
  archiveIdentifiers: string[];
  /** Icon shown next to this provider's results. */
  iconUrl: string;
  /** Maximum results returned per search. */
  searchLimit: number;
  maxConcurrentDownloads: number;
  downloadTimeoutMs: number;
  searchTimeoutMs: number;
  metadataTimeoutMs: number;
  /** How long a downloaded collection index is considered fresh. */
  catalogTtlMs: number;
  /** How long to wait before retrying a collection whose last refresh failed. */
  catalogRetryMs: number;
  metadataRetries: number;
  downloadRetries: number;
  /** Optional media-tracker base URL. Empty/absent means already-downloaded filtering is off. */
  mediaTrackerUrl?: string;
  /** Bearer token for the tracker feed (`TRACKER_FEED_TOKEN` on the tracker side). */
  mediaTrackerToken?: string;
  /** Hard timeout for one media-tracker request. */
  mediaTrackerTimeoutMs: number;
  /** How long the tracked-songs feed is cached before it is refreshed. */
  mediaTrackerCacheTtlMs: number;
  logLevel: LogLevel;
}

export const DEFAULT_MEDIA_TRACKER_TIMEOUT_MS = 1_500;
export const DEFAULT_MEDIA_TRACKER_CACHE_TTL_MS = 60_000;

type Env = Record<string, string | undefined>;

function readString(env: Env, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;

  const value = raw.trim();
  return value === '' ? undefined : value;
}

function readInt(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

function readApiKeys(env: Env): string[] {
  const raw = [env.API_KEY, env.API_KEYS].filter((value): value is string => typeof value === 'string').join(',');

  const keys = raw
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);

  for (const key of keys) {
    if (/\s/.test(key)) {
      throw new Error('API keys must not contain whitespace');
    }
  }

  return [...new Set(keys)];
}

/**
 * Reads the optional media-tracker base URL. An empty value disables already-downloaded
 * filtering; anything else must be an absolute http(s) URL so the provider fails fast
 * instead of silently never filtering.
 */
function readMediaTrackerUrl(env: Env): string | undefined {
  const raw = readString(env, 'MEDIA_TRACKER_URL');
  if (raw === undefined) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid MEDIA_TRACKER_URL: "${raw}" is not a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid MEDIA_TRACKER_URL: "${raw}" must be an http(s) URL`);
  }

  return raw;
}

/** Reads the optional bearer token sent to the media tracker's feed. */
function readMediaTrackerToken(env: Env): string | undefined {
  const token = readString(env, 'MEDIA_TRACKER_TOKEN');
  if (token !== undefined && /\s/.test(token)) {
    throw new Error('Invalid MEDIA_TRACKER_TOKEN: the token must not contain whitespace');
  }
  return token;
}

/**
 * Reads ARCHIVE_URLS (and its singular alias ARCHIVE_URL), separated by commas or newlines.
 * Each entry may be a bare identifier or an archive.org download/details/metadata URL.
 */
function readArchiveIdentifiers(env: Env): string[] {
  const raw = [env.ARCHIVE_URLS, env.ARCHIVE_URL]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');

  const values = raw
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  if (values.length === 0) values.push(DEFAULT_ARCHIVE_URL);

  const identifiers: string[] = [];
  for (const value of values) {
    const identifier = parseArchiveIdentifier(value);
    if (identifier === null) {
      throw new Error(
        `Invalid ARCHIVE_URLS entry: "${value}". Use an archive.org item URL ` +
          '(https://archive.org/download/<identifier>) or a bare identifier.',
      );
    }
    if (!identifiers.includes(identifier)) identifiers.push(identifier);
  }

  return identifiers;
}

/**
 * Reads the whole configuration from the environment. Throws on invalid values so the
 * container fails fast instead of serving a half-configured provider.
 */
export function loadConfig(env: Env = process.env): Config {
  const port = readInt(env, 'PORT', 3030, 1, 65_535);
  const searchLimit = readInt(env, 'SEARCH_LIMIT', 25, 1, 100);
  const maxConcurrentDownloads = readInt(env, 'MAX_CONCURRENT_DOWNLOADS', 2, 1, 16);
  const downloadTimeoutMs = readInt(env, 'DOWNLOAD_TIMEOUT_MS', 30 * 60_000, 30_000, 24 * 3_600_000);
  const searchTimeoutMs = readInt(env, 'SEARCH_TIMEOUT_MS', 30_000, 1_000, 300_000);
  const metadataTimeoutMs = readInt(env, 'METADATA_TIMEOUT_MS', 30_000, 1_000, 300_000);
  const catalogTtlMs = readInt(env, 'CATALOG_TTL_MS', 6 * 3_600_000, 60_000, 7 * 24 * 3_600_000);
  const catalogRetryMs = readInt(env, 'CATALOG_RETRY_MS', 5 * 60_000, 10_000, 3_600_000);
  const metadataRetries = readInt(env, 'METADATA_RETRIES', 2, 0, 10);
  const downloadRetries = readInt(env, 'DOWNLOAD_RETRIES', 2, 0, 10);
  const mediaTrackerUrl = readMediaTrackerUrl(env);
  const mediaTrackerTimeoutMs = readInt(
    env,
    'MEDIA_TRACKER_TIMEOUT_MS',
    DEFAULT_MEDIA_TRACKER_TIMEOUT_MS,
    100,
    60_000,
  );
  const mediaTrackerCacheTtlMs = readInt(
    env,
    'MEDIA_TRACKER_CACHE_TTL_MS',
    DEFAULT_MEDIA_TRACKER_CACHE_TTL_MS,
    1_000,
    24 * 3_600_000,
  );
  const mediaTrackerToken = readMediaTrackerToken(env);

  const logLevelRaw = readString(env, 'LOG_LEVEL') ?? 'info';
  if (!isLogLevel(logLevelRaw)) {
    throw new Error(`Invalid LOG_LEVEL: "${logLevelRaw}" (expected silent, error, warn, info or debug)`);
  }

  const mediaRoot = path.resolve(readString(env, 'MEDIA_ROOT') ?? path.join(process.cwd(), 'media'));
  const tempDir = path.resolve(
    readString(env, 'TMP_DIR') ?? path.join(os.tmpdir(), 'karaoke-eternal-archive-provider'),
  );

  return {
    port,
    host: readString(env, 'HOST') ?? '0.0.0.0',
    name: readString(env, 'PROVIDER_NAME') ?? DEFAULT_PROVIDER_NAME,
    apiKeys: readApiKeys(env),
    mediaRoot,
    tempDir,
    archiveIdentifiers: readArchiveIdentifiers(env),
    iconUrl: readString(env, 'ICON_URL') ?? DEFAULT_ICON_URL,
    searchLimit,
    maxConcurrentDownloads,
    downloadTimeoutMs,
    searchTimeoutMs,
    metadataTimeoutMs,
    catalogTtlMs,
    catalogRetryMs,
    metadataRetries,
    downloadRetries,
    ...(mediaTrackerUrl === undefined ? {} : { mediaTrackerUrl }),
    ...(mediaTrackerToken === undefined ? {} : { mediaTrackerToken }),
    mediaTrackerTimeoutMs,
    mediaTrackerCacheTtlMs,
    logLevel: logLevelRaw,
  };
}
