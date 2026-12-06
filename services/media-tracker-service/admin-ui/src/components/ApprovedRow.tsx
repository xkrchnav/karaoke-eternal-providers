import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { apiPost, errorMessage } from '../api';
import { formatDateTime } from '../lib/format';
import type { CurationItem } from '../types';
import { InlineError } from './State';
import { Spinner } from './Spinner';
import { CurationStatusBadge, MediaKindBadge } from './StatusBadges';

function reviewerLabel(item: CurationItem): string {
  if (item.status === 'auto_approved') return 'Auto-approved by the tracker';
  if (item.reviewedBy === null || item.reviewedBy === '') return 'Approved by an admin';
  return `Approved by ${item.reviewedBy}`;
}

/** One approved or auto-approved curation entry with a Re-open action. */
export function ApprovedRow({
  item,
  onReopened,
}: {
  item: CurationItem;
  onReopened: (queueId: number) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const unit = item.unit;
  const isPair = unit.mediaKind === 'pair';

  const reopenMutation = useMutation({
    mutationFn: () => apiPost<{ item: CurationItem }>(`/reopen/${item.queueId}`),
    onMutate: () => setError(null),
    onSuccess: () => onReopened(item.queueId),
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

  const approvedArtist = item.approvedArtist ?? unit.currentArtist ?? unit.originalArtist ?? '—';
  const approvedTitle = item.approvedTitle ?? unit.currentTitle ?? unit.originalTitle ?? '—';

  return (
    <li className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <CurationStatusBadge status={item.status} />
        <MediaKindBadge kind={unit.mediaKind} />
        <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">
          {formatDateTime(item.reviewedAt)}
        </span>
      </div>

      <div className="mt-3">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          Original file
        </p>
        <p className="break-all text-sm font-medium text-slate-900 dark:text-slate-100">
          {unit.originalFilename}
        </p>
        {isPair && unit.originalSidecarFilename !== null && (
          <p className="mt-0.5 flex gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="shrink-0 font-semibold uppercase tracking-wide">CDG</span>
            <span className="break-all">{unit.originalSidecarFilename}</span>
          </p>
        )}
      </div>

      <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2.5 dark:bg-slate-950/50">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          Approved as
        </p>
        <p className="mt-0.5 text-base font-semibold text-slate-900 dark:text-slate-100">
          {approvedArtist} — {approvedTitle}
        </p>
        <p className="mt-1 break-all font-mono text-xs text-slate-600 dark:text-slate-300">
          {item.approvedFilename ?? 'No renamed file recorded'}
        </p>
        {isPair && item.approvedSidecarFilename !== null && (
          <p className="break-all font-mono text-xs text-slate-600 dark:text-slate-300">
            {item.approvedSidecarFilename}
          </p>
        )}
        {item.status === 'auto_approved' && item.autoApprovalReason !== null && (
          <p className="mt-1 text-xs text-violet-700 dark:text-violet-300">
            Reason: {item.autoApprovalReason}
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <p className="min-w-0 text-xs text-slate-500 dark:text-slate-400">
          {reviewerLabel(item)}
          {item.reviewedAt !== null ? ` · ${formatDateTime(item.reviewedAt)}` : ''}
        </p>
        <button
          type="button"
          className="btn btn-neutral w-full sm:ml-auto sm:w-auto"
          onClick={() => reopenMutation.mutate()}
          disabled={reopenMutation.isPending}
        >
          {reopenMutation.isPending ? (
            <>
              <Spinner />
              Re-opening…
            </>
          ) : (
            'Re-open'
          )}
        </button>
      </div>

      {error !== null && <InlineError>{error}</InlineError>}
    </li>
  );
}
