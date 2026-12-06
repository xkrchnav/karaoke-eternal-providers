import { Badge } from './Badge';
import type { BadgeTone } from './Badge';
import type { CurationStatus, MediaKind, TrackedStatus } from '../types';

const CURATION_LABELS: Record<CurationStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  auto_approved: 'Auto-approved',
  skipped: 'Skipped',
  conflict: 'Conflict',
  incomplete: 'Incomplete',
};

const CURATION_TONES: Record<CurationStatus, BadgeTone> = {
  pending: 'warning',
  approved: 'success',
  auto_approved: 'accent',
  skipped: 'neutral',
  conflict: 'danger',
  incomplete: 'warning',
};

const TRACKED_LABELS: Record<TrackedStatus, string> = {
  active: 'Active',
  missing: 'Missing',
  conflict: 'Conflict',
  incomplete: 'Incomplete',
};

const TRACKED_TONES: Record<TrackedStatus, BadgeTone> = {
  active: 'success',
  missing: 'danger',
  conflict: 'danger',
  incomplete: 'warning',
};

export function curationStatusLabel(status: CurationStatus): string {
  return CURATION_LABELS[status];
}

export function curationStatusTone(status: CurationStatus): BadgeTone {
  return CURATION_TONES[status];
}

export function trackedStatusLabel(status: TrackedStatus): string {
  return TRACKED_LABELS[status];
}

export function mediaKindLabel(kind: MediaKind): string {
  return kind === 'pair' ? 'MP3+G pair' : 'Single file';
}

export function CurationStatusBadge({ status }: { status: CurationStatus }) {
  return <Badge tone={curationStatusTone(status)}>{curationStatusLabel(status)}</Badge>;
}

export function TrackedStatusBadge({ status }: { status: TrackedStatus }) {
  return <Badge tone={TRACKED_TONES[status]}>{TRACKED_LABELS[status]}</Badge>;
}

export function MediaKindBadge({ kind }: { kind: MediaKind }) {
  return <Badge tone={kind === 'pair' ? 'info' : 'neutral'}>{kind === 'pair' ? 'Pair' : 'Single'}</Badge>;
}
