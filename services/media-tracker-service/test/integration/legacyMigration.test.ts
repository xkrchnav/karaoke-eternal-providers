import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { openTestRepository, makeTempDir, removeTempDir, testConfig } from '../helpers.js';

/**
 * Schema produced by the previous PR #6 implementation. Its `user_version` is
 * also 1, so the new service must detect it from the columns and rebuild it
 * instead of failing while preparing `rename_events.performed_by`.
 */
const LEGACY_SCHEMA_SQL = `
CREATE TABLE tracked_media (
  id INTEGER PRIMARY KEY,
  unit_fingerprint TEXT NOT NULL UNIQUE,
  media_kind TEXT NOT NULL CHECK (media_kind IN ('single','pair')),
  size_bytes_total INTEGER NOT NULL,
  current_rel_path TEXT NOT NULL,
  original_rel_path TEXT NOT NULL,
  current_abs_path TEXT NOT NULL,
  current_sidecar_rel_path TEXT,
  original_sidecar_rel_path TEXT,
  current_sidecar_abs_path TEXT,
  original_filename TEXT NOT NULL,
  current_filename TEXT NOT NULL,
  original_sidecar_filename TEXT,
  current_sidecar_filename TEXT,
  original_artist TEXT,
  original_title TEXT,
  current_artist TEXT,
  current_title TEXT,
  eternal_path_id INTEGER,
  eternal_media_id INTEGER,
  eternal_song_id INTEGER,
  last_mtime INTEGER,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE tracked_media_files (
  id INTEGER PRIMARY KEY,
  tracked_media_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('single','audio','sidecar')),
  file_hash TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  current_rel_path TEXT NOT NULL,
  original_rel_path TEXT NOT NULL,
  current_abs_path TEXT NOT NULL,
  current_filename TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  last_mtime INTEGER,
  last_seen_at TEXT NOT NULL,
  FOREIGN KEY(tracked_media_id) REFERENCES tracked_media(id)
);

CREATE UNIQUE INDEX idx_tracked_media_files_hash ON tracked_media_files(file_hash);
CREATE INDEX idx_tracked_media_status ON tracked_media(status);

CREATE TABLE rename_events (
  id INTEGER PRIMARY KEY,
  tracked_media_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  old_rel_path TEXT NOT NULL,
  new_rel_path TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  applied_to_eternal INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  FOREIGN KEY(tracked_media_id) REFERENCES tracked_media(id)
);

CREATE TABLE scan_runs (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  units_seen INTEGER NOT NULL DEFAULT 0,
  files_seen INTEGER NOT NULL DEFAULT 0,
  new_units INTEGER NOT NULL DEFAULT 0,
  renames_detected INTEGER NOT NULL DEFAULT 0,
  conflicts INTEGER NOT NULL DEFAULT 0,
  incompletes INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE scan_issues (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('incomplete','conflict')),
  rel_paths TEXT NOT NULL,
  detail TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  resolved_at TEXT
);

PRAGMA user_version = 1;
`;

function createLegacyDatabase(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(LEGACY_SCHEMA_SQL);

    const insertUnit = db.prepare(`
      INSERT INTO tracked_media (
        id, unit_fingerprint, media_kind, size_bytes_total,
        current_rel_path, original_rel_path, current_abs_path,
        current_sidecar_rel_path, original_sidecar_rel_path, current_sidecar_abs_path,
        original_filename, current_filename, original_sidecar_filename, current_sidecar_filename,
        original_artist, original_title, current_artist, current_title,
        eternal_path_id, eternal_media_id, eternal_song_id,
        last_mtime, first_seen_at, last_seen_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    insertUnit.run(
      1,
      'legacy-fingerprint-1',
      'pair',
      30,
      'old.mp3',
      'old.mp3',
      '/media/old.mp3',
      'old.cdg',
      'old.cdg',
      '/media/old.cdg',
      'old.mp3',
      'old.mp3',
      'old.cdg',
      'old.cdg',
      'Legacy Artist',
      'Legacy Song',
      'Legacy Artist',
      'Legacy Song',
      11,
      22,
      33,
      1_700_000_000,
      '2024-01-01T00:00:00.000Z',
      '2024-01-02T00:00:00.000Z',
      'unlinked',
      '2024-01-01T00:00:00.000Z',
      '2024-01-02T00:00:00.000Z',
    );
    insertUnit.run(
      2,
      'legacy-fingerprint-2',
      'single',
      10,
      'gone.mp4',
      'gone.mp4',
      '/media/gone.mp4',
      null,
      null,
      null,
      'gone.mp4',
      'gone.mp4',
      null,
      null,
      null,
      null,
      'Legacy Artist',
      'Gone Song',
      null,
      null,
      null,
      1_700_000_000,
      '2024-01-01T00:00:00.000Z',
      '2024-01-02T00:00:00.000Z',
      'missing',
      '2024-01-01T00:00:00.000Z',
      '2024-01-02T00:00:00.000Z',
    );

    const insertFile = db.prepare(`
      INSERT INTO tracked_media_files (
        id, tracked_media_id, role, file_hash, size_bytes,
        current_rel_path, original_rel_path, current_abs_path,
        current_filename, original_filename, last_mtime, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insertFile.run(1, 1, 'audio', 'legacy-hash-audio', 20, 'old.mp3', 'old.mp3', '/media/old.mp3', 'old.mp3', 'old.mp3', 1, '2024-01-02T00:00:00.000Z');
    insertFile.run(2, 1, 'sidecar', 'legacy-hash-cdg', 10, 'old.cdg', 'old.cdg', '/media/old.cdg', 'old.cdg', 'old.cdg', 1, '2024-01-02T00:00:00.000Z');
    insertFile.run(3, 2, 'single', 'legacy-hash-video', 10, 'gone.mp4', 'gone.mp4', '/media/gone.mp4', 'gone.mp4', 'gone.mp4', 1, '2024-01-02T00:00:00.000Z');

    db.prepare(`
      INSERT INTO rename_events (id, tracked_media_id, role, old_rel_path, new_rel_path, detected_at, applied_to_eternal, error)
      VALUES (1, 1, 'audio', 'before.mp3', 'old.mp3', '2024-01-02T00:00:00.000Z', 0, NULL)`).run();

    db.prepare(`
      INSERT INTO scan_runs (id, started_at, finished_at, units_seen, files_seen, new_units, renames_detected, conflicts, incompletes, error)
      VALUES (1, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:01.000Z', 2, 3, 2, 1, 0, 0, NULL)`).run();
  } finally {
    db.close();
  }
}

test('opening a legacy PR #6 database migrates it in place and keeps useful state', async (t) => {
  const root = await makeTempDir();
  const config = testConfig({
    MEDIA_ROOT: path.join(root, 'media'),
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
  });

  createLegacyDatabase(config.trackerDbPath);

  // This used to throw: `table rename_events has no column named performed_by`.
  const repository = openTestRepository(config.trackerDbPath);
  t.after(async () => {
    repository.close();
    await removeTempDir(root);
  });

  const units = repository.listUnits();
  assert.equal(units.length, 2);
  assert.deepEqual(
    units.map((unit) => [unit.id, unit.status, unit.currentRelPath]),
    [
      [1, 'active', 'old.mp3'],
      [2, 'missing', 'gone.mp4'],
    ],
  );
  assert.equal(units[0]?.originalArtist, 'Legacy Artist');

  const files = repository.listFilesForUnit(1);
  assert.deepEqual(
    files.map((file) => file.role),
    ['audio', 'sidecar'],
  );

  const events = repository.listRenameEventsForUnit(1);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.performedBy, 'scanner');
  assert.equal(events[0]?.oldRelPath, 'before.mp3');

  assert.equal(repository.getLastScanRun()?.unitsSeen, 2);

  // The rebuilt tables accept the curation columns and no longer require the
  // legacy `current_abs_path` / `eternal_*` columns.
  const inserted = repository.insertUnit(
    {
      unitFingerprint: 'new-fingerprint',
      mediaKind: 'single',
      sizeBytesTotal: 4,
      currentRelPath: 'new.mp4',
      currentFilename: 'new.mp4',
      currentSidecarRelPath: null,
      currentSidecarFilename: null,
      originalArtist: 'New',
      originalTitle: 'Song',
      currentArtist: 'New',
      currentTitle: 'Song',
      lastMtime: 1,
      status: 'active',
    },
    [
      {
        role: 'single',
        fileHash: 'new-hash',
        sizeBytes: 4,
        currentRelPath: 'new.mp4',
        currentFilename: 'new.mp4',
        lastMtime: 1,
      },
    ],
  );
  repository.insertRenameEvent({
    trackedMediaId: inserted,
    role: 'single',
    oldRelPath: 'before-new.mp4',
    newRelPath: 'new.mp4',
    performedBy: 'admin',
    detectedAt: '2024-01-03T00:00:00.000Z',
  });
  repository.insertCuration({
    trackedMediaId: inserted,
    status: 'pending',
    proposedArtist: 'New',
    proposedTitle: 'Song',
    autoApprovalReason: null,
    notes: null,
    reviewedBy: null,
    reviewedAt: null,
  });

  assert.equal(repository.listCuration(['pending'], {}).total, 1);

  const db = new DatabaseSync(config.trackerDbPath);
  try {
    const versionRow = db.prepare('PRAGMA user_version').get() as Record<string, unknown>;
    assert.equal(Number(versionRow['user_version']), 2);

    const renameColumns = (db.prepare('PRAGMA table_info(rename_events)').all() as Array<Record<string, unknown>>).map(
      (row) => String(row['name']),
    );
    assert.equal(renameColumns.includes('performed_by'), true);
    assert.equal(renameColumns.includes('applied_to_eternal'), false);

    const unitColumns = (db.prepare('PRAGMA table_info(tracked_media)').all() as Array<Record<string, unknown>>).map(
      (row) => String(row['name']),
    );
    assert.equal(unitColumns.includes('current_abs_path'), false);
    assert.equal(unitColumns.some((column) => column.startsWith('eternal_')), false);
  } finally {
    db.close();
  }
});
