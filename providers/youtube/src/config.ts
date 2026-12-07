import os from 'node:os';
import path from 'node:path';

import { isLogLevel, type LogLevel } from './logger.js';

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
  /** Scratch space for yt-dlp fragments and merges. */
  tempDir: string;
  ytDlpPath: string;
  ffmpegPath?: string;
  /** Outbound proxy handed to yt-dlp (`--proxy`). */
  proxy?: string;
  /** Opt-in cookies file; never set by default (anonymity). */
  cookiesFile?: string;
  /** bgutil PO token provider base URL. */
  poTokenProviderUrl?: string;
  /** Extra `--extractor-args` values, useful for tuning yt-dlp without a rebuild. */
  extractorArgs: string[];
  /** Cap on video height, so a 4K download does not spend 20 minutes. */
  maxHeight: number;
  searchLimit: number;
  /** Appended to search queries unless they already contain it. Empty disables. */
  searchSuffix: string;
  /** Icon shown next to this provider's results. */
  iconUrl: string;
  maxConcurrentDownloads: number;
  downloadTimeoutMs: number;
  searchTimeoutMs: number;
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

export const DEFAULT_ICON_URL = 'https://www.youtube.com/favicon.ico';
export const DEFAULT_SEARCH_SUFFIX = 'karaoke';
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
 * Reads the whole configuration from the environment. Throws on invalid values so the
 * container fails fast instead of serving a half-configured provider.
 */
export function loadConfig(env: Env = process.env): Config {
  const port = readInt(env, 'PORT', 3030, 1, 65_535);
  const maxHeight = readInt(env, 'MAX_HEIGHT', 1080, 0, 4320);
  const searchLimit = readInt(env, 'SEARCH_LIMIT', 15, 1, 50);
  const maxConcurrentDownloads = readInt(env, 'MAX_CONCURRENT_DOWNLOADS', 2, 1, 16);
  const downloadTimeoutMs = readInt(env, 'DOWNLOAD_TIMEOUT_MS', 20 * 60_000, 10_000, 24 * 3_600_000);
  const searchTimeoutMs = readInt(env, 'SEARCH_TIMEOUT_MS', 30_000, 1_000, 300_000);

  const logLevelRaw = readString(env, 'LOG_LEVEL') ?? 'info';
  if (!isLogLevel(logLevelRaw)) {
    throw new Error(`Invalid LOG_LEVEL: "${logLevelRaw}" (expected silent, error, warn, info or debug)`);
  }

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

  const mediaRoot = path.resolve(readString(env, 'MEDIA_ROOT') ?? path.join(process.cwd(), 'media'));
  const tempDir = path.resolve(
    readString(env, 'TMP_DIR') ?? path.join(os.tmpdir(), 'karaoke-eternal-youtube-provider'),
  );

  const rawSuffix = env.SEARCH_SUFFIX;

  return {
    port,
    host: readString(env, 'HOST') ?? '0.0.0.0',
    name: readString(env, 'PROVIDER_NAME') ?? 'YouTube Karaoke',
    apiKeys: readApiKeys(env),
    mediaRoot,
    tempDir,
    ytDlpPath: readString(env, 'YTDLP_PATH') ?? 'yt-dlp',
    ...(readString(env, 'FFMPEG_PATH') === undefined ? {} : { ffmpegPath: readString(env, 'FFMPEG_PATH') }),
    ...(readString(env, 'YTDLP_PROXY') === undefined ? {} : { proxy: readString(env, 'YTDLP_PROXY') }),
    ...(readString(env, 'YTDLP_COOKIES_FILE') === undefined
      ? {}
      : { cookiesFile: path.resolve(readString(env, 'YTDLP_COOKIES_FILE') as string) }),
    ...(readString(env, 'YTDLP_PO_TOKEN_PROVIDER_URL') === undefined
      ? {}
      : { poTokenProviderUrl: readString(env, 'YTDLP_PO_TOKEN_PROVIDER_URL') }),
    extractorArgs: (readString(env, 'YTDLP_EXTRACTOR_ARGS') ?? '')
      .split(';')
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    maxHeight,
    searchLimit,
    searchSuffix: rawSuffix === undefined ? DEFAULT_SEARCH_SUFFIX : rawSuffix.trim(),
    iconUrl: readString(env, 'ICON_URL') ?? DEFAULT_ICON_URL,
    maxConcurrentDownloads,
    downloadTimeoutMs,
    searchTimeoutMs,
    ...(mediaTrackerUrl === undefined ? {} : { mediaTrackerUrl }),
    ...(mediaTrackerToken === undefined ? {} : { mediaTrackerToken }),
    mediaTrackerTimeoutMs,
    mediaTrackerCacheTtlMs,
    logLevel: logLevelRaw,
  };
}
