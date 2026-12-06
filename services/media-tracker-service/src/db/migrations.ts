/**
 * Versioned migrations for the tracker SQLite database.
 *
 * The schema is derived from the tracker schema in the feature spec
 * (`tracked_media`, `tracked_media_files`, `rename_events`, `scan_runs`) plus one
 * small extension table (`scan_issues`) that stores the currently open scanner
 * issues so `GET /api/reports/conflicts` / `.../incomplete` can report them.
 *
 * Migrations are applied in order inside a transaction and recorded in SQLite's
 * `PRAGMA user_version`. Never edit an already released migration: append a new
 * one and bump `LATEST_SCHEMA_VERSION` implicitly via the array.
 *
 * Schema rules encoded here (they are enforced by SQL where SQLite can):
 * - `tracked_media.unit_fingerprint` and `tracked_media_files.file_hash` are UNIQUE.
 * - `media_kind` / `role` are constrained to the known values.
 * - `original_*` columns are never written by the repository after insertion.
 * - Rows are never deleted by the service; rows only change status.
 */

import type { DatabaseSync } from 'node:sqlite';

import type { Logger } from '../logger.js';

export interface Migration {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
}

/** The tracker schema at version 1: tracker tables + indexes + scan issue extension. */
const MIGRATION_1_SQL = `
CREATE TABLE tracked_media (
  id INTEGER PRIMARY KEY,
  unit_fingerprint TEXT NOT NULL UNIQUE,
  media_kind TEXT NOT NULL CHECK (media_kind IN ('single','pair')),

  size_bytes_total INTEGER NOT NULL,

  current_rel_path TEXT NOT NULL,        -- primary path (audio file for pairs)
  original_rel_path TEXT NOT NULL,
  current_abs_path TEXT NOT NULL,

  current_sidecar_rel_path TEXT,         -- null for single
  original_sidecar_rel_path TEXT,        -- null for single
  current_sidecar_abs_path TEXT,         -- null for single

  original_filename TEXT NOT NULL,       -- audio filename (or single filename)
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
  -- active | missing | conflict | unlinked | incomplete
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

CREATE UNIQUE INDEX idx_tracked_media_files_hash
  ON tracked_media_files(file_hash);

CREATE INDEX idx_tracked_media_files_unit
  ON tracked_media_files(tracked_media_id);

CREATE INDEX idx_tracked_media_status
  ON tracked_media(status);

CREATE INDEX idx_tracked_media_current_rel_path
  ON tracked_media(current_rel_path);

CREATE INDEX idx_tracked_media_original_rel_path
  ON tracked_media(original_rel_path);

CREATE TABLE rename_events (
  id INTEGER PRIMARY KEY,
  tracked_media_id INTEGER NOT NULL,
  role TEXT NOT NULL,                    -- single | audio | sidecar
  old_rel_path TEXT NOT NULL,
  new_rel_path TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  applied_to_eternal INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  FOREIGN KEY(tracked_media_id) REFERENCES tracked_media(id)
);

CREATE INDEX idx_rename_events_unit
  ON rename_events(tracked_media_id);

CREATE INDEX idx_rename_events_detected_at
  ON rename_events(detected_at DESC, id DESC);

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

CREATE INDEX idx_scan_runs_started_at
  ON scan_runs(started_at DESC, id DESC);

-- Extension beyond the spec schema: the currently open scan issues. The spec's
-- repository contract needs syncScanIssues()/listOpenIssues(), which the four
-- spec tables cannot represent without deleting rows.
CREATE TABLE scan_issues (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('incomplete','conflict')),
  rel_paths TEXT NOT NULL,               -- JSON array of normalized relative POSIX paths
  detail TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_scan_issues_kind
  ON scan_issues(kind, resolved_at);

-- At most one open issue per identity; keeps syncScanIssues() idempotent even
-- if a buggy scanner emits the same issue twice.
CREATE UNIQUE INDEX idx_scan_issues_open_identity
  ON scan_issues(kind, rel_paths)
  WHERE resolved_at IS NULL;
`;

/** All migrations in ascending version order. Append new entries, never edit old ones. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'tracked media, tracked files, rename events, scan runs, scan issues',
    sql: MIGRATION_1_SQL,
  },
];

/** Highest schema version this build understands. */
export const LATEST_SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (highest, migration) => Math.max(highest, migration.version),
  0,
);

function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  const value = row?.['user_version'];

  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return 0;
}

/**
 * Applies every migration newer than the database's `PRAGMA user_version`.
 *
 * Throws when the database was written by a newer build: silently using an old
 * service against a newer schema could corrupt tracker state.
 */
export function migrate(db: DatabaseSync, logger?: Logger): number {
  const currentVersion = readSchemaVersion(db);

  if (currentVersion > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `tracker database schema version ${currentVersion} is newer than this service supports (${LATEST_SCHEMA_VERSION}); ` +
        'upgrade the service or point TRACKER_DB_PATH at a fresh database',
    );
  }

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) continue;

    logger?.info('applying tracker database migration', {
      version: migration.version,
      description: migration.description,
    });

    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      throw error;
    }
  }

  logger?.debug('tracker database schema ready', { version: LATEST_SCHEMA_VERSION });
  return LATEST_SCHEMA_VERSION;
}
