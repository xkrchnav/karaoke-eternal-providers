/**
 * Configuration for the media tracker service.
 *
 * Every value comes from the environment. Invalid values throw at startup so a
 * misconfigured tracker fails fast instead of scanning the wrong folder or
 * silently disabling the admin UI.
 *
 * There is deliberately no `DRY_RUN`/`ETERNAL_WRITE_ENABLED` pair any more: the
 * tracker never touches the Karaoke Eternal database. The only filesystem writes
 * are curated renames, and those happen only after an admin approval or a
 * known-artist auto-approval — and only while curation is enabled (see
 * `curationEnabled`).
 */

import path from 'node:path';

import { isLogLevel } from './logger.js';
import { normalizeLookupKey } from './normalize.js';
import type { Config } from './types.js';

export const DEFAULT_MEDIA_ROOT = '/media';
export const DEFAULT_TRACKER_DB_PATH = '/data/media-tracker.sqlite';
export const DEFAULT_SCAN_INTERVAL_MS = 300_000;
export const DEFAULT_FINGERPRINT_CHUNK_BYTES = 65_536;
export const DEFAULT_API_PORT = 4300;
export const DEFAULT_API_HOST = '0.0.0.0';
export const DEFAULT_SINGLE_FILE_EXTS = ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v'];
export const DEFAULT_PAIRED_AUDIO_EXTS = ['.mp3', '.ogg', '.wav', '.flac', '.m4a'];
export const DEFAULT_PAIRED_SIDECAR_EXTS = ['.cdg'];
export const DEFAULT_ADMIN_USERNAME = 'admin';
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1_000;
/** Default hard limit of a session; never shorter than the idle TTL. */
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_SESSION_COOKIE_NAME = 'tracker_session';
export const DEFAULT_AUTO_APPROVE_BLOCKLIST = 'unknown,various,various artists';
export const DEFAULT_FILENAME_FORBIDDEN_CHARS = '/\\:*?"<>|';
export const DEFAULT_FILENAME_MAX_LENGTH = 180;
/**
 * Shortest artist query that also matches known artists in the middle of their
 * name. Shorter input keeps the plain "starts with" autocomplete behavior.
 */
export const DEFAULT_ARTIST_SUGGEST_MIN_CHARS = 3;
/** A session secret shorter than this is rejected when the admin UI is enabled. */
export const MIN_SESSION_SECRET_LENGTH = 32;
/** A provider feed token shorter than this is rejected. */
export const MIN_FEED_TOKEN_LENGTH = 16;

/**
 * True when someone can curate: an admin account is configured, or the
 * deliberately unsafe anonymous mode is on. Without it the tracker never
 * writes to MEDIA_ROOT, not even through auto-approval of known artists.
 */
export function curationEnabled(config: Pick<Config, 'adminPasswordHash' | 'unsafeAnonymous'>): boolean {
  return config.adminPasswordHash !== null || config.unsafeAnonymous;
}

type Env = Record<string, string | undefined>;

function readString(env: Env, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

/** Reads a raw (untrimmed) value; used for the forbidden-character list, where spaces are meaningful. */
function readRaw(env: Env, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  return raw;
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

/** Accepts true/false, 1/0, yes/no and on/off; anything else is a configuration error. */
export function readBoolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;

  switch (raw.toLowerCase()) {
    case 'true':
    case '1':
    case 'yes':
    case 'on':
      return true;
    case 'false':
    case '0':
    case 'no':
    case 'off':
      return false;
    default:
      throw new Error(`Invalid ${name}: expected a boolean (true/false), got "${raw}"`);
  }
}

/**
 * Parses a comma-separated extension list into lowercase extensions with exactly
 * one leading dot. Entries without a leading dot are rejected because that is
 * the documented format.
 */
export function readExtensionList(env: Env, name: string, fallback: readonly string[]): string[] {
  const raw = readString(env, name);
  const values = raw === undefined ? [...fallback] : raw.split(',').map((value) => value.trim()).filter((value) => value.length > 0);

  if (values.length === 0) {
    throw new Error(`Invalid ${name}: expected at least one extension`);
  }

  const extensions: string[] = [];
  for (const value of values) {
    if (!value.startsWith('.')) {
      throw new Error(`Invalid ${name} entry "${value}": extensions must include the leading dot, e.g. ".mp3"`);
    }
    if (!/^\.[A-Za-z0-9]+$/.test(value)) {
      throw new Error(`Invalid ${name} entry "${value}": expected a leading dot followed by letters/digits`);
    }
    const normalized = value.toLowerCase();
    if (!extensions.includes(normalized)) extensions.push(normalized);
  }

  return extensions;
}

/** Parses the comma-separated auto-approval blocklist into normalized artist keys. */
export function readBlocklist(env: Env, name: string): string[] {
  const raw = env[name];
  const values = (raw === undefined ? DEFAULT_AUTO_APPROVE_BLOCKLIST : raw)
    .split(',')
    .map((value) => normalizeLookupKey(value))
    .filter((value) => value.length > 0);

  return [...new Set(values)];
}

function assertNoOverlap(a: readonly string[], aName: string, b: readonly string[], bName: string): void {
  const overlap = a.filter((ext) => b.includes(ext));
  if (overlap.length > 0) {
    throw new Error(`Invalid configuration: ${aName} and ${bName} both contain ${overlap.join(', ')}`);
  }
}

/**
 * Accepts both a raw argon2 PHC string and the form where every `$` was doubled
 * for Docker Compose (for example a single-quoted value in `stack/.env`, where
 * Compose does not unescape `$$`). PHC segments never contain `$` themselves, so
 * collapsing `$$` pairs is unambiguous.
 */
export function normalizePasswordHash(value: string): string {
  let normalized = value.trim();
  while (normalized.includes('$$')) {
    normalized = normalized.replaceAll('$$', '$');
  }
  return normalized;
}

/**
 * Reads the whole configuration from the environment. Throws on invalid values.
 */
export function loadConfig(env: Env = process.env): Config {
  const logLevelRaw = readString(env, 'LOG_LEVEL') ?? 'info';
  if (!isLogLevel(logLevelRaw)) {
    throw new Error(`Invalid LOG_LEVEL: "${logLevelRaw}" (expected silent, error, warn, info or debug)`);
  }

  const singleFileExts = readExtensionList(env, 'SINGLE_FILE_EXTS', DEFAULT_SINGLE_FILE_EXTS);
  const pairedAudioExts = readExtensionList(env, 'PAIRED_AUDIO_EXTS', DEFAULT_PAIRED_AUDIO_EXTS);
  const pairedSidecarExts = readExtensionList(env, 'PAIRED_SIDECAR_EXTS', DEFAULT_PAIRED_SIDECAR_EXTS);

  assertNoOverlap(singleFileExts, 'SINGLE_FILE_EXTS', pairedAudioExts, 'PAIRED_AUDIO_EXTS');
  assertNoOverlap(singleFileExts, 'SINGLE_FILE_EXTS', pairedSidecarExts, 'PAIRED_SIDECAR_EXTS');
  assertNoOverlap(pairedAudioExts, 'PAIRED_AUDIO_EXTS', pairedSidecarExts, 'PAIRED_SIDECAR_EXTS');

  const adminPasswordHash =
    normalizePasswordHash(readString(env, 'TRACKER_ADMIN_PASSWORD_HASH') ?? '') || null;
  if (adminPasswordHash !== null && !adminPasswordHash.startsWith('$argon2')) {
    throw new Error(
      'Invalid TRACKER_ADMIN_PASSWORD_HASH: expected an argon2 PHC string starting with "$argon2" ' +
        `(got ${adminPasswordHash.length} characters). ` +
        'In stack/.env, Docker Compose expands "$" characters: use "$$argon2id$$v=19$$m=...$$...$$..." ' +
        'unquoted or in double quotes, or keep the raw hash in single quotes (doubled dollars are accepted). ' +
        'An unescaped single "$" is consumed by Compose and cannot be recovered — regenerate the hash and escape it.',
    );
  }

  const sessionSecret = readString(env, 'TRACKER_SESSION_SECRET') ?? null;
  if (adminPasswordHash !== null && (sessionSecret === null || sessionSecret.length < MIN_SESSION_SECRET_LENGTH)) {
    throw new Error(
      `Invalid TRACKER_SESSION_SECRET: set a random secret of at least ${MIN_SESSION_SECRET_LENGTH} characters ` +
        'when TRACKER_ADMIN_PASSWORD_HASH is configured',
    );
  }

  const sessionCookieName = readString(env, 'TRACKER_SESSION_COOKIE_NAME') ?? DEFAULT_SESSION_COOKIE_NAME;
  if (!/^[A-Za-z0-9_.-]+$/.test(sessionCookieName)) {
    throw new Error(`Invalid TRACKER_SESSION_COOKIE_NAME: "${sessionCookieName}" is not a valid cookie name`);
  }

  const forbidden = readRaw(env, 'FILENAME_FORBIDDEN_CHARS') ?? DEFAULT_FILENAME_FORBIDDEN_CHARS;
  if (forbidden.includes('\u0000')) {
    throw new Error('Invalid FILENAME_FORBIDDEN_CHARS: NUL is not allowed');
  }

  const sessionTtlMs = readInt(env, 'TRACKER_SESSION_TTL_MS', DEFAULT_SESSION_TTL_MS, 60_000, 7 * 24 * 3_600_000);
  const sessionAbsoluteTtlMs = readInt(
    env,
    'TRACKER_SESSION_ABSOLUTE_TTL_MS',
    Math.max(DEFAULT_SESSION_ABSOLUTE_TTL_MS, sessionTtlMs),
    60_000,
    30 * 24 * 3_600_000,
  );
  if (sessionAbsoluteTtlMs < sessionTtlMs) {
    throw new Error(
      `Invalid TRACKER_SESSION_ABSOLUTE_TTL_MS: must be at least TRACKER_SESSION_TTL_MS (${sessionTtlMs}), ` +
        `got ${sessionAbsoluteTtlMs}`,
    );
  }

  const feedToken = readString(env, 'TRACKER_FEED_TOKEN') ?? null;
  if (feedToken !== null && (feedToken.length < MIN_FEED_TOKEN_LENGTH || /\s/.test(feedToken))) {
    throw new Error(
      `Invalid TRACKER_FEED_TOKEN: use a random value of at least ${MIN_FEED_TOKEN_LENGTH} characters without spaces`,
    );
  }

  return {
    mediaRoot: path.resolve(readString(env, 'MEDIA_ROOT') ?? DEFAULT_MEDIA_ROOT),
    trackerDbPath: path.resolve(readString(env, 'TRACKER_DB_PATH') ?? DEFAULT_TRACKER_DB_PATH),
    scanIntervalMs: readInt(env, 'SCAN_INTERVAL_MS', DEFAULT_SCAN_INTERVAL_MS, 1_000, 24 * 3_600_000),
    fingerprintChunkBytes: readInt(
      env,
      'FINGERPRINT_CHUNK_BYTES',
      DEFAULT_FINGERPRINT_CHUNK_BYTES,
      1,
      100 * 1024 * 1024,
    ),
    apiPort: readInt(env, 'API_PORT', DEFAULT_API_PORT, 1, 65_535),
    apiHost: readString(env, 'API_HOST') ?? DEFAULT_API_HOST,
    adminUsername: readString(env, 'TRACKER_ADMIN_USERNAME') ?? DEFAULT_ADMIN_USERNAME,
    unsafeAnonymous: readBoolean(env, 'UNSAFE_ANONYMOUS', false),
    adminPasswordHash,
    sessionSecret,
    sessionTtlMs,
    sessionAbsoluteTtlMs,
    sessionCookieName,
    secureCookies: readBoolean(env, 'TRACKER_SECURE_COOKIES', false),
    feedToken,
    autoApproveKnownArtists: readBoolean(env, 'AUTO_APPROVE_KNOWN_ARTISTS', true),
    autoApproveBlocklist: readBlocklist(env, 'AUTO_APPROVE_BLOCKLIST'),
    filenameForbiddenChars: forbidden,
    filenameMaxLength: readInt(env, 'FILENAME_MAX_LENGTH', DEFAULT_FILENAME_MAX_LENGTH, 16, 240),
    artistSuggestMinChars: readInt(
      env,
      'ARTIST_SUGGEST_MIN_CHARS',
      DEFAULT_ARTIST_SUGGEST_MIN_CHARS,
      1,
      50,
    ),
    logLevel: logLevelRaw,
    singleFileExts,
    pairedAudioExts,
    pairedSidecarExts,
  };
}
