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
  /** Minimum query length before mid-name matches are shown. */
  minChars: number;
}

export interface CurationPage {
  items: CurationItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface AppliedRename {
  role: 'single' | 'audio' | 'sidecar';
  oldRelPath: string;
  newRelPath: string;
}

export interface ApproveResult {
  item: CurationItem;
  renamed: AppliedRename[];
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
  /** Minimum typed length before the artist autocomplete matches mid-name. */
  artistSuggestMinChars: number;
}

export interface RescanResponse {
  started: true;
  reason: null;
  trackedMediaId: number;
}

export interface OkResponse {
  ok: true;
}

export interface CurationDecision {
  artist: string;
  title: string;
}
