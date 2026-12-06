import { useId, useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { apiPost, errorMessage } from '../api';
import { formatBytes, formatDateTime, formatRelativeTime } from '../lib/format';
import type { RescanResponse, TrackedUnit } from '../types';
import { InlineError, InlineNotice } from './State';
import { Spinner } from './Spinner';
import { MediaKindBadge, TrackedStatusBadge, trackedStatusLabel } from './StatusBadges';

function approvalBlockReason(unit: TrackedUnit): string {
  if (unit.status === 'conflict') {
    return 'Approve is disabled: this unit conflicts with other files. Resolve the conflict, then re-scan the unit.';
  }
  if (unit.status === 'incomplete') {
    return 'Approve is disabled: this unit is incomplete. Restore the missing file, then re-scan the unit.';
  }
  return `Approve is disabled while the unit is ${trackedStatusLabel(unit.status)}.`;
}

/**
 * A tracked unit that needs manual intervention (conflict/incomplete).
 *
 * There is deliberately no approval call here: the issues response does not
 * carry a queue id and the curation service refuses non-active units anyway.
 */
export function IssueUnitCard({ unit }: { unit: TrackedUnit }) {
  const reasonId = useId();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const isPair = unit.mediaKind === 'pair';
  const reason = approvalBlockReason(unit);

  const rescanMutation = useMutation({
    mutationFn: () => apiPost<RescanResponse>(`/rescan/${unit.id}`),
    onMutate: () => {
      setError(null);
      setNotice(null);
    },
    onSuccess: () =>
      setNotice('Re-scan requested. This unit will update after the scan finishes.'),
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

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

      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          type="button"
          className="btn btn-approve w-full"
          disabled
          aria-describedby={reasonId}
          title={reason}
        >
          Approve
        </button>
        <button
          type="button"
          className="btn btn-neutral w-full"
          onClick={() => rescanMutation.mutate()}
          disabled={rescanMutation.isPending}
        >
          {rescanMutation.isPending ? (
            <>
              <Spinner />
              Requesting…
            </>
          ) : (
            'Re-scan this unit'
          )}
        </button>
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      </div>

      {error !== null && <InlineError>{error}</InlineError>}
      {notice !== null && <InlineNotice>{notice}</InlineNotice>}
    </li>
  );
}
