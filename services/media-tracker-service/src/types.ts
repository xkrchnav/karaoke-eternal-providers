/**
 * Shared contracts for the media tracker service.
 *
 * Everything in this file is a pure type/interface declaration so that every
 * module and test can depend on one stable vocabulary:
 *
 * - `scanner/**` produces `ScanOutcome` (logical media units + issues) without
 *   touching any database.
 * - `db/**` persists the tracker state described by `TrackedUnitRecord` /
 *   `TrackedFileRecord` behind the `TrackerRepository` interface.
 * - `eternal/**` inspects and plans/executes changes against the Karaoke Eternal
 *   SQLite database behind the `EternalReconciler` interface.
 * - `service.ts` is the only place that combines the three, so the orchestration
 *   rules live in exactly one module.
 * - `api/**` depends only on `MediaTrackerService`.
 */

import type { LogLevel } from './logger.js';

/** Whether a tracked entity is one physical file or an audio + sidecar pair. */
export type MediaKind = 'single' | 'pair';

/** Role of one physical file inside a logical media unit. */
export type FileRole = 'single' | 'audio' | 'sidecar';

/**
 * Lifecycle of a tracked unit.
 *
 * - `active`: files are present on disk and the unit is complete.
 * - `missing`: the unit was seen before but is no longer present on disk; rows
 *   are never deleted.
 * - `conflict`: the scan found ambiguity (duplicate content, multiple audios
 *   sharing a sidecar, unsafe Eternal state); never auto-written.
 * - `unlinked`: tracked but no matching Karaoke Eternal `media` row was found.
 * - `incomplete`: a pair missing one of its two files; never auto-written.
 */
export type TrackedStatus = 'active' | 'missing' | 'conflict' | 'unlinked' | 'incomplete';

/** Classification of a media unit the scanner could not turn into a complete unit. */
export type ScanIssueKind = 'incomplete' | 'conflict';

/**
 * Artist/title parsed from a filename using the same normalization Karaoke
 * Eternal's default MetaParser applies, so `artistNorm` / `titleNorm` can be
 * compared with the `artists.nameNorm` / `songs.titleNorm` columns directly.
 */
export interface ParsedSongMeta {
  artist: string;
  artistNorm: string;
  title: string;
  titleNorm: string;
}

// ---------------------------------------------------------------------------
// Fingerprints and scan results
// ---------------------------------------------------------------------------

/**
 * Stable content fingerprint of one physical file.
 *
 * `fileHash = sha256("<sizeBytes>:<firstChunkHash>:<lastChunkHash>")`.
 * For files of at most `2 * FINGERPRINT_CHUNK_BYTES` the whole file is hashed
 * once and the same hash is used for both chunks. mtime is deliberately never
 * part of the fingerprint.
 */
export interface FileFingerprint {
  sizeBytes: number;
  firstChunkHash: string;
  lastChunkHash: string;
  fileHash: string;
}

/** One physical file discovered by the scanner. Paths are relative to `MEDIA_ROOT`. */
export interface ScannedFile {
  /** Normalized relative POSIX path, e.g. `Artist - Song.mp3` or `sub/dir/a.mp4`. */
  relPath: string;
  /** Absolute path, diagnostics only (SPECIAL: never persisted as a key). */
  absPath: string;
  /** Basename, e.g. `Artist - Song.mp3`. */
  filename: string;
  /** Lowercase extension including the leading dot, e.g. `.mp3`. */
  extension: string;
  sizeBytes: number;
  /** File mtime floored to whole seconds, matching Karaoke Eternal's `dateUpdated`. */
  mtimeSec: number;
  fingerprint: FileFingerprint;
}

/** One complete logical media unit found by the scanner. */
export interface ScannedUnit {
  mediaKind: MediaKind;
  /** Content fingerprint of the whole logical unit (see scanner/fingerprint.ts). */
  unitFingerprint: string;
  /** Ordered: single mode has one `single` file; pair mode has `audio` then `sidecar`. */
  files: Array<{ role: FileRole; file: ScannedFile }>;
  /** The file Karaoke Eternal stores as `media.relPath`: audio for pairs, the file for singles. */
  primaryFile: ScannedFile;
  /** Sidecar file for pair mode, `null` for single mode. */
  sidecarFile: ScannedFile | null;
  /** Parsed metadata, or `null` when the filename has no artist/title delimiter. */
  parsed: ParsedSongMeta | null;
  /** `sizeBytes` of the primary file plus the sidecar file, when present. */
  sizeBytesTotal: number;
}

/** One file that belongs to an incomplete or ambiguous unit. */
export interface ScannedIssueFile {
  role: FileRole;
  file: ScannedFile;
}

/**
 * A media unit that could not be classified as complete. Issues are reported,
 * never written to Karaoke Eternal.
 */
export interface ScannedIssue {
  kind: ScanIssueKind;
  /** Directory of the affected files, relative to `MEDIA_ROOT` (POSIX, `''` for the root). */
  dirRelPath: string;
  /** Lowercased base name shared by the files in the bucket. */
  baseName: string;
  files: ScannedIssueFile[];
  /** Human-readable explanation, e.g. `2 audio files share one sidecar`. */
  detail: string;
}

/** Everything one scanner pass produced. */
export interface ScanOutcome {
  units: ScannedUnit[];
  issues: ScannedIssue[];
  /** Number of supported files considered (complete units + issue files). */
  filesSeen: number;
  /** Number of files skipped because their extension is not configured. */
  unsupportedFiles: number;
}

/** Scanner input subset of the service configuration. */
export interface ScannerConfig {
  mediaRoot: string;
  fingerprintChunkBytes: number;
  /** Lowercase, leading dot, e.g. `['.mp4', '.mkv']`. */
  singleFileExts: string[];
  /** Lowercase, leading dot, e.g. `['.mp3', '.ogg']`. */
  pairedAudioExts: string[];
  /** Lowercase, leading dot, e.g. `['.cdg']`. */
  pairedSidecarExts: string[];
}

/** Stateless-equivalent scanner implementation contract. */
export interface MediaScanner {
  scan(): Promise<ScanOutcome>;
}

/** Whole service configuration, read from the environment by `loadConfig`. */
export interface Config extends ScannerConfig {
  /** Directory containing the Karaoke Eternal SQLite database (and its -wal/-shm files). */
  eternalDbDir: string;
  /** Karaoke Eternal database file name inside `eternalDbDir`, e.g. `database.sqlite3`. */
  eternalDbFile: string;
  /** Tracker SQLite database path; created on first start. */
  trackerDbPath: string;
  scanIntervalMs: number;
  apiPort: number;
  apiHost: string;
  /** When true, no Karaoke Eternal writes happen at all. Default: true. */
  dryRun: boolean;
  /** Second safety switch for Karaoke Eternal writes. Default: false. */
  eternalWriteEnabled: boolean;
  logLevel: LogLevel;
}

// ---------------------------------------------------------------------------
// Karaoke Eternal reconciliation
// ---------------------------------------------------------------------------

/** A Karaoke Eternal media row joined with the song/artist it belongs to. */
export interface EternalMediaRecord {
  mediaId: number;
  songId: number;
  pathId: number;
  relPath: string;
  duration: number;
  /** File mtime floored to seconds; Karaoke Eternal uses it to skip rescans. */
  dateUpdated: number;
  songTitle: string;
  songTitleNorm: string;
  artistId: number;
  artistName: string;
  artistNameNorm: string;
}

/** One SQL statement of a planned (dry-run) or executed Eternal change. */
export interface EternalSqlStatement {
  description: string;
  sql: string;
  params: Array<string | number | null>;
}

/** Values re-verified inside the write transaction before any UPDATE runs. */
export interface EternalPlanVerification {
  mediaId: number;
  oldRelPath: string;
  songId: number;
  artistId: number;
  /** Current `songs.titleNorm`; `null` for path-only plans. */
  oldTitleNorm: string | null;
  /** Current `artists.nameNorm`; `null` for path-only plans. */
  oldArtistNorm: string | null;
}

/**
 * A fully planned Eternal DB change. The plan is produced by `eternal/**`,
 * logged verbatim in dry-run mode and executed transactionally otherwise.
 */
export interface EternalChangePlan {
  kind: 'path' | 'metadata';
  mediaId: number;
  songId: number;
  artistId: number;
  oldRelPath: string;
  newRelPath: string;
  mtimeSec: number;
  statements: EternalSqlStatement[];
  warnings: string[];
  /** Absolute paths that must exist after a successful apply (pair mode safety check). */
  requiredDiskPaths: string[];
  verification: EternalPlanVerification;
}

/** Input for a rename that only changes a path/filename. */
export interface EternalRenameInput {
  newRelPath: string;
  mtimeSec: number;
  requiredDiskPaths: string[];
}

/** Input for a rename that also changes parsed artist/title. */
export interface EternalMetadataRenameInput extends EternalRenameInput {
  parsed: ParsedSongMeta;
}

/** A metadata rewrite that the service must not apply automatically. */
export interface EternalPlanConflict {
  conflict: true;
  reason: string;
  /** Exact SQL a human would run after reviewing the conflict, when one can be derived. */
  suggestedSql: string | null;
  warnings: string[];
}

export type EternalPlanResult = { conflict: false; plan: EternalChangePlan } | EternalPlanConflict;

export interface EternalApplyResult {
  applied: boolean;
  statementsApplied: number;
  error: string | null;
  /** True when the pre-write verification failed (state changed since planning). */
  conflict: boolean;
}

export interface EternalReconciler {
  /** False when the Eternal DB is missing/unreadable: the service keeps working without it. */
  readonly available: boolean;
  /** Rows matching `media.relPath`; more than one means the path is ambiguous. */
  findMediaByRelPath(relPath: string): EternalMediaRecord[];
  planPathRename(media: EternalMediaRecord, input: EternalRenameInput): EternalChangePlan;
  planMetadataRename(media: EternalMediaRecord, input: EternalMetadataRenameInput): EternalPlanResult;
  /** Executes the plan in one transaction with SQLITE_BUSY retries and verification. */
  applyPlan(plan: EternalChangePlan): Promise<EternalApplyResult>;
  close(): void;
}

// ---------------------------------------------------------------------------
// Tracker persistence
// ---------------------------------------------------------------------------

/** Link between a tracked unit and its Karaoke Eternal rows. */
export interface EternalLink {
  pathId: number;
  mediaId: number;
  songId: number;
}

/** A row of the tracker `tracked_media` table. `original_*` values never change. */
export interface TrackedUnitRecord {
  id: number;
  unitFingerprint: string;
  mediaKind: MediaKind;
  sizeBytesTotal: number;
  currentRelPath: string;
  originalRelPath: string;
  currentAbsPath: string;
  currentSidecarRelPath: string | null;
  originalSidecarRelPath: string | null;
  currentSidecarAbsPath: string | null;
  originalFilename: string;
  currentFilename: string;
  originalSidecarFilename: string | null;
  currentSidecarFilename: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
  eternalPathId: number | null;
  eternalMediaId: number | null;
  eternalSongId: number | null;
  lastMtime: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  status: TrackedStatus;
  createdAt: string;
  updatedAt: string;
}

/** A row of the tracker `tracked_media_files` table. */
export interface TrackedFileRecord {
  id: number;
  trackedMediaId: number;
  role: FileRole;
  fileHash: string;
  sizeBytes: number;
  currentRelPath: string;
  originalRelPath: string;
  currentAbsPath: string;
  currentFilename: string;
  originalFilename: string;
  lastMtime: number | null;
  lastSeenAt: string;
}

/**
 * Fields used to insert a new `tracked_media` row (timestamps are added by the repository).
 *
 * There are intentionally no `originalRelPath` / `originalSidecar*` fields: a row
 * is always inserted with `original_* == current_*`. Only renames move the
 * `current_*` values (see `TrackedUnitUpdate`), which keeps the "where it was
 * first seen" audit information immutable by construction.
 */
export interface TrackedUnitInput {
  unitFingerprint: string;
  mediaKind: MediaKind;
  sizeBytesTotal: number;
  currentRelPath: string;
  currentAbsPath: string;
  currentSidecarRelPath: string | null;
  currentSidecarAbsPath: string | null;
  originalFilename: string;
  currentFilename: string;
  originalSidecarFilename: string | null;
  currentSidecarFilename: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
  eternalPathId: number | null;
  eternalMediaId: number | null;
  eternalSongId: number | null;
  lastMtime: number | null;
  status: TrackedStatus;
}

/**
 * Fields used to insert/update one `tracked_media_files` row.
 *
 * Match key for updates is `fileHash` (content identity), so a rename only
 * changes the `current*` fields; `original*` starts equal to `current*` and is
 * never rewritten by the repository.
 */
export interface TrackedFileInput {
  role: FileRole;
  fileHash: string;
  sizeBytes: number;
  currentRelPath: string;
  currentAbsPath: string;
  currentFilename: string;
  lastMtime: number | null;
}

/** Mutable fields of a `tracked_media` row. Original fields are intentionally absent. */
export interface TrackedUnitUpdate {
  unitFingerprint?: string;
  mediaKind?: MediaKind;
  sizeBytesTotal?: number;
  currentRelPath?: string;
  currentAbsPath?: string;
  currentSidecarRelPath?: string | null;
  currentSidecarAbsPath?: string | null;
  currentFilename?: string;
  currentSidecarFilename?: string | null;
  currentArtist?: string | null;
  currentTitle?: string | null;
  lastMtime?: number | null;
  status?: TrackedStatus;
  lastSeenAt?: string;
}

export interface RenameEventInput {
  trackedMediaId: number;
  role: FileRole;
  oldRelPath: string;
  newRelPath: string;
  detectedAt: string;
  appliedToEternal: boolean;
  error: string | null;
}

export interface RenameEventRecord extends RenameEventInput {
  id: number;
}

export interface ScanRunSummary {
  finishedAt: string;
  unitsSeen: number;
  filesSeen: number;
  newUnits: number;
  renamesDetected: number;
  conflicts: number;
  incompletes: number;
  error: string | null;
}

export interface ScanRunRecord extends ScanRunSummary {
  id: number;
  startedAt: string;
}

export interface ScanIssueInput {
  kind: ScanIssueKind;
  /** Relative paths of the files that make the unit ambiguous/incomplete. */
  relPaths: string[];
  detail: string;
  detectedAt: string;
}

export interface ScanIssueRecord extends ScanIssueInput {
  id: number;
  resolvedAt: string | null;
}

/** A normalized alias row used by the provider-facing endpoints. */
export interface TrackedAliasRecord {
  trackedMediaId: number;
  mediaKind: MediaKind;
  status: TrackedStatus;
  originalFilename: string;
  currentFilename: string;
  originalSidecarFilename: string | null;
  currentSidecarFilename: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
}

/**
 * Persistence interface for the tracker database. The SQLite implementation is
 * the only module that runs SQL against `TRACKER_DB_PATH`.
 */
export interface TrackerRepository {
  findUnitByFingerprint(unitFingerprint: string): TrackedUnitRecord | null;
  findUnitByFileHash(fileHash: string): TrackedUnitRecord | null;
  getUnit(id: number): TrackedUnitRecord | null;
  listUnitsByStatus(status: TrackedStatus): TrackedUnitRecord[];
  listAllUnits(): TrackedUnitRecord[];
  /** Number of tracked units, for `/health`. */
  countUnits(): number;
  listFilesForUnit(trackedMediaId: number): TrackedFileRecord[];

  insertUnit(unit: TrackedUnitInput, files: TrackedFileInput[]): number;
  updateUnit(id: number, update: TrackedUnitUpdate): void;
  /** Inserts a file row, or updates the existing row with the same `file_hash`. */
  upsertFile(trackedMediaId: number, file: TrackedFileInput): void;
  /** Refreshes `last_seen_at`/`updated_at` (and optionally `last_mtime`) of a unit. */
  touchUnit(id: number, lastSeenAt: string, lastMtime: number | null): void;
  setUnitStatus(id: number, status: TrackedStatus, updatedAt: string): void;
  setUnitEternalLink(id: number, link: EternalLink | null, updatedAt: string): void;
  /** De-duplicated alias rows for the provider-facing original-names endpoint. */
  listTrackedAliases(): TrackedAliasRecord[];

  insertRenameEvent(event: RenameEventInput): number;
  updateRenameEventApplied(id: number, applied: boolean, error: string | null): void;
  listRenameEvents(limit: number): RenameEventRecord[];
  /**
   * All rename events of one tracked unit, oldest first. Used to replay renames
   * that were detected while Eternal writes were disabled (dry-run) once writes
   * are enabled: those events are `appliedToEternal = false` with `error = null`.
   */
  listRenameEventsForUnit(trackedMediaId: number): RenameEventRecord[];

  startScanRun(startedAt: string): number;
  finishScanRun(id: number, summary: ScanRunSummary): void;
  getLastScanRun(): ScanRunRecord | null;

  /**
   * Inserts a scan issue and resolves issues of the same kind no longer seen.
   * `seen` holds the current scan's issues; every open issue of the same kind
   * whose `(kind, rel_paths)` is absent is marked resolved.
   */
  syncScanIssues(scanRunId: number, seen: ScanIssueInput[], now: string): void;
  listOpenIssues(kind: ScanIssueKind): ScanIssueRecord[];

  close(): void;
}

// ---------------------------------------------------------------------------
// Service / API facade
// ---------------------------------------------------------------------------

export interface LookupQuery {
  fingerprint?: string;
  artist?: string;
  title?: string;
  filename?: string;
}

/** Response of `GET /api/tracked/lookup` and `GET /api/tracked/by-fingerprint`. */
export interface LookupResult {
  tracked: boolean;
  trackedMediaId: number | null;
  mediaKind: MediaKind | null;
  status: TrackedStatus | null;
  originalFilename: string | null;
  currentFilename: string | null;
  originalSidecarFilename: string | null;
  currentSidecarFilename: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
  eternalSongId: number | null;
  eternalMediaId: number | null;
  matchedBy: 'fingerprint' | 'filename' | 'artist-title' | null;
}

/** One unit in the provider-facing original-names feed. */
export interface OriginalNamesUnit {
  trackedMediaId: number;
  mediaKind: MediaKind;
  status: TrackedStatus;
  originalFilename: string;
  currentFilename: string;
  originalSidecarFilename: string | null;
  currentSidecarFilename: string | null;
  /** Normalized `artist\ntitle` keys, original and current variants. */
  artistTitleKeys: string[];
  /** Normalized filename keys (original/current names, with and without extension). */
  filenameKeys: string[];
}

export interface OriginalNamesResponse {
  generatedAt: string;
  units: OriginalNamesUnit[];
}

export interface ServiceStatus {
  ready: boolean;
  scanning: boolean;
  dryRun: boolean;
  eternalWriteEnabled: boolean;
  eternalDbAvailable: boolean;
  mediaRoot: string;
  trackerDbPath: string;
  lastScan: ScanRunRecord | null;
  trackedUnits: number;
}

/** Result of `POST /api/rescan`. */
export interface RescanTriggerResult {
  started: boolean;
  reason: 'already-running' | null;
}

/** Aggregated report shape for conflicts and incomplete units. */
export interface ReportResult {
  units: TrackedUnitRecord[];
  issues: ScanIssueRecord[];
}

/**
 * What the HTTP API consumes. Implemented by `service.ts`; tests for the API can
 * substitute a fake.
 */
export interface MediaTrackerService {
  getStatus(): ServiceStatus;
  triggerRescan(): RescanTriggerResult;
  lookup(query: LookupQuery): LookupResult;
  getOriginalNames(): OriginalNamesResponse;
  listRenames(limit: number): RenameEventRecord[];
  listConflicts(): ReportResult;
  listIncomplete(): ReportResult;
  close(): void;
}
