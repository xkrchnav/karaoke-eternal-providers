/**
 * SQLite implementation of `TrackerRepository` using the built-in `node:sqlite`.
 *
 * Guarantees encoded here:
 * - the database directory is created before opening (first start works),
 * - WAL + `synchronous=NORMAL` + `busy_timeout=5000` + `foreign_keys=ON`,
 * - ISO-8601 (`Date#toISOString()`) timestamps for every `*_at` column,
 * - `original_*` columns and `first_seen_at` are never overwritten by updates,
 * - rows are never deleted; a vanished media unit only changes `status`,
 * - `unit_fingerprint` and `file_hash` are UNIQUE (schema level) and inserts fail
 *   atomically instead of leaving a half-inserted unit behind.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createLogger } from '../logger.js';
import type { Logger } from '../logger.js';
import type {
  EternalLink,
  RenameEventInput,
  RenameEventRecord,
  ScanIssueInput,
  ScanIssueKind,
  ScanIssueRecord,
  ScanRunRecord,
  ScanRunSummary,
  TrackedAliasRecord,
  TrackedFileInput,
  TrackedFileRecord,
  TrackedStatus,
  TrackedUnitInput,
  TrackedUnitRecord,
  TrackedUnitUpdate,
  TrackerRepository,
} from '../types.js';
import { migrate } from './migrations.js';
import {
  FILE_COLUMNS,
  RENAME_EVENT_COLUMNS,
  SCAN_ISSUE_COLUMNS,
  SCAN_RUN_COLUMNS,
  UNIT_COLUMNS,
  mapAliasRow,
  mapFileRow,
  mapRenameEventRow,
  mapScanIssueRow,
  mapScanRunRow,
  mapUnitRow,
  normalizeRelPaths,
  parseRelPaths,
  serializeRelPaths,
  toRowId,
} from './rows.js';
import type { ColumnValue, SqlRow } from './rows.js';

export interface OpenTrackerRepositoryOptions {
  /** Tracker SQLite file. `:memory:` is supported for tests. */
  dbPath: string;
  logger?: Logger;
}

/** Safety cap for list queries so a bad caller cannot force an unbounded scan. */
const MAX_LIST_LIMIT = 10_000;
/** Fallback used when a caller passes a non-finite limit. */
const DEFAULT_LIST_LIMIT = 100;

const SELECT_UNIT_SQL = `SELECT ${UNIT_COLUMNS} FROM tracked_media`;
const SELECT_FILE_SQL = `SELECT ${FILE_COLUMNS} FROM tracked_media_files`;
const SELECT_RENAME_EVENT_SQL = `SELECT ${RENAME_EVENT_COLUMNS} FROM rename_events`;
const SELECT_SCAN_RUN_SQL = `SELECT ${SCAN_RUN_COLUMNS} FROM scan_runs`;
const SELECT_SCAN_ISSUE_SQL = `SELECT ${SCAN_ISSUE_COLUMNS} FROM scan_issues`;

const INSERT_UNIT_SQL = `
INSERT INTO tracked_media (
  unit_fingerprint, media_kind, size_bytes_total,
  current_rel_path, original_rel_path, current_abs_path,
  current_sidecar_rel_path, original_sidecar_rel_path, current_sidecar_abs_path,
  original_filename, current_filename, original_sidecar_filename, current_sidecar_filename,
  original_artist, original_title, current_artist, current_title,
  eternal_path_id, eternal_media_id, eternal_song_id,
  last_mtime, first_seen_at, last_seen_at, status, created_at, updated_at
) VALUES (
  ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?, ?, ?
)`;

const INSERT_FILE_SQL = `
INSERT INTO tracked_media_files (
  tracked_media_id, role, file_hash, size_bytes,
  current_rel_path, original_rel_path, current_abs_path,
  current_filename, original_filename, last_mtime, last_seen_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPSERT_FILE_SQL = `
INSERT INTO tracked_media_files (
  tracked_media_id, role, file_hash, size_bytes,
  current_rel_path, original_rel_path, current_abs_path,
  current_filename, original_filename, last_mtime, last_seen_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(file_hash) DO UPDATE SET
  size_bytes = excluded.size_bytes,
  current_rel_path = excluded.current_rel_path,
  current_abs_path = excluded.current_abs_path,
  current_filename = excluded.current_filename,
  last_mtime = excluded.last_mtime,
  last_seen_at = excluded.last_seen_at`;

const INSERT_RENAME_EVENT_SQL = `
INSERT INTO rename_events (
  tracked_media_id, role, old_rel_path, new_rel_path, detected_at, applied_to_eternal, error
) VALUES (?, ?, ?, ?, ?, ?, ?)`;

const INSERT_SCAN_ISSUE_SQL = `
INSERT INTO scan_issues (kind, rel_paths, detail, detected_at, resolved_at)
VALUES (?, ?, ?, ?, NULL)`;

const ALIAS_COLUMNS = [
  'id AS tracked_media_id',
  'media_kind',
  'status',
  'original_filename',
  'current_filename',
  'original_sidecar_filename',
  'current_sidecar_filename',
  'original_artist',
  'original_title',
  'current_artist',
  'current_title',
].join(', ');

/** Column for each mutable `TrackedUnitUpdate` field. `original_*` is absent on purpose. */
const UNIT_UPDATE_COLUMNS: Readonly<Record<keyof TrackedUnitUpdate, string>> = {
  unitFingerprint: 'unit_fingerprint',
  mediaKind: 'media_kind',
  sizeBytesTotal: 'size_bytes_total',
  currentRelPath: 'current_rel_path',
  currentAbsPath: 'current_abs_path',
  currentSidecarRelPath: 'current_sidecar_rel_path',
  currentSidecarAbsPath: 'current_sidecar_abs_path',
  currentFilename: 'current_filename',
  currentSidecarFilename: 'current_sidecar_filename',
  currentArtist: 'current_artist',
  currentTitle: 'current_title',
  lastMtime: 'last_mtime',
  status: 'status',
  lastSeenAt: 'last_seen_at',
};

function nowIso(): string {
  return new Date().toISOString();
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.max(0, Math.min(MAX_LIST_LIMIT, Math.floor(limit)));
}

/** Runs `work` in one immediate transaction; rolls back and rethrows on failure. */
function withTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction may already have been rolled back by SQLite.
    }
    throw error;
  }
}

/** Builds the dynamic SET clause for `updateUnit`; `undefined` values are ignored. */
function buildUnitUpdate(update: TrackedUnitUpdate): { sql: string; params: ColumnValue[] } {
  const sets: string[] = [];
  const params: ColumnValue[] = [];

  for (const [field, column] of Object.entries(UNIT_UPDATE_COLUMNS) as Array<
    [keyof TrackedUnitUpdate, string]
  >) {
    if (!(field in update)) continue;
    const value = update[field];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(value);
  }

  sets.push('updated_at = ?');
  params.push(nowIso());

  return { sql: `UPDATE tracked_media SET ${sets.join(', ')} WHERE id = ?`, params };
}

/** Opens (and migrates) the tracker database and returns the repository facade. */
export function openTrackerRepository(options: OpenTrackerRepositoryOptions): TrackerRepository {
  const logger = options.logger ?? createLogger('silent');
  const dbPath = options.dbPath;

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  try {
    // WAL keeps readers (API) and the scanner writer from blocking each other;
    // normal sync is the recommended pairing for WAL. Stored journal_mode is
    // persistent per database file, the other pragmas are per connection.
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
    migrate(db, logger);
  } catch (error) {
    db.close();
    throw error;
  }

  logger.debug('tracker database opened', { dbPath });

  let closed = false;

  const unitById = db.prepare(`${SELECT_UNIT_SQL} WHERE id = ?`);
  const unitByFingerprint = db.prepare(`${SELECT_UNIT_SQL} WHERE unit_fingerprint = ?`);
  const unitByFileHash = db.prepare(
    `SELECT ${UNIT_COLUMNS.split(', ')
      .map((column) => `tracked_media.${column}`)
      .join(', ')}
     FROM tracked_media
     JOIN tracked_media_files ON tracked_media_files.tracked_media_id = tracked_media.id
     WHERE tracked_media_files.file_hash = ?
     LIMIT 1`,
  );
  const unitsByStatus = db.prepare(`${SELECT_UNIT_SQL} WHERE status = ? ORDER BY id`);
  const allUnits = db.prepare(`${SELECT_UNIT_SQL} ORDER BY id`);
  const countUnits = db.prepare('SELECT COUNT(*) AS count FROM tracked_media');
  const insertUnitStatement = db.prepare(INSERT_UNIT_SQL);
  const insertFileStatement = db.prepare(INSERT_FILE_SQL);
  const upsertFileStatement = db.prepare(UPSERT_FILE_SQL);
  const touchUnitStatement = db.prepare(
    'UPDATE tracked_media SET last_seen_at = ?, updated_at = ?, last_mtime = COALESCE(?, last_mtime) WHERE id = ?',
  );
  const setUnitStatusStatement = db.prepare(
    'UPDATE tracked_media SET status = ?, updated_at = ? WHERE id = ?',
  );
  const setUnitEternalLinkStatement = db.prepare(
    'UPDATE tracked_media SET eternal_path_id = ?, eternal_media_id = ?, eternal_song_id = ?, updated_at = ? WHERE id = ?',
  );
  const fileById = db.prepare(`${SELECT_FILE_SQL} WHERE tracked_media_id = ? ORDER BY id`);
  const allAliases = db.prepare(`SELECT ${ALIAS_COLUMNS} FROM tracked_media ORDER BY id`);
  const insertRenameEventStatement = db.prepare(INSERT_RENAME_EVENT_SQL);
  const updateRenameEventAppliedStatement = db.prepare(
    'UPDATE rename_events SET applied_to_eternal = ?, error = ? WHERE id = ?',
  );
  const listRenameEventsStatement = db.prepare(
    `${SELECT_RENAME_EVENT_SQL} ORDER BY detected_at DESC, id DESC LIMIT ?`,
  );
  const listRenameEventsForUnitStatement = db.prepare(
    `${SELECT_RENAME_EVENT_SQL} WHERE tracked_media_id = ? ORDER BY detected_at ASC, id ASC`,
  );
  const insertScanRunStatement = db.prepare('INSERT INTO scan_runs (started_at) VALUES (?)');
  const finishScanRunStatement = db.prepare(
    `UPDATE scan_runs SET
       finished_at = ?, units_seen = ?, files_seen = ?, new_units = ?,
       renames_detected = ?, conflicts = ?, incompletes = ?, error = ?
     WHERE id = ?`,
  );
  const lastFinishedScanRun = db.prepare(
    `${SELECT_SCAN_RUN_SQL} WHERE finished_at IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1`,
  );
  const openIssuesByKind = db.prepare(
    `${SELECT_SCAN_ISSUE_SQL} WHERE kind = ? AND resolved_at IS NULL ORDER BY detected_at, id`,
  );
  const openIssueIdsByKind = db.prepare(
    'SELECT id, rel_paths FROM scan_issues WHERE kind = ? AND resolved_at IS NULL',
  );
  const insertScanIssueStatement = db.prepare(INSERT_SCAN_ISSUE_SQL);
  const updateScanIssueDetailStatement = db.prepare('UPDATE scan_issues SET detail = ? WHERE id = ?');
  const resolveScanIssueStatement = db.prepare('UPDATE scan_issues SET resolved_at = ? WHERE id = ?');

  const repository: TrackerRepository = {
    findUnitByFingerprint(unitFingerprint: string): TrackedUnitRecord | null {
      const row = unitByFingerprint.get(unitFingerprint) as SqlRow | undefined;
      return row === undefined ? null : mapUnitRow(row);
    },

    findUnitByFileHash(fileHash: string): TrackedUnitRecord | null {
      const row = unitByFileHash.get(fileHash) as SqlRow | undefined;
      return row === undefined ? null : mapUnitRow(row);
    },

    getUnit(id: number): TrackedUnitRecord | null {
      const row = unitById.get(id) as SqlRow | undefined;
      return row === undefined ? null : mapUnitRow(row);
    },

    listUnitsByStatus(status: TrackedStatus): TrackedUnitRecord[] {
      return (unitsByStatus.all(status) as SqlRow[]).map(mapUnitRow);
    },

    listAllUnits(): TrackedUnitRecord[] {
      return (allUnits.all() as SqlRow[]).map(mapUnitRow);
    },

    countUnits(): number {
      const row = countUnits.get() as SqlRow | undefined;
      return row === undefined ? 0 : Number(row['count'] ?? 0);
    },

    listFilesForUnit(trackedMediaId: number): TrackedFileRecord[] {
      return (fileById.all(trackedMediaId) as SqlRow[]).map(mapFileRow);
    },

    insertUnit(unit: TrackedUnitInput, files: TrackedFileInput[]): number {
      return withTransaction(db, () => {
        const timestamp = nowIso();
        const result = insertUnitStatement.run(
          unit.unitFingerprint,
          unit.mediaKind,
          unit.sizeBytesTotal,
          unit.currentRelPath,
          unit.currentRelPath,
          unit.currentAbsPath,
          unit.currentSidecarRelPath,
          unit.currentSidecarRelPath,
          unit.currentSidecarAbsPath,
          unit.originalFilename,
          unit.currentFilename,
          unit.originalSidecarFilename,
          unit.currentSidecarFilename,
          unit.originalArtist,
          unit.originalTitle,
          unit.currentArtist,
          unit.currentTitle,
          unit.eternalPathId,
          unit.eternalMediaId,
          unit.eternalSongId,
          unit.lastMtime,
          timestamp,
          timestamp,
          unit.status,
          timestamp,
          timestamp,
        );

        const trackedMediaId = toRowId(result.lastInsertRowid);

        for (const file of files) {
          insertFileStatement.run(
            trackedMediaId,
            file.role,
            file.fileHash,
            file.sizeBytes,
            file.currentRelPath,
            file.currentRelPath,
            file.currentAbsPath,
            file.currentFilename,
            file.currentFilename,
            file.lastMtime,
            timestamp,
          );
        }

        return trackedMediaId;
      });
    },

    updateUnit(id: number, update: TrackedUnitUpdate): void {
      const { sql, params } = buildUnitUpdate(update);
      db.prepare(sql).run(...params, id);
    },

    upsertFile(trackedMediaId: number, file: TrackedFileInput): void {
      upsertFileStatement.run(
        trackedMediaId,
        file.role,
        file.fileHash,
        file.sizeBytes,
        file.currentRelPath,
        file.currentRelPath,
        file.currentAbsPath,
        file.currentFilename,
        file.currentFilename,
        file.lastMtime,
        nowIso(),
      );
    },

    touchUnit(id: number, lastSeenAt: string, lastMtime: number | null): void {
      // `last_mtime = COALESCE(?, last_mtime)` keeps the known mtime when the
      // caller has none; it never clears a previously stored value.
      touchUnitStatement.run(lastSeenAt, lastSeenAt, lastMtime, id);
    },

    setUnitStatus(id: number, status: TrackedStatus, updatedAt: string): void {
      setUnitStatusStatement.run(status, updatedAt, id);
    },

    setUnitEternalLink(id: number, link: EternalLink | null, updatedAt: string): void {
      setUnitEternalLinkStatement.run(
        link === null ? null : link.pathId,
        link === null ? null : link.mediaId,
        link === null ? null : link.songId,
        updatedAt,
        id,
      );
    },

    listTrackedAliases(): TrackedAliasRecord[] {
      const aliases = (allAliases.all() as SqlRow[]).map(mapAliasRow);
      // One row per distinct alias identity: two units that resolve to exactly
      // the same names are one entry in the provider-facing feed.
      const seen = new Set<string>();
      const unique: TrackedAliasRecord[] = [];
      for (const alias of aliases) {
        const key = JSON.stringify([
          alias.originalFilename,
          alias.currentFilename,
          alias.originalSidecarFilename,
          alias.currentSidecarFilename,
          alias.originalArtist,
          alias.originalTitle,
          alias.currentArtist,
          alias.currentTitle,
        ]);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(alias);
      }
      return unique;
    },

    insertRenameEvent(event: RenameEventInput): number {
      const result = insertRenameEventStatement.run(
        event.trackedMediaId,
        event.role,
        event.oldRelPath,
        event.newRelPath,
        event.detectedAt,
        event.appliedToEternal ? 1 : 0,
        event.error,
      );
      return toRowId(result.lastInsertRowid);
    },

    updateRenameEventApplied(id: number, applied: boolean, error: string | null): void {
      updateRenameEventAppliedStatement.run(applied ? 1 : 0, error, id);
    },

    listRenameEvents(limit: number): RenameEventRecord[] {
      return (listRenameEventsStatement.all(clampLimit(limit)) as SqlRow[]).map(mapRenameEventRow);
    },

    listRenameEventsForUnit(trackedMediaId: number): RenameEventRecord[] {
      return (listRenameEventsForUnitStatement.all(trackedMediaId) as SqlRow[]).map(mapRenameEventRow);
    },

    startScanRun(startedAt: string): number {
      const result = insertScanRunStatement.run(startedAt);
      return toRowId(result.lastInsertRowid);
    },

    finishScanRun(id: number, summary: ScanRunSummary): void {
      finishScanRunStatement.run(
        summary.finishedAt,
        summary.unitsSeen,
        summary.filesSeen,
        summary.newUnits,
        summary.renamesDetected,
        summary.conflicts,
        summary.incompletes,
        summary.error,
        id,
      );
    },

    getLastScanRun(): ScanRunRecord | null {
      const row = lastFinishedScanRun.get() as SqlRow | undefined;
      return row === undefined ? null : mapScanRunRow(row);
    },

    syncScanIssues(scanRunId: number, seen: ScanIssueInput[], now: string): void {
      // `scan_issues` stores the currently open issues, not their scan-run link;
      // the id is part of the public contract for future use.
      void scanRunId;

      withTransaction(db, () => {
        // Collapse duplicate identities in the input; the last occurrence wins.
        const current = new Map<
          string,
          { kind: ScanIssueKind; relPaths: string[]; detail: string; detectedAt: string }
        >();
        for (const issue of seen) {
          const relPaths = normalizeRelPaths(issue.relPaths);
          const key = `${issue.kind}\u0000${JSON.stringify(relPaths)}`;
          current.set(key, {
            kind: issue.kind,
            relPaths,
            detail: issue.detail,
            detectedAt: issue.detectedAt,
          });
        }

        for (const kind of ['incomplete', 'conflict'] as const) {
          const openRows = openIssueIdsByKind.all(kind) as SqlRow[];
          const openByKey = new Map<string, number>();

          for (const row of openRows) {
            const id = Number(row['id']);
            const rawRelPaths = row['rel_paths'];
            const relPaths = typeof rawRelPaths === 'string' ? parseRelPaths(rawRelPaths) : [];
            openByKey.set(`${kind}\u0000${JSON.stringify(relPaths)}`, id);
          }

          for (const [key, issue] of current) {
            if (issue.kind !== kind) continue;
            const existingId = openByKey.get(key);

            if (existingId !== undefined) {
              // Still open: refresh the human-readable detail, keep the original
              // detection timestamp (the issue did not go away in between).
              updateScanIssueDetailStatement.run(issue.detail, existingId);
              openByKey.delete(key);
            } else {
              insertScanIssueStatement.run(
                kind,
                serializeRelPaths(issue.relPaths),
                issue.detail,
                issue.detectedAt,
              );
            }
          }

          // Every open issue of this kind that the current scan did not report is
          // gone; mark it resolved instead of deleting history.
          for (const id of openByKey.values()) {
            resolveScanIssueStatement.run(now, id);
          }
        }
      });
    },

    listOpenIssues(kind: ScanIssueKind): ScanIssueRecord[] {
      return (openIssuesByKind.all(kind) as SqlRow[]).map(mapScanIssueRow);
    },

    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Checkpointing is best-effort; closing the handle must not fail because
        // another connection is using the database.
      }
      if (db.isOpen) db.close();
      logger.debug('tracker database closed', { dbPath });
    },
  };

  return repository;
}
