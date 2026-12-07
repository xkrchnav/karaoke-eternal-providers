/**
 * Wire contract shared with the media tracker admin API.
 *
 * These types mirror `src/types.ts` on the server. Keep them in sync when the
 * admin API changes; every page and component imports its shapes from here.
 */

export type CurationStatus =
  | 'pending'
  | 'approved'
  | 'auto_approved'
  | 'skipped'
  | 'conflict'
  | 'incomplete';

export type TrackedStatus = 'active' | 'missing' | 'conflict' | 'incomplete';

export type MediaKind = 'single' | 'pair';

export interface TrackedUnit {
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
  unit: TrackedUnit;
}

export interface ScanIssue {
  id: number;
  kind: 'incomplete' | 'conflict';
  relPaths: string[];
  detail: string;
  detectedAt: string;
  resolvedAt: string | null;
}

export interface KnownArtist {
  id: number;
  artistKey: string;
  displayArtist: string;
  firstApprovedAt: string;
  approveCount: number;
}

/** One entry of the approval autocomplete. Only known artists are suggested. */
export interface ArtistSuggestion {
  name: string;
  key: string;
}

export interface ArtistSuggestionsResponse {
  artists: ArtistSuggestion[];
  /** Shortest shared substring that suggests an artist; shorter queries match prefixes only. */
  minChars: number;
}

export interface CurationPage {
  items: CurationItem[];
  page: number;
  pageSize: number;
  total: number;
}

export type FileRole = 'single' | 'audio' | 'sidecar';

export interface AppliedRename {
  role: FileRole;
  oldRelPath: string;
  newRelPath: string;
}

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
 * `GET /preview/:queueId`: the exact names an approval with this artist/title
 * would write. Nothing is reserved; the approval re-checks collisions.
 */
export interface RenamePreview {
  /** Artist spelling the approval would use (an existing known-artist spelling wins). */
  artist: string;
  title: string;
  baseName: string;
  /** Primary file first, then the sidecar of a pair. */
  files: RenamePreviewFile[];
}

export interface IssuesResponse {
  units: TrackedUnit[];
  issues: ScanIssue[];
}

export interface KnownArtistsResponse {
  artists: KnownArtist[];
}

export interface AdminUser {
  username: string;
  expiresAt: string;
  /** True when the tracker runs with UNSAFE_ANONYMOUS=true (no login). */
  anonymous: boolean;
}

export interface LoginResponse {
  user: AdminUser;
}

export interface Settings {
  adminUsername: string;
  /** True when the tracker runs with UNSAFE_ANONYMOUS=true (no login). */
  anonymous: boolean;
  autoApproveKnownArtists: boolean;
  autoApproveBlocklist: string[];
  filenameForbiddenChars: string;
  filenameMaxLength: number;
  /** Shortest shared substring that suggests an artist in the autocomplete. */
  artistSuggestMinChars: number;
}

export interface ScanRunRecord {
  id: number;
  startedAt: string;
  finishedAt: string;
  unitsSeen: number;
  filesSeen: number;
  newUnits: number;
  renamesDetected: number;
  conflicts: number;
  incompletes: number;
  error: string | null;
}

/** `GET /status`: scan state for the library rescan control. */
export interface ServiceStatus {
  ready: boolean;
  scanning: boolean;
  /** The most recent finished scan; null until the first scan has finished. */
  lastScan: ScanRunRecord | null;
  trackedUnits: number;
  pendingCuration: number;
  knownArtists: number;
  autoApproveKnownArtists: boolean;
  adminConfigured: boolean;
  mediaRoot: string;
  trackerDbPath: string;
}

/**
 * `POST /rescan`: 202 when a full library scan started. A running scan answers
 * 409 with `reason: 'already-running'`, which `apiPost` raises as an `ApiError`.
 */
export interface RescanTriggerResult {
  started: boolean;
  reason: 'already-running' | null;
}

export interface OkResponse {
  ok: true;
}

export interface CurationDecision {
  artist: string;
  title: string;
}
