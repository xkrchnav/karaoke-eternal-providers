import { useId, useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { apiPost, errorMessage } from '../api';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import type { CurationItem } from '../types';
import { InlineError } from './State';
import { Spinner } from './Spinner';
import { CurationStatusBadge, MediaKindBadge } from './StatusBadges';

function skippedByLabel(item: CurationItem): string {
  if (item.reviewedBy === null || item.reviewedBy === '') return 'Skipped by an admin';
  return `Skipped by ${item.reviewedBy}`;
}

/** One skipped curation entry with a Return to queue action. */
export function SkippedRow({
  item,
  onReturned,
}: {
  item: CurationItem;
  onReturned: (queueId: number) => void;
}) {
  const filenameId = useId();
  const [error, setError] = useState<string | null>(null);
  const unit = item.unit;
  const isPair = unit.mediaKind === 'pair';
  const notes = item.notes?.trim() ?? '';

  const unskipMutation = useMutation({
    mutationFn: () => apiPost<{ item: CurationItem }>(`/unskip/${item.queueId}`),
    onMutate: () => setError(null),
    onSuccess: () => onReturned(item.queueId),
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

  const currentDiffers =
    unit.currentFilename !== unit.originalFilename ||
    unit.currentSidecarFilename !== unit.originalSidecarFilename;

  return (
    <li className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <CurationStatusBadge status={item.status} />
        <MediaKindBadge kind={unit.mediaKind} />
        {item.reviewedAt !== null && (
          <time
            className="ml-auto text-xs text-slate-500 dark:text-slate-400"
            dateTime={item.reviewedAt}
            title={formatDateTime(item.reviewedAt)}
          >
            {formatRelativeTime(item.reviewedAt)}
          </time>
        )}
      </div>

      <div className="mt-3">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          {isPair ? 'Original audio file' : 'Original file'}
        </p>
        <p id={filenameId} className="break-all text-sm font-medium text-slate-900 dark:text-slate-100">
          {unit.originalFilename}
        </p>
        {isPair && (
          <p className="mt-0.5 flex gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="shrink-0 font-semibold uppercase tracking-wide">CDG</span>
            <span className="min-w-0 break-all">{unit.originalSidecarFilename ?? 'Sidecar missing'}</span>
          </p>
        )}
        {currentDiffers && (
          <p className="mt-1.5 break-all text-xs text-slate-500 dark:text-slate-400">
            <span className="font-semibold">Currently on disk:</span> {unit.currentFilename}
            {isPair && unit.currentSidecarFilename !== null ? ` · ${unit.currentSidecarFilename}` : ''}
          </p>
        )}
      </div>

      {notes !== '' && (
        <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-slate-950/50 dark:text-slate-300">
          <span className="font-semibold">Notes:</span> {notes}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <p className="min-w-0 text-xs text-slate-500 dark:text-slate-400">
          {skippedByLabel(item)}
          {item.reviewedAt !== null ? ` · ${formatDateTime(item.reviewedAt)}` : ''}
        </p>
        <button
          type="button"
          className="btn btn-neutral w-full sm:ml-auto sm:w-auto"
          onClick={() => unskipMutation.mutate()}
          disabled={unskipMutation.isPending}
          aria-describedby={filenameId}
        >
          {unskipMutation.isPending ? (
            <>
              <Spinner />
              Returning…
            </>
          ) : (
            'Return to queue'
          )}
        </button>
      </div>

      {error !== null && <InlineError>{error}</InlineError>}
    </li>
  );
}
