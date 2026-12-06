/**
 * Configuration for the media tracker service.
 *
 * Every value comes from the environment. Invalid values throw at startup so a
 * misconfigured tracker fails fast instead of silently scanning the wrong folder
 * or writing to the wrong database.
 *
 * Safe defaults:
 * - `DRY_RUN=true`
 * - `ETERNAL_WRITE_ENABLED=false`
 */

import path from 'node:path';

import { isLogLevel } from './logger.js';
import type { Config } from './types.js';

export const DEFAULT_MEDIA_ROOT = '/media';
export const DEFAULT_ETERNAL_DB_DIR = '/eternal-db';
/**
 * Real Karaoke Eternal installations use `database.sqlite3` (it is the file the
 * official image creates). The issue brief's `karaoke-eternal.db` was
 * illustrative; DESIGN.md records the discovered name.
 */
export const DEFAULT_ETERNAL_DB_FILE = 'database.sqlite3';
export const DEFAULT_TRACKER_DB_PATH = '/data/media-tracker.sqlite';
export const DEFAULT_SCAN_INTERVAL_MS = 300_000;
export const DEFAULT_FINGERPRINT_CHUNK_BYTES = 65_536;
export const DEFAULT_API_PORT = 4300;
export const DEFAULT_API_HOST = '0.0.0.0';
export const DEFAULT_SINGLE_FILE_EXTS = ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v'];
export const DEFAULT_PAIRED_AUDIO_EXTS = ['.mp3', '.ogg', '.wav', '.flac', '.m4a'];
export const DEFAULT_PAIRED_SIDECAR_EXTS = ['.cdg'];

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

function assertNoOverlap(a: readonly string[], aName: string, b: readonly string[], bName: string): void {
  const overlap = a.filter((ext) => b.includes(ext));
  if (overlap.length > 0) {
    throw new Error(`Invalid configuration: ${aName} and ${bName} both contain ${overlap.join(', ')}`);
  }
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

  const dryRun = readBoolean(env, 'DRY_RUN', true);
  const eternalWriteEnabled = readBoolean(env, 'ETERNAL_WRITE_ENABLED', false);

  return {
    mediaRoot: path.resolve(readString(env, 'MEDIA_ROOT') ?? DEFAULT_MEDIA_ROOT),
    eternalDbDir: path.resolve(readString(env, 'ETERNAL_DB_DIR') ?? DEFAULT_ETERNAL_DB_DIR),
    eternalDbFile: path.basename(readString(env, 'ETERNAL_DB_FILE') ?? DEFAULT_ETERNAL_DB_FILE),
    trackerDbPath: path.resolve(readString(env, 'TRACKER_DB_PATH') ?? DEFAULT_TRACKER_DB_PATH),
    scanIntervalMs: readInt(env, 'SCAN_INTERVAL_MS', DEFAULT_SCAN_INTERVAL_MS, 1_000, 24 * 3_600_000),
    fingerprintChunkBytes: readInt(env, 'FINGERPRINT_CHUNK_BYTES', DEFAULT_FINGERPRINT_CHUNK_BYTES, 1, 100 * 1024 * 1024),
    apiPort: readInt(env, 'API_PORT', DEFAULT_API_PORT, 1, 65_535),
    apiHost: readString(env, 'API_HOST') ?? DEFAULT_API_HOST,
    dryRun,
    eternalWriteEnabled,
    logLevel: logLevelRaw,
    singleFileExts,
    pairedAudioExts,
    pairedSidecarExts,
  };
}
