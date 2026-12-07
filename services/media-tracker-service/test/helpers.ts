/**
 * Shared helpers for the tracker test suite.
 *
 * Everything is offline: temp folders via `fs.mkdtemp`, temp SQLite databases,
 * and local HTTP servers bound to 127.0.0.1:0.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_FINGERPRINT_CHUNK_BYTES, loadConfig } from '../src/config.js';
import { openTrackerRepository } from '../src/db/trackerDb.js';
import { fingerprintFromBytes, pairUnitFingerprint, singleUnitFingerprint } from '../src/scanner/fingerprint.js';
import type {
  Config,
  FileRole,
  MediaKind,
  TrackedFileInput,
  TrackerRepository,
  TrackedUnitInput,
  TrackedUnitRecord,
} from '../src/types.js';

export async function makeTempDir(prefix = 'tracker-test-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeTempDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

/** Writes a media file (creating parents) and returns its absolute path. */
export async function writeMediaFile(
  root: string,
  relPath: string,
  content: string | Buffer = `content:${relPath}`,
): Promise<string> {
  const absPath = path.join(root, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, content);
  return absPath;
}

/** Builds a Config with temp paths and test-friendly defaults. */
export function testConfig(overrides: Record<string, string | undefined> = {}): Config {
  return loadConfig({
    LOG_LEVEL: 'silent',
    AUTO_APPROVE_KNOWN_ARTISTS: 'false',
    ...overrides,
  });
}

/**
 * Environment that enables curation (an admin account is configured). The hash
 * only has to look like an argon2 PHC string: these tests never log in with it.
 */
export const CURATION_ENV: Readonly<Record<string, string>> = {
  TRACKER_ADMIN_PASSWORD_HASH: '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaA',
  TRACKER_SESSION_SECRET: 'test-session-secret-0123456789abcdef',
};

/** Overrides that remove the admin account again (curation disabled). */
export const CURATION_DISABLED_ENV: Readonly<Record<string, undefined>> = {
  TRACKER_ADMIN_PASSWORD_HASH: undefined,
  TRACKER_SESSION_SECRET: undefined,
};

/** Opens a tracker repository at `dbPath` with a silent logger. */
export function openTestRepository(dbPath: string): TrackerRepository {
  return openTrackerRepository({ dbPath });
}

export interface SeedUnitOptions {
  mediaKind?: MediaKind;
  primaryRelPath?: string;
  primaryContent?: string;
  primarySize?: number;
  sidecarRelPath?: string;
  sidecarContent?: string;
  sidecarSize?: number;
  artist?: string | null;
  title?: string | null;
  status?: TrackedUnitInput['status'];
  unitFingerprint?: string;
}

/**
 * Bytes written by `materializeUnit`, keyed by the file hash `seedUnit` stored.
 * Seeded rows carry real content fingerprints, so an approval's on-disk
 * verification sees exactly the files the "scan" recorded.
 */
const seededBytes = new Map<string, Buffer>();

/** Exactly `size` bytes: the content string, repeated or truncated. */
function fixtureBytes(content: string, size: number): Buffer {
  const source = Buffer.from(content, 'utf8');
  if (source.length === size) return source;
  const bytes = Buffer.alloc(size);
  if (source.length > 0) {
    for (let offset = 0; offset < size; offset += source.length) source.copy(bytes, offset);
  }
  return bytes;
}

function seededFileHash(content: string, size: number): string {
  const bytes = fixtureBytes(content, size);
  const { fileHash } = fingerprintFromBytes(bytes, DEFAULT_FINGERPRINT_CHUNK_BYTES);
  seededBytes.set(fileHash, bytes);
  return fileHash;
}

/** Inserts one complete tracked unit plus its file rows. */
export function seedUnit(
  repository: TrackerRepository,
  options: SeedUnitOptions = {},
): { unit: TrackedUnitRecord; trackedMediaId: number } {
  const mediaKind: MediaKind = options.mediaKind ?? 'single';
  const primaryRelPath = options.primaryRelPath ?? (mediaKind === 'pair' ? 'Artist - Song.mp3' : 'Artist - Song.mp4');
  const primaryFilename = primaryRelPath.substring(primaryRelPath.lastIndexOf('/') + 1);
  const primaryContent = options.primaryContent ?? `primary:${primaryRelPath}`;
  const primarySize = options.primarySize ?? Buffer.byteLength(primaryContent);

  const sidecarRelPath =
    mediaKind === 'pair'
      ? (options.sidecarRelPath ?? primaryRelPath.replace(/\.[^.]+$/, '.cdg'))
      : null;
  const sidecarFilename = sidecarRelPath === null ? null : sidecarRelPath.substring(sidecarRelPath.lastIndexOf('/') + 1);
  const sidecarContent = options.sidecarContent ?? `sidecar:${sidecarRelPath ?? ''}`;
  const sidecarSize = sidecarRelPath === null ? 0 : (options.sidecarSize ?? Buffer.byteLength(sidecarContent));

  const artist = options.artist === undefined ? 'Artist' : options.artist;
  const title = options.title === undefined ? 'Song' : options.title;

  const primaryHash = seededFileHash(primaryContent, primarySize);
  const sidecarHash = sidecarRelPath === null ? null : seededFileHash(sidecarContent, sidecarSize);
  const unitFingerprint =
    sidecarHash === null ? singleUnitFingerprint(primaryHash) : pairUnitFingerprint(primaryHash, sidecarHash);

  const input: TrackedUnitInput = {
    unitFingerprint: options.unitFingerprint ?? unitFingerprint,
    mediaKind,
    sizeBytesTotal: primarySize + sidecarSize,
    currentRelPath: primaryRelPath,
    currentFilename: primaryFilename,
    currentSidecarRelPath: sidecarRelPath,
    currentSidecarFilename: sidecarFilename,
    originalArtist: artist,
    originalTitle: title,
    currentArtist: artist,
    currentTitle: title,
    lastMtime: 1_700_000_000,
    status: options.status ?? 'active',
  };

  const files: TrackedFileInput[] = [
    {
      role: mediaKind === 'pair' ? 'audio' : 'single',
      fileHash: primaryHash,
      sizeBytes: primarySize,
      currentRelPath: primaryRelPath,
      currentFilename: primaryFilename,
      lastMtime: 1_700_000_000,
    },
  ];
  if (mediaKind === 'pair' && sidecarRelPath !== null && sidecarFilename !== null && sidecarHash !== null) {
    files.push({
      role: 'sidecar',
      fileHash: sidecarHash,
      sizeBytes: sidecarSize,
      currentRelPath: sidecarRelPath,
      currentFilename: sidecarFilename,
      lastMtime: 1_700_000_000,
    });
  }

  const trackedMediaId = repository.insertUnit(input, files);
  const unit = repository.getUnit(trackedMediaId);
  if (unit === null) throw new Error('seeded unit disappeared');
  return { unit, trackedMediaId };
}

/** Creates the on-disk files for a seeded unit with the exact bytes its rows were fingerprinted from. */
export async function materializeUnit(
  mediaRoot: string,
  repository: TrackerRepository,
  trackedMediaId: number,
): Promise<void> {
  const unit = repository.getUnit(trackedMediaId);
  if (unit === null) throw new Error('unit not found');
  const files = repository.listFilesForUnit(trackedMediaId);

  for (const file of files) {
    const absPath = path.join(mediaRoot, file.currentRelPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, seededBytes.get(file.fileHash) ?? Buffer.alloc(file.sizeBytes, file.role.charCodeAt(0)));
  }
}

/** Builds a `TrackedUnitRecord` without touching a database (pure unit tests). */
export function fakeUnit(overrides: Partial<TrackedUnitRecord> = {}): TrackedUnitRecord {
  const currentRelPath = overrides.currentRelPath ?? 'Artist - Song.mp3';
  const currentFilename = overrides.currentFilename ?? currentRelPath.substring(currentRelPath.lastIndexOf('/') + 1);
  return {
    id: 1,
    unitFingerprint: 'fingerprint',
    mediaKind: 'single',
    sizeBytesTotal: 10,
    currentRelPath,
    originalRelPath: currentRelPath,
    currentFilename,
    originalFilename: currentFilename,
    currentSidecarRelPath: null,
    originalSidecarRelPath: null,
    currentSidecarFilename: null,
    originalSidecarFilename: null,
    currentArtist: 'Artist',
    currentTitle: 'Song',
    originalArtist: 'Artist',
    originalTitle: 'Song',
    lastMtime: 1_700_000_000,
    firstSeenAt: '2024-01-01T00:00:00.000Z',
    lastSeenAt: '2024-01-01T00:00:00.000Z',
    status: 'active',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Role-specific helper used by tests that only care about a primary file. */
export function primaryRole(mediaKind: MediaKind): FileRole {
  return mediaKind === 'pair' ? 'audio' : 'single';
}
