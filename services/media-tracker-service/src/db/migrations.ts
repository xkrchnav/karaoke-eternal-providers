/**
 * Versioned migrations for the tracker SQLite database.
 *
 * Schema overview (see `DESIGN.md` for the rationale):
 *
 * - `tracked_media` / `tracked_media_files`: content-identity index. `original_*`
 *   columns are written once and never updated; `current_*` follows renames.
 * - `rename_events`: audit trail of every filesystem rename (scanner-external
 *   moves, auto-approvals and admin approvals).
 * - `scan_runs` / `scan_issues`: scanner telemetry and the currently open
 *   incomplete/ambiguous units.
 * - `curation_queue`, `known_artists`, `locks`: the admin curation workflow.
 *
 * There are deliberately no `eternal_*` columns and no Karaoke Eternal database
 * access anywhere in this service.
 *
 * Migrations are applied in order inside a transaction and recorded in SQLite's
 * `PRAGMA user_version`. Never edit an already released migration: append a new
 * one instead.
 *
 * Schema rules encoded here (enforced by SQL where SQLite can):
 * - `tracked_media.unit_fingerprint` and `tracked_media_files.file_hash` are UNIQUE.
 * - `media_kind`, `role`, `status` and curation statuses are constrained.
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

/** The tracker schema at version 1. */
const MIGRATION_1_SQL = `
CREATE TABLE tracked_media (
  id INTEGER PRIMARY KEY,
  unit_fingerprint TEXT NOT NULL UNIQUE,
  media_kind TEXT NOT NULL CHECK (media_kind IN ('single','pair')),

  size_bytes_total INTEGER NOT NULL,

  current_rel_path TEXT NOT NULL,
  original_rel_path TEXT NOT NULL,
  current_filename TEXT NOT NULL,
  original_filename TEXT NOT NULL,

  current_sidecar_rel_path TEXT,
  original_sidecar_rel_path TEXT,
  current_sidecar_filename TEXT,
  original_sidecar_filename TEXT,

  current_artist TEXT,
  current_title TEXT,
  original_artist TEXT,
  original_title TEXT,

  last_mtime INTEGER,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','missing','conflict','incomplete')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_tracked_media_status
  ON tracked_media(status);

CREATE INDEX idx_tracked_media_current_rel_path
  ON tracked_media(current_rel_path);

CREATE INDEX idx_tracked_media_original_rel_path
  ON tracked_media(original_rel_path);

CREATE TABLE tracked_media_files (
  id INTEGER PRIMARY KEY,
  tracked_media_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('single','audio','sidecar')),
  file_hash TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  current_rel_path TEXT NOT NULL,
  original_rel_path TEXT NOT NULL,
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

CREATE TABLE rename_events (
  id INTEGER PRIMARY KEY,
  tracked_media_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('single','audio','sidecar')),
  old_rel_path TEXT NOT NULL,
  new_rel_path TEXT NOT NULL,
  performed_by TEXT NOT NULL,            -- 'scanner' | 'auto' | admin username
  detected_at TEXT NOT NULL,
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

-- Admin review queue: one row per tracked unit.
CREATE TABLE curation_queue (
  id INTEGER PRIMARY KEY,
  tracked_media_id INTEGER NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','auto_approved','skipped','conflict','incomplete')),
  proposed_artist TEXT,
  proposed_title TEXT,
  approved_artist TEXT,
  approved_title TEXT,
  approved_filename TEXT,
  approved_sidecar_filename TEXT,
  auto_approval_reason TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  notes TEXT,
  FOREIGN KEY(tracked_media_id) REFERENCES tracked_media(id)
);

CREATE INDEX idx_curation_status
  ON curation_queue(status);

-- Learned artists (from approvals), used for auto-approval.
CREATE TABLE known_artists (
  id INTEGER PRIMARY KEY,
  artist_key TEXT NOT NULL UNIQUE,       -- normalizeLookupKey(): lowercase, trimmed, punctuation-collapsed
  display_artist TEXT NOT NULL,          -- original casing from the first approval
  first_approved_at TEXT NOT NULL,
  approve_count INTEGER NOT NULL DEFAULT 1
);

-- Short-lived advisory locks to prevent concurrent approval of the same unit.
CREATE TABLE locks (
  tracked_media_id INTEGER PRIMARY KEY,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  holder TEXT NOT NULL,
  FOREIGN KEY(tracked_media_id) REFERENCES tracked_media(id)
);

-- Extension: the currently open scan issues. A tracked unit can only represent a
-- complete unit, so files of an incomplete pair / ambiguous bucket live here
-- until the operator fixes them. Rows are resolved, never deleted.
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

CREATE UNIQUE INDEX idx_scan_issues_open_identity
  ON scan_issues(kind, rel_paths)
  WHERE resolved_at IS NULL;
`;

/** All migrations in ascending version order. Append new entries, never edit old ones. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description:
      'tracked media, tracked files, rename events, scan runs/issues, curation queue, known artists, locks',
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
