/**
 * Row (de)serialization for the tracker SQLite database.
 *
 * The repository talks snake_case SQLite columns; the rest of the service only
 * sees the camelCase record types from `types.ts`. All conversions live here so
 * `trackerDb.ts` stays focused on SQL and transactions.
 */

import type {
  CurationItem,
  CurationStatus,
  FileRole,
  KnownArtistRecord,
  MediaKind,
  RenameEventRecord,
  ScanIssueKind,
  ScanIssueRecord,
  ScanRunRecord,
  TrackedAliasRecord,
  TrackedFileRecord,
  TrackedStatus,
  TrackedUnitRecord,
} from '../types.js';

/** Value `node:sqlite` can return for one column. */
export type ColumnValue = null | number | bigint | string | Uint8Array;

/** One result row from `node:sqlite`; `get()`/`all()` always key by column name. */
export type SqlRow = Record<string, ColumnValue | undefined>;

export const MEDIA_KINDS = ['single', 'pair'] as const satisfies readonly MediaKind[];

export const FILE_ROLES = ['single', 'audio', 'sidecar'] as const satisfies readonly FileRole[];

export const TRACKED_STATUSES = [
  'active',
  'missing',
  'conflict',
  'incomplete',
] as const satisfies readonly TrackedStatus[];

export const CURATION_STATUSES = [
  'pending',
  'approved',
  'auto_approved',
  'skipped',
  'conflict',
  'incomplete',
] as const satisfies readonly CurationStatus[];

export const SCAN_ISSUE_KINDS = ['incomplete', 'conflict'] as const satisfies readonly ScanIssueKind[];

/** Column list for `SELECT`s against `tracked_media`. Keep in sync with `mapUnitRow`. */
export const UNIT_COLUMNS = [
  'id',
  'unit_fingerprint',
  'media_kind',
  'size_bytes_total',
  'current_rel_path',
  'original_rel_path',
  'current_filename',
  'original_filename',
  'current_sidecar_rel_path',
  'original_sidecar_rel_path',
  'current_sidecar_filename',
  'original_sidecar_filename',
  'current_artist',
  'current_title',
  'original_artist',
  'original_title',
  'last_mtime',
  'first_seen_at',
  'last_seen_at',
  'status',
  'created_at',
  'updated_at',
].join(', ');

/** Column list for `SELECT`s against `tracked_media_files`. */
export const FILE_COLUMNS = [
  'id',
  'tracked_media_id',
  'role',
  'file_hash',
  'size_bytes',
  'current_rel_path',
  'original_rel_path',
  'current_filename',
  'original_filename',
  'last_mtime',
  'last_seen_at',
].join(', ');

/** Column list for `SELECT`s against `rename_events`. */
export const RENAME_EVENT_COLUMNS = [
  'id',
  'tracked_media_id',
  'role',
  'old_rel_path',
  'new_rel_path',
  'performed_by',
  'detected_at',
].join(', ');

/** Column list for `SELECT`s against `scan_runs`. */
export const SCAN_RUN_COLUMNS = [
  'id',
  'started_at',
  'finished_at',
  'units_seen',
  'files_seen',
  'new_units',
  'renames_detected',
  'conflicts',
  'incompletes',
  'error',
].join(', ');

/** Column list for `SELECT`s against `scan_issues`. */
export const SCAN_ISSUE_COLUMNS = [
  'id',
  'kind',
  'rel_paths',
  'detail',
  'detected_at',
  'resolved_at',
].join(', ');

/** Column list for `SELECT`s against `known_artists`. */
export const KNOWN_ARTIST_COLUMNS = [
  'id',
  'artist_key',
  'display_artist',
  'first_approved_at',
  'approve_count',
].join(', ');

/** Queue columns prefixed with `queue_` so they never collide with `tracked_media` columns. */
export const CURATION_COLUMNS = [
  'q.id AS queue_id',
  'q.status AS queue_status',
  'q.proposed_artist AS queue_proposed_artist',
  'q.proposed_title AS queue_proposed_title',
  'q.approved_artist AS queue_approved_artist',
  'q.approved_title AS queue_approved_title',
  'q.approved_filename AS queue_approved_filename',
  'q.approved_sidecar_filename AS queue_approved_sidecar_filename',
  'q.auto_approval_reason AS queue_auto_approval_reason',
  'q.reviewed_by AS queue_reviewed_by',
  'q.reviewed_at AS queue_reviewed_at',
  'q.notes AS queue_notes',
].join(', ');

function describeValue(value: ColumnValue | undefined): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'bigint') return `${value}n`;
  if (value instanceof Uint8Array) return '<blob>';
  return JSON.stringify(value);
}

function columnError(column: string, expected: string, value: ColumnValue | undefined): Error {
  return new Error(
    `tracker database: expected ${expected} in column "${column}", got ${describeValue(value)}`,
  );
}

/** Reads a NOT NULL text column. */
export function requiredString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw columnError(column, 'text', value);
  return value;
}

/** Reads a nullable text column. */
export function nullableString(row: SqlRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw columnError(column, 'text or null', value);
  return value;
}

/** Reads a NOT NULL integer column. */
export function requiredNumber(row: SqlRow, column: string): number {
  const value = row[column];
  if (value === null || value === undefined) throw columnError(column, 'an integer', value);
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw columnError(column, 'an integer', value);
}

/** Reads a nullable integer column. */
export function nullableNumber(row: SqlRow, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw columnError(column, 'an integer or null', value);
}

/** Reads a NOT NULL text column constrained to a known set of values. */
export function requiredEnum<T extends string>(row: SqlRow, column: string, allowed: readonly T[]): T {
  const value = requiredString(row, column);
  if (!(allowed as readonly string[]).includes(value)) {
    throw columnError(column, `one of ${allowed.join(', ')}`, value);
  }
  return value as T;
}

/** Converts `lastInsertRowid` (number or bigint) to a safe JS number. */
export function toRowId(value: number | bigint): number {
  const id = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new Error(`tracker database: invalid row id ${String(value)}`);
  }
  return id;
}

/**
 * Normalizes a scan issue identity: unique paths in a deterministic order, so
 * `['b.mp3', 'b.cdg']` and `['b.cdg', 'b.mp3']` describe the same issue.
 */
export function normalizeRelPaths(relPaths: readonly string[]): string[] {
  return [...new Set(relPaths)].sort();
}

/** Serializes issue paths for the `scan_issues.rel_paths` JSON column. */
export function serializeRelPaths(relPaths: readonly string[]): string {
  return JSON.stringify(normalizeRelPaths(relPaths));
}

/** Parses the `scan_issues.rel_paths` JSON column. */
export function parseRelPaths(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`tracker database: invalid scan_issues.rel_paths JSON: ${raw}`);
  }

  if (!Array.isArray(parsed) || !parsed.every((value): value is string => typeof value === 'string')) {
    throw new Error(`tracker database: invalid scan_issues.rel_paths JSON: ${raw}`);
  }
  return normalizeRelPaths(parsed);
}

export function mapUnitRow(row: SqlRow): TrackedUnitRecord {
  return {
    id: requiredNumber(row, 'id'),
    unitFingerprint: requiredString(row, 'unit_fingerprint'),
    mediaKind: requiredEnum(row, 'media_kind', MEDIA_KINDS),
    sizeBytesTotal: requiredNumber(row, 'size_bytes_total'),
    currentRelPath: requiredString(row, 'current_rel_path'),
    originalRelPath: requiredString(row, 'original_rel_path'),
    currentFilename: requiredString(row, 'current_filename'),
    originalFilename: requiredString(row, 'original_filename'),
    currentSidecarRelPath: nullableString(row, 'current_sidecar_rel_path'),
    originalSidecarRelPath: nullableString(row, 'original_sidecar_rel_path'),
    currentSidecarFilename: nullableString(row, 'current_sidecar_filename'),
    originalSidecarFilename: nullableString(row, 'original_sidecar_filename'),
    currentArtist: nullableString(row, 'current_artist'),
    currentTitle: nullableString(row, 'current_title'),
    originalArtist: nullableString(row, 'original_artist'),
    originalTitle: nullableString(row, 'original_title'),
    lastMtime: nullableNumber(row, 'last_mtime'),
    firstSeenAt: requiredString(row, 'first_seen_at'),
    lastSeenAt: requiredString(row, 'last_seen_at'),
    status: requiredEnum(row, 'status', TRACKED_STATUSES),
    createdAt: requiredString(row, 'created_at'),
    updatedAt: requiredString(row, 'updated_at'),
  };
}

export function mapFileRow(row: SqlRow): TrackedFileRecord {
  return {
    id: requiredNumber(row, 'id'),
    trackedMediaId: requiredNumber(row, 'tracked_media_id'),
    role: requiredEnum(row, 'role', FILE_ROLES),
    fileHash: requiredString(row, 'file_hash'),
    sizeBytes: requiredNumber(row, 'size_bytes'),
    currentRelPath: requiredString(row, 'current_rel_path'),
    originalRelPath: requiredString(row, 'original_rel_path'),
    currentFilename: requiredString(row, 'current_filename'),
    originalFilename: requiredString(row, 'original_filename'),
    lastMtime: nullableNumber(row, 'last_mtime'),
    lastSeenAt: requiredString(row, 'last_seen_at'),
  };
}

export function mapRenameEventRow(row: SqlRow): RenameEventRecord {
  return {
    id: requiredNumber(row, 'id'),
    trackedMediaId: requiredNumber(row, 'tracked_media_id'),
    role: requiredEnum(row, 'role', FILE_ROLES),
    oldRelPath: requiredString(row, 'old_rel_path'),
    newRelPath: requiredString(row, 'new_rel_path'),
    performedBy: requiredString(row, 'performed_by'),
    detectedAt: requiredString(row, 'detected_at'),
  };
}

/** Maps a scan run; only used for finished runs, where `finished_at` is NOT NULL. */
export function mapScanRunRow(row: SqlRow): ScanRunRecord {
  return {
    id: requiredNumber(row, 'id'),
    startedAt: requiredString(row, 'started_at'),
    finishedAt: requiredString(row, 'finished_at'),
    unitsSeen: requiredNumber(row, 'units_seen'),
    filesSeen: requiredNumber(row, 'files_seen'),
    newUnits: requiredNumber(row, 'new_units'),
    renamesDetected: requiredNumber(row, 'renames_detected'),
    conflicts: requiredNumber(row, 'conflicts'),
    incompletes: requiredNumber(row, 'incompletes'),
    error: nullableString(row, 'error'),
  };
}

export function mapScanIssueRow(row: SqlRow): ScanIssueRecord {
  return {
    id: requiredNumber(row, 'id'),
    kind: requiredEnum(row, 'kind', SCAN_ISSUE_KINDS),
    relPaths: parseRelPaths(requiredString(row, 'rel_paths')),
    detail: requiredString(row, 'detail'),
    detectedAt: requiredString(row, 'detected_at'),
    resolvedAt: nullableString(row, 'resolved_at'),
  };
}

/** Maps one row of the provider-facing alias query (`tracked_media` columns). */
export function mapAliasRow(row: SqlRow): TrackedAliasRecord {
  return {
    trackedMediaId: requiredNumber(row, 'tracked_media_id'),
    mediaKind: requiredEnum(row, 'media_kind', MEDIA_KINDS),
    status: requiredEnum(row, 'status', TRACKED_STATUSES),
    originalFilename: requiredString(row, 'original_filename'),
    currentFilename: requiredString(row, 'current_filename'),
    originalSidecarFilename: nullableString(row, 'original_sidecar_filename'),
    currentSidecarFilename: nullableString(row, 'current_sidecar_filename'),
    originalArtist: nullableString(row, 'original_artist'),
    originalTitle: nullableString(row, 'original_title'),
    currentArtist: nullableString(row, 'current_artist'),
    currentTitle: nullableString(row, 'current_title'),
  };
}

/** Maps a joined `curation_queue` + `tracked_media` row (see `CURATION_COLUMNS`). */
export function mapCurationRow(row: SqlRow): CurationItem {
  return {
    queueId: requiredNumber(row, 'queue_id'),
    status: requiredEnum(row, 'queue_status', CURATION_STATUSES),
    proposedArtist: nullableString(row, 'queue_proposed_artist'),
    proposedTitle: nullableString(row, 'queue_proposed_title'),
    approvedArtist: nullableString(row, 'queue_approved_artist'),
    approvedTitle: nullableString(row, 'queue_approved_title'),
    approvedFilename: nullableString(row, 'queue_approved_filename'),
    approvedSidecarFilename: nullableString(row, 'queue_approved_sidecar_filename'),
    autoApprovalReason: nullableString(row, 'queue_auto_approval_reason'),
    reviewedBy: nullableString(row, 'queue_reviewed_by'),
    reviewedAt: nullableString(row, 'queue_reviewed_at'),
    notes: nullableString(row, 'queue_notes'),
    unit: mapUnitRow(row),
  };
}

export function mapKnownArtistRow(row: SqlRow): KnownArtistRecord {
  return {
    id: requiredNumber(row, 'id'),
    artistKey: requiredString(row, 'artist_key'),
    displayArtist: requiredString(row, 'display_artist'),
    firstApprovedAt: requiredString(row, 'first_approved_at'),
    approveCount: requiredNumber(row, 'approve_count'),
  };
}
