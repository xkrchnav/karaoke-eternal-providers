/**
 * Shared contracts for the media tracker service.
 *
 * The tracker is a **filesystem observer and renamer**. It never opens, reads or
 * writes Karaoke Eternal's SQLite database; Karaoke Eternal discovers curated
 * files through its own normal library scan. Keeping the tracker Eternal-free is
 * a deliberate design decision (see `DESIGN.md`): the service only depends on
 * the media folder and its own SQLite state.
 *
 * Module map:
 *
 * - `scanner/**` produces `ScanOutcome` (logical media units + issues) from the
 *   filesystem without touching any database.
 * - `db/**` persists the tracker state described by `TrackedUnitRecord` /
 *   `TrackedFileRecord` behind the `TrackerRepository` interface.
 * - `curation/**` owns the admin workflow: queue entries, filename planning,
 *   filesystem renames and the audit trail.
 * - `service.ts` combines the scanner and the repository for the scan loop and
 *   the provider-facing feed; `curationService.ts` does the same for curation.
 * - `api/**` depends only on the two service facades.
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
 * - `conflict`: the scan found ambiguity (duplicate content, unsafe target,
 *   files changed after tracking), or a rename/approval failed and needs a human.
 * - `incomplete`: a pair missing one of its two files.
 */
export type TrackedStatus = 'active' | 'missing' | 'conflict' | 'incomplete';

/** Classification of a media unit the scanner could not turn into a complete unit. */
export type ScanIssueKind = 'incomplete' | 'conflict';

/**
 * Admin review state of one tracked unit.
 *
 * - `pending`: waiting for a human decision.
 * - `approved`: curated by an admin; files were renamed.
 * - `auto_approved`: curated automatically because the artist is known.
 * - `skipped`: consciously left alone by an admin.
 * - `conflict` / `incomplete`: cannot be curated until the scan issue is fixed.
 */
export type CurationStatus =
  | 'pending'
  | 'approved'
  | 'auto_approved'
  | 'skipped'
  | 'conflict'
  | 'incomplete';

/** Who performed a rename: the scanner (external move), `auto`, or an admin username. */
export type RenamePerformedBy = string;

/**
 * Artist/title parsed from a filename using the same normalization Karaoke
 * Eternal's default MetaParser applies. The tracker uses it for the proposed
 * values and the provider feed; it never writes it into Eternal's database.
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
  /** Absolute path, diagnostics only (never persisted as a key). */
  absPath: string;
  /** Basename, e.g. `Artist - Song.mp3`. */
  filename: string;
  /** Lowercase extension including the leading dot, e.g. `.mp3`. */
  extension: string;
  sizeBytes: number;
  /** File mtime floored to whole seconds. */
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
  /** The file the tracker curates as the unit's primary file: audio for pairs. */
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

/** A media unit that could not be classified as complete. */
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
  /** Tracker SQLite database path; created on first start. */
  trackerDbPath: string;
  scanIntervalMs: number;
  apiPort: number;
  apiHost: string;
  /** Admin login name. */
  adminUsername: string;
  /**
   * When true, `/admin` is open without a login and acts as the `anonymous`
   * admin. Explicitly unsafe: anyone who can reach the tracker can rename
   * files. Meant for trusted networks only.
   */
  unsafeAnonymous: boolean;
  /** argon2id PHC string, or `null` when the admin UI is disabled. */
  adminPasswordHash: string | null;
  /** HMAC secret for session JWTs. Required when `adminPasswordHash` is set. */
  sessionSecret: string | null;
  /** Idle lifetime of a session token; activity slides it forward. */
  sessionTtlMs: number;
  /** Hard maximum lifetime of a session, however active it is. */
  sessionAbsoluteTtlMs: number;
  sessionCookieName: string;
  /** Always set the `Secure` cookie flag (enable behind a TLS terminator). */
  secureCookies: boolean;
  /**
   * Bearer token the providers must send to read `/api/tracked/*`, or `null`
   * to leave those library reads open to anyone who can reach the tracker.
   */
  feedToken: string | null;
  autoApproveKnownArtists: boolean;
  /** Normalized artist keys that never auto-approve. */
  autoApproveBlocklist: string[];
  /** Characters replaced by a space when building a curated filename. */
  filenameForbiddenChars: string;
  /** Maximum length of the `{artist} - {title}` base name, in Unicode code points. */
  filenameMaxLength: number;
  /**
   * Minimum length of the typed artist before the approval autocomplete also
   * matches known artists anywhere in their name. Shorter input only matches
   * names that start with it.
   */
  artistSuggestMinChars: number;
  logLevel: LogLevel;
}

// ---------------------------------------------------------------------------
// Tracker persistence
// ---------------------------------------------------------------------------

/** A row of the tracker `tracked_media` table. `original_*` values never change. */
export interface TrackedUnitRecord {
  id: number;
  unitFingerprint: string;
  mediaKind: MediaKind;
  sizeBytesTotal: number;
  currentRelPath: string;
  originalRelPath: string;
  currentFilename: string;
  originalFilename: string;
  currentSidecarRelPath: string | null;
  originalSidecarRelPath: string | null;
  currentSidecarFilename: string | null;
  originalSidecarFilename: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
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
  currentFilename: string;
  originalFilename: string;
  lastMtime: number | null;
  lastSeenAt: string;
}

/**
 * Fields used to insert a new `tracked_media` row (timestamps are added by the
 * repository). `original_*` is inserted equal to `current_*`; only renames move
 * the `current_*` values, which keeps the "where it was first seen" audit
 * information immutable by construction.
 */
export interface TrackedUnitInput {
  unitFingerprint: string;
  mediaKind: MediaKind;
  sizeBytesTotal: number;
  currentRelPath: string;
  currentFilename: string;
  currentSidecarRelPath: string | null;
  currentSidecarFilename: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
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
  currentFilename: string;
  lastMtime: number | null;
}

/** Mutable fields of a `tracked_media` row. Original fields are intentionally absent. */
export interface TrackedUnitUpdate {
  unitFingerprint?: string;
  mediaKind?: MediaKind;
  sizeBytesTotal?: number;
  currentRelPath?: string;
  currentSidecarRelPath?: string | null;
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
  performedBy: RenamePerformedBy;
  detectedAt: string;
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

/** One normalized alias row used by the provider-facing endpoints. */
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

// ---------------------------------------------------------------------------
// Curation
// ---------------------------------------------------------------------------

/** One row of the admin review queue joined with its tracked unit. */
export interface CurationItem {
  queueId: number;
  status: CurationStatus;
  proposedArtist: string | null;
  proposedTitle: string | null;
  approvedArtist: string | null;
  approvedTitle: string | null;
  approvedFilename: string | null;
  approvedSidecarFilename: string | null;
  autoApprovalReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  notes: string | null;
  unit: TrackedUnitRecord;
}

export interface CurationPage {
  items: CurationItem[];
  page: number;
  pageSize: number;
  total: number;
}

/** Input used by `approve()`; both values are required and non-empty. */
export interface CurationDecision {
  artist: string;
  title: string;
}

/** One physical file moved by an approval, in execution order. */
export interface AppliedRename {
  role: FileRole;
  oldRelPath: string;
  newRelPath: string;
}

/** Result of a successful approval. */
export interface ApproveResult {
  item: CurationItem;
  renamed: AppliedRename[];
}

/** One file of a rename preview: what it is called now and what approval would call it. */
export interface RenamePreviewFile {
  role: FileRole;
  currentFilename: string;
  newFilename: string;
  /** True when the curated name equals the current name (nothing to rename). */
  unchanged: boolean;
}

/**
 * The exact names an approval with this artist/title would write. A preview
 * reserves nothing: the approval re-checks collisions and the files on disk.
 */
export interface RenamePreview {
  /** Artist spelling the approval would use (an existing known-artist spelling wins). */
  artist: string;
  title: string;
  baseName: string;
  files: RenamePreviewFile[];
}

/** Queue entry created for a newly scanned unit. */
export interface CurationQueueInput {
  trackedMediaId: number;
  status: CurationStatus;
  proposedArtist: string | null;
  proposedTitle: string | null;
  autoApprovalReason: string | null;
  notes: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

/** Mutable fields of a `curation_queue` row. */
export interface CurationUpdate {
  status?: CurationStatus;
  proposedArtist?: string | null;
  proposedTitle?: string | null;
  approvedArtist?: string | null;
  approvedTitle?: string | null;
  approvedFilename?: string | null;
  approvedSidecarFilename?: string | null;
  autoApprovalReason?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  notes?: string | null;
}

export interface KnownArtistRecord {
  id: number;
  /** Normalized lookup key (`normalizeLookupKey`), unique. */
  artistKey: string;
  /** Original casing from the first approval. */
  displayArtist: string;
  firstApprovedAt: string;
  approveCount: number;
}

/**
 * One artist suggestion for the approval UI. Suggestions are the artists the
 * tracker has already curated (`known_artists`), so picking one always reuses
 * the canonical spelling.
 */
export interface ArtistSuggestion {
  /** Display name to insert into the input (known-artist casing wins). */
  name: string;
  /** Normalized key, used by the SPA for matching and duplicate detection. */
  key: string;
}

/** Response of `GET /admin/api/artists`. */
export interface ArtistSuggestionsResponse {
  artists: ArtistSuggestion[];
  /** `ARTIST_SUGGEST_MIN_CHARS`: shortest shared substring that suggests an artist. */
  minChars: number;
}

export interface CurationListQuery {
  page?: number;
  pageSize?: number;
  search?: string;
}

/** Units and scanner issues that need a human. */
export interface IssuesResponse {
  units: TrackedUnitRecord[];
  issues: ScanIssueRecord[];
}

// ---------------------------------------------------------------------------
// Tracker repository
// ---------------------------------------------------------------------------

/**
 * Persistence interface for the tracker database. The SQLite implementation is
 * the only module that runs SQL against `TRACKER_DB_PATH`.
 */
export interface TrackerRepository {
  findUnitByFingerprint(unitFingerprint: string): TrackedUnitRecord | null;
  findUnitByFileHash(fileHash: string): TrackedUnitRecord | null;
  getUnit(id: number): TrackedUnitRecord | null;
  listUnits(): TrackedUnitRecord[];
  listUnitsByStatus(status: TrackedStatus): TrackedUnitRecord[];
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

  insertRenameEvent(event: RenameEventInput): number;
  listRenameEvents(limit: number): RenameEventRecord[];
  listRenameEventsForUnit(trackedMediaId: number): RenameEventRecord[];
  /** De-duplicated alias rows for the provider-facing original-names endpoint. */
  listTrackedAliases(): TrackedAliasRecord[];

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

  // Curation queue ----------------------------------------------------------
  insertCuration(input: CurationQueueInput): number;
  getCurationItem(queueId: number): CurationItem | null;
  getCurationItemForUnit(trackedMediaId: number): CurationItem | null;
  listCuration(statuses: readonly CurationStatus[], query: CurationListQuery): CurationPage;
  updateCuration(queueId: number, update: CurationUpdate): void;
  countCuration(statuses: readonly CurationStatus[]): number;

  // Known artists -----------------------------------------------------------
  listKnownArtists(): KnownArtistRecord[];
  findKnownArtistByKey(artistKey: string): KnownArtistRecord | null;
  /** Inserts the artist or increments `approve_count`; display casing is kept from the first approval. */
  recordArtistApproval(artistKey: string, displayArtist: string, approvedAt: string): void;
  deleteKnownArtist(id: number): boolean;
  /** Alphabetical, de-duplicated artist names for the approval autocomplete. */
  listArtistSuggestions(): ArtistSuggestion[];

  // Advisory locks ----------------------------------------------------------
  /** Returns `false` when a live (unexpired) lock is held by someone else. */
  acquireLock(trackedMediaId: number, holder: string, acquiredAt: string, expiresAt: string): boolean;
  releaseLock(trackedMediaId: number, holder: string): void;
  /** True while an approval holds the unit's advisory lock (the scanner must not touch it). */
  isUnitLocked(trackedMediaId: number, now: string): boolean;

  /** Runs `work` in one immediate transaction (nested calls join the outer transaction). */
  transaction<T>(work: () => T): T;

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
  curationStatus: CurationStatus | null;
  originalFilename: string | null;
  currentFilename: string | null;
  originalSidecarFilename: string | null;
  currentSidecarFilename: string | null;
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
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
  originalArtist: string | null;
  originalTitle: string | null;
  currentArtist: string | null;
  currentTitle: string | null;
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
  mediaRoot: string;
  trackerDbPath: string;
  adminConfigured: boolean;
  autoApproveKnownArtists: boolean;
  lastScan: ScanRunRecord | null;
  trackedUnits: number;
  pendingCuration: number;
  knownArtists: number;
}

/** Result of `POST /admin/api/rescan`. */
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
 * What the HTTP API consumes from the scan/feed side. Implemented by
 * `service.ts`; tests can substitute a fake.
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

/** Admin session payload. */
export interface AdminSession {
  username: string;
  /** Server-side session id; `null` for the synthetic anonymous session. */
  sessionId: string | null;
  /** Unix seconds. */
  issuedAt: number;
  /** Unix seconds; the current token's (idle) expiry. */
  expiresAt: number;
  /** Unix seconds; the session never lasts beyond this, whatever the activity. */
  absoluteExpiresAt: number;
}

/** What the admin SPA needs to know about the current session. */
export interface AdminMe {
  username: string;
  expiresAt: string;
  /** True when the session is the synthetic `anonymous` admin (`UNSAFE_ANONYMOUS`). */
  anonymous: boolean;
}
