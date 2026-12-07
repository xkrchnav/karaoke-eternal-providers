import { formatBytes, formatDateTime, formatRelativeTime } from '../lib/format';
import type { TrackedUnit } from '../types';
import { MediaKindBadge, TrackedStatusBadge, trackedStatusLabel } from './StatusBadges';

function approvalBlockReason(unit: TrackedUnit): string {
  if (unit.status === 'conflict') {
    return 'Approval is blocked: this unit conflicts with other files. Resolve the conflict, then rescan the library.';
  }
  if (unit.status === 'incomplete') {
    return 'Approval is blocked: this unit is incomplete. Restore the missing file, then rescan the library.';
  }
  return `Approval is blocked while the unit is ${trackedStatusLabel(unit.status)}.`;
}

/**
 * A tracked unit that needs manual intervention (conflict/incomplete).
 *
 * Informational only: the issues response carries no queue id, the curation
 * service refuses non-active units, and a rescan always covers the whole
 * library, so the page header offers a single "Rescan library" action instead.
 */
export function IssueUnitCard({ unit }: { unit: TrackedUnit }) {
  const isPair = unit.mediaKind === 'pair';
  const reason = approvalBlockReason(unit);

  return (
    <li className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <TrackedStatusBadge status={unit.status} />
        <MediaKindBadge kind={unit.mediaKind} />
        <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">
          Last seen{' '}
          <time dateTime={unit.lastSeenAt} title={formatDateTime(unit.lastSeenAt)}>
            {formatRelativeTime(unit.lastSeenAt)}
          </time>
        </span>
      </div>

      <p className="mt-3 break-all text-sm font-semibold text-slate-900 dark:text-slate-100">
        {unit.currentFilename}
      </p>
      {isPair && unit.currentSidecarFilename !== null && (
        <p className="mt-0.5 flex gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="shrink-0 font-semibold uppercase tracking-wide">CDG</span>
          <span className="break-all">{unit.currentSidecarFilename}</span>
        </p>
      )}
      {unit.currentFilename !== unit.originalFilename && (
        <p className="mt-1 break-all text-xs text-slate-500 dark:text-slate-400">
          Originally {unit.originalFilename}
        </p>
      )}

      <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400 sm:grid-cols-2">
        <div className="flex gap-1">
          <dt className="font-semibold">Artist:</dt>
          <dd className="min-w-0 truncate">{unit.currentArtist ?? 'Not detected'}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="font-semibold">Title:</dt>
          <dd className="min-w-0 truncate">{unit.currentTitle ?? 'Not detected'}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="font-semibold">Size:</dt>
          <dd>{formatBytes(unit.sizeBytesTotal)}</dd>
        </div>
        <div className="flex gap-1">
          <dt className="font-semibold">First seen:</dt>
          <dd>{formatDateTime(unit.firstSeenAt)}</dd>
        </div>
      </dl>

      <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
        {reason}
      </p>
    </li>
  );
}
