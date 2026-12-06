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
import { normalizeLookupKey } from '../normalize.js';
import { compareIgnoreCase } from '../scanner/pathUtils.js';
import type {
  ArtistSuggestion,
  CurationItem,
  CurationListQuery,
  CurationPage,
  CurationQueueInput,
  CurationStatus,
  CurationUpdate,
  KnownArtistRecord,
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
  CURATION_COLUMNS,
  FILE_COLUMNS,
  KNOWN_ARTIST_COLUMNS,
  RENAME_EVENT_COLUMNS,
  SCAN_ISSUE_COLUMNS,
  SCAN_RUN_COLUMNS,
  UNIT_COLUMNS,
  mapAliasRow,
  mapCurationRow,
  mapFileRow,
  mapKnownArtistRow,
  mapRenameEventRow,
  mapScanIssueRow,
  mapScanRunRow,
  mapUnitRow,
  normalizeRelPaths,
  parseRelPaths,
  requiredNumber,
  requiredString,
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
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

const SELECT_UNIT_SQL = `SELECT ${UNIT_COLUMNS} FROM tracked_media`;
const SELECT_FILE_SQL = `SELECT ${FILE_COLUMNS} FROM tracked_media_files`;
const SELECT_RENAME_EVENT_SQL = `SELECT ${RENAME_EVENT_COLUMNS} FROM rename_events`;
const SELECT_SCAN_RUN_SQL = `SELECT ${SCAN_RUN_COLUMNS} FROM scan_runs`;
const SELECT_SCAN_ISSUE_SQL = `SELECT ${SCAN_ISSUE_COLUMNS} FROM scan_issues`;
const SELECT_KNOWN_ARTIST_SQL = `SELECT ${KNOWN_ARTIST_COLUMNS} FROM known_artists`;

/** `tracked_media` columns qualified with an alias, for the curation join. */
export function qualifiedUnitColumns(alias: string): string {
  return UNIT_COLUMNS.split(', ')
    .map((column) => `${alias}.${column}`)
    .join(', ');
}

const SELECT_CURATION_SQL = `
SELECT ${CURATION_COLUMNS}, ${qualifiedUnitColumns('u')}
FROM curation_queue q
JOIN tracked_media u ON u.id = q.tracked_media_id`;

const INSERT_UNIT_SQL = `
INSERT INTO tracked_media (
  unit_fingerprint, media_kind, size_bytes_total,
  current_rel_path, original_rel_path, current_filename, original_filename,
  current_sidecar_rel_path, original_sidecar_rel_path, current_sidecar_filename, original_sidecar_filename,
  original_artist, original_title, current_artist, current_title,
  last_mtime, first_seen_at, last_seen_at, status, created_at, updated_at
) VALUES (
  ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?
)`;

const INSERT_FILE_SQL = `
INSERT INTO tracked_media_files (
  tracked_media_id, role, file_hash, size_bytes,
  current_rel_path, original_rel_path, current_filename, original_filename,
  last_mtime, last_seen_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPSERT_FILE_SQL = `
INSERT INTO tracked_media_files (
  tracked_media_id, role, file_hash, size_bytes,
  current_rel_path, original_rel_path, current_filename, original_filename,
  last_mtime, last_seen_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(file_hash) DO UPDATE SET
  role = excluded.role,
  size_bytes = excluded.size_bytes,
  current_rel_path = excluded.current_rel_path,
  current_filename = excluded.current_filename,
  last_mtime = excluded.last_mtime,
  last_seen_at = excluded.last_seen_at`;

const INSERT_RENAME_EVENT_SQL = `
INSERT INTO rename_events (
  tracked_media_id, role, old_rel_path, new_rel_path, performed_by, detected_at
) VALUES (?, ?, ?, ?, ?, ?)`;

const INSERT_SCAN_ISSUE_SQL = `
INSERT INTO scan_issues (kind, rel_paths, detail, detected_at, resolved_at)
VALUES (?, ?, ?, ?, NULL)`;

const INSERT_CURATION_SQL = `
INSERT INTO curation_queue (
  tracked_media_id, status, proposed_artist, proposed_title,
  auto_approval_reason, notes, reviewed_by, reviewed_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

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
  currentSidecarRelPath: 'current_sidecar_rel_path',
  currentFilename: 'current_filename',
  currentSidecarFilename: 'current_sidecar_filename',
  currentArtist: 'current_artist',
  currentTitle: 'current_title',
  lastMtime: 'last_mtime',
  status: 'status',
  lastSeenAt: 'last_seen_at',
};

/** Column for each mutable `CurationUpdate` field. */
const CURATION_UPDATE_COLUMNS: Readonly<Record<keyof CurationUpdate, string>> = {
  status: 'status',
  proposedArtist: 'proposed_artist',
  proposedTitle: 'proposed_title',
  approvedArtist: 'approved_artist',
  approvedTitle: 'approved_title',
  approvedFilename: 'approved_filename',
  approvedSidecarFilename: 'approved_sidecar_filename',
  autoApprovalReason: 'auto_approval_reason',
  reviewedBy: 'reviewed_by',
  reviewedAt: 'reviewed_at',
  notes: 'notes',
};

function nowIso(): string {
  return new Date().toISOString();
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.max(0, Math.min(MAX_LIST_LIMIT, Math.floor(limit)));
}

function clampPage(page: number | undefined): number {
  if (page === undefined || !Number.isFinite(page) || page < 1) return 1;
  return Math.min(1_000_000, Math.floor(page));
}

function clampPageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isFinite(pageSize) || pageSize < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.floor(pageSize));
}

/** Escapes a user search term for a `LIKE ... ESCAPE '\'` pattern. */
function likePattern(search: string): string {
  const escaped = search.replace(/[\\%_]/g, (character) => `\\${character}`);
  return `%${escaped.toLowerCase()}%`;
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

/** Builds the dynamic SET clause for `updateCuration`; `undefined` values are ignored. */
function buildCurationUpdate(update: CurationUpdate): { sql: string; params: ColumnValue[] } {
  const sets: string[] = [];
  const params: ColumnValue[] = [];

  for (const [field, column] of Object.entries(CURATION_UPDATE_COLUMNS) as Array<
    [keyof CurationUpdate, string]
  >) {
    if (!(field in update)) continue;
    const value = update[field];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(value);
  }

  if (sets.length === 0) throw new Error('updateCuration: no fields to update');
  return { sql: `UPDATE curation_queue SET ${sets.join(', ')} WHERE id = ?`, params };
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

    // Migrations may rebuild tables (the legacy PR #6 schema does); foreign-key
    // enforcement must be off while child tables are dropped/recreated. There is
    // no concurrent access yet, and the check below verifies the result.
    db.exec('PRAGMA foreign_keys = OFF;');
    migrate(db, logger);
    db.exec('PRAGMA foreign_keys = ON;');

    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) {
      logger.warn('tracker database has foreign-key violations after migration', {
        count: violations.length,
      });
    }
  } catch (error) {
    db.close();
    throw error;
  }

  logger.debug('tracker database opened', { dbPath });

  let closed = false;
  let transactionDepth = 0;

  /**
   * Runs `work` in a transaction, joining an already open one. `insertUnit` and
   * `syncScanIssues` use this too, so callers may wrap several repository calls
   * (for example an approval that updates a unit, the queue and known artists)
   * in one atomic unit of work.
   */
  function runTransaction<T>(work: () => T): T {
    if (transactionDepth > 0) {
      transactionDepth += 1;
      try {
        return work();
      } finally {
        transactionDepth -= 1;
      }
    }

    transactionDepth = 1;
    try {
      return withTransaction(db, work);
    } finally {
      transactionDepth = 0;
    }
  }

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
  const fileById = db.prepare(`${SELECT_FILE_SQL} WHERE tracked_media_id = ? ORDER BY id`);
  // Non-missing rows first so the alias de-duplication below keeps a live unit
  // when a stale `missing` copy has identical names.
  const allAliases = db.prepare(
    `SELECT ${ALIAS_COLUMNS} FROM tracked_media ORDER BY (status = 'missing') ASC, id`,
  );
  const insertRenameEventStatement = db.prepare(INSERT_RENAME_EVENT_SQL);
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

  const curationById = db.prepare(`${SELECT_CURATION_SQL} WHERE q.id = ?`);
  const curationByUnit = db.prepare(`${SELECT_CURATION_SQL} WHERE q.tracked_media_id = ?`);
  const insertCurationStatement = db.prepare(INSERT_CURATION_SQL);
  const countCurationSql = (statuses: readonly string[]): string =>
    `SELECT COUNT(*) AS count FROM curation_queue WHERE status IN (${statuses.map(() => '?').join(', ')})`;
  const knownArtists = db.prepare(`${SELECT_KNOWN_ARTIST_SQL} ORDER BY display_artist COLLATE NOCASE`);
  const knownArtistByKey = db.prepare(`${SELECT_KNOWN_ARTIST_SQL} WHERE artist_key = ?`);
  // Priority: known artists (canonical casing) > approved > current > original >
  // proposed. The first row per normalized key wins in `listArtistSuggestions`.
  const artistSuggestionRows = db.prepare(`
    SELECT display_artist AS name, 0 AS priority FROM known_artists
    UNION ALL
    SELECT approved_artist AS name, 1 AS priority
      FROM curation_queue WHERE approved_artist IS NOT NULL AND TRIM(approved_artist) <> ''
    UNION ALL
    SELECT current_artist AS name, 2 AS priority
      FROM tracked_media WHERE current_artist IS NOT NULL AND TRIM(current_artist) <> ''
    UNION ALL
    SELECT original_artist AS name, 3 AS priority
      FROM tracked_media WHERE original_artist IS NOT NULL AND TRIM(original_artist) <> ''
    UNION ALL
    SELECT proposed_artist AS name, 4 AS priority
      FROM curation_queue WHERE proposed_artist IS NOT NULL AND TRIM(proposed_artist) <> ''
  `);
  const recordArtistApprovalStatement = db.prepare(`
    INSERT INTO known_artists (artist_key, display_artist, first_approved_at, approve_count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(artist_key) DO UPDATE SET approve_count = approve_count + 1`);
  const deleteKnownArtistStatement = db.prepare('DELETE FROM known_artists WHERE id = ?');
  const acquireLockStatement = db.prepare(`
    INSERT INTO locks (tracked_media_id, acquired_at, expires_at, holder)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(tracked_media_id) DO UPDATE SET
      acquired_at = excluded.acquired_at,
      expires_at = excluded.expires_at,
      holder = excluded.holder
    WHERE locks.expires_at <= excluded.acquired_at`);
  const releaseLockStatement = db.prepare(
    'DELETE FROM locks WHERE tracked_media_id = ? AND holder = ?',
  );
  const isLockedStatement = db.prepare(
    'SELECT 1 AS locked FROM locks WHERE tracked_media_id = ? AND expires_at > ? LIMIT 1',
  );

  function buildCurationWhere(
    statuses: readonly CurationStatus[],
    search: string | undefined,
  ): { clause: string; params: ColumnValue[] } {
    const conditions: string[] = [];
    const params: ColumnValue[] = [];

    if (statuses.length > 0) {
      conditions.push(`q.status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }

    const term = search?.trim() ?? '';
    if (term !== '') {
      const pattern = likePattern(term);
      const searchable = [
        'u.original_filename',
        'u.current_filename',
        'u.original_artist',
        'u.current_artist',
        'u.original_title',
        'u.current_title',
        'q.proposed_artist',
        'q.proposed_title',
        'q.approved_artist',
        'q.approved_title',
        'q.approved_filename',
      ];
      conditions.push(
        `(${searchable.map((column) => `lower(${column}) LIKE ? ESCAPE '\\'`).join(' OR ')})`,
      );
      for (let index = 0; index < searchable.length; index += 1) params.push(pattern);
    }

    return {
      clause: conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`,
      params,
    };
  }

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

    listUnits(): TrackedUnitRecord[] {
      return (allUnits.all() as SqlRow[]).map(mapUnitRow);
    },

    listUnitsByStatus(status: TrackedStatus): TrackedUnitRecord[] {
      return (unitsByStatus.all(status) as SqlRow[]).map(mapUnitRow);
    },

    countUnits(): number {
      const row = countUnits.get() as SqlRow | undefined;
      return row === undefined ? 0 : Number(row['count'] ?? 0);
    },

    listFilesForUnit(trackedMediaId: number): TrackedFileRecord[] {
      return (fileById.all(trackedMediaId) as SqlRow[]).map(mapFileRow);
    },

    insertUnit(unit: TrackedUnitInput, files: TrackedFileInput[]): number {
      return runTransaction(() => {
        const timestamp = nowIso();
        const result = insertUnitStatement.run(
          unit.unitFingerprint,
          unit.mediaKind,
          unit.sizeBytesTotal,
          unit.currentRelPath,
          unit.currentRelPath,
          unit.currentFilename,
          unit.currentFilename,
          unit.currentSidecarRelPath,
          unit.currentSidecarRelPath,
          unit.currentSidecarFilename,
          unit.currentSidecarFilename,
          unit.originalArtist,
          unit.originalTitle,
          unit.currentArtist,
          unit.currentTitle,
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
        event.performedBy,
        event.detectedAt,
      );
      return toRowId(result.lastInsertRowid);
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

      runTransaction(() => {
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

    insertCuration(input: CurationQueueInput): number {
      const result = insertCurationStatement.run(
        input.trackedMediaId,
        input.status,
        input.proposedArtist,
        input.proposedTitle,
        input.autoApprovalReason,
        input.notes,
        input.reviewedBy,
        input.reviewedAt,
      );
      return toRowId(result.lastInsertRowid);
    },

    getCurationItem(queueId: number): CurationItem | null {
      const row = curationById.get(queueId) as SqlRow | undefined;
      return row === undefined ? null : mapCurationRow(row);
    },

    getCurationItemForUnit(trackedMediaId: number): CurationItem | null {
      const row = curationByUnit.get(trackedMediaId) as SqlRow | undefined;
      return row === undefined ? null : mapCurationRow(row);
    },

    listCuration(statuses: readonly CurationStatus[], query: CurationListQuery): CurationPage {
      const page = clampPage(query.page);
      const pageSize = clampPageSize(query.pageSize);
      const { clause, params } = buildCurationWhere(statuses, query.search);

      const totalRow = db
        .prepare(`SELECT COUNT(*) AS count FROM curation_queue q JOIN tracked_media u ON u.id = q.tracked_media_id ${clause}`)
        .get(...params) as SqlRow | undefined;
      const total = totalRow === undefined ? 0 : Number(totalRow['count'] ?? 0);

      const rows = db
        .prepare(
          `${SELECT_CURATION_SQL} ${clause} ORDER BY q.id DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, pageSize, (page - 1) * pageSize) as SqlRow[];

      return { items: rows.map(mapCurationRow), page, pageSize, total };
    },

    updateCuration(queueId: number, update: CurationUpdate): void {
      const { sql, params } = buildCurationUpdate(update);
      db.prepare(sql).run(...params, queueId);
    },

    countCuration(statuses: readonly CurationStatus[]): number {
      if (statuses.length === 0) return 0;
      const statement = db.prepare(countCurationSql(statuses));
      const row = statement.get(...statuses) as SqlRow | undefined;
      return row === undefined ? 0 : Number(row['count'] ?? 0);
    },

    listKnownArtists(): KnownArtistRecord[] {
      return (knownArtists.all() as SqlRow[]).map(mapKnownArtistRow);
    },

    findKnownArtistByKey(artistKey: string): KnownArtistRecord | null {
      const row = knownArtistByKey.get(artistKey) as SqlRow | undefined;
      return row === undefined ? null : mapKnownArtistRow(row);
    },

    recordArtistApproval(artistKey: string, displayArtist: string, approvedAt: string): void {
      recordArtistApprovalStatement.run(artistKey, displayArtist, approvedAt);
    },

    deleteKnownArtist(id: number): boolean {
      const result = deleteKnownArtistStatement.run(id);
      return Number(result.changes) > 0;
    },

    listArtistSuggestions(): ArtistSuggestion[] {
      const rows = artistSuggestionRows.all() as SqlRow[];
      const byKey = new Map<string, { name: string; priority: number }>();

      for (const row of rows) {
        const name = requiredString(row, 'name').trim();
        if (name === '') continue;
        const priority = requiredNumber(row, 'priority');
        const key = normalizeLookupKey(name);
        if (key === '') continue;

        const existing = byKey.get(key);
        if (existing === undefined || priority < existing.priority) {
          byKey.set(key, { name, priority });
          continue;
        }
        if (priority === existing.priority) {
          const comparison = compareIgnoreCase(name, existing.name);
          // Deterministic tie-break: prefer the exact-string ordering when two
          // spellings only differ by case.
          if (comparison < 0 || (comparison === 0 && name < existing.name)) {
            byKey.set(key, { name, priority });
          }
        }
      }

      return [...byKey.entries()]
        .map(([key, value]) => ({ name: value.name, key, known: value.priority === 0 }))
        .sort(
          (left, right) =>
            compareIgnoreCase(left.name, right.name) ||
            (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
        );
    },

    acquireLock(
      trackedMediaId: number,
      holder: string,
      acquiredAt: string,
      expiresAt: string,
    ): boolean {
      const result = acquireLockStatement.run(trackedMediaId, acquiredAt, expiresAt, holder);
      return Number(result.changes) > 0;
    },

    releaseLock(trackedMediaId: number, holder: string): void {
      releaseLockStatement.run(trackedMediaId, holder);
    },

    isUnitLocked(trackedMediaId: number, now: string): boolean {
      return isLockedStatement.get(trackedMediaId, now) !== undefined;
    },

    transaction<T>(work: () => T): T {
      return runTransaction(work);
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
