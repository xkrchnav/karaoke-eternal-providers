import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';

import { apiPost, errorMessage } from '../api';
import { formatBytes, formatDateTime, formatRelativeTime } from '../lib/format';
import type { ApproveResult, CurationDecision, CurationItem } from '../types';
import { InlineError } from './State';
import { Spinner } from './Spinner';
import { CurationStatusBadge, MediaKindBadge, trackedStatusLabel } from './StatusBadges';

function firstNonEmpty(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    if (value !== null && value !== undefined && value.trim() !== '') return value;
  }
  return '';
}

/**
 * One pending unit in the review queue.
 *
 * The filename block is tap-to-expand on mobile; artist/title are pre-filled
 * from the scan's proposal and submitted as edited. Both buttons disable while
 * either mutation is in flight so a double tap cannot approve twice.
 */
export function CurationCard({
  item,
  onDecided,
}: {
  item: CurationItem;
  onDecided: (queueId: number) => void;
}) {
  const unit = item.unit;
  const isPair = unit.mediaKind === 'pair';

  const [artist, setArtist] = useState(() =>
    firstNonEmpty(item.proposedArtist, unit.currentArtist, unit.originalArtist),
  );
  const [title, setTitle] = useState(() =>
    firstNonEmpty(item.proposedTitle, unit.currentTitle, unit.originalTitle),
  );
  const [expanded, setExpanded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // A ref guard closes the tiny window between the click and React re-rendering
  // the disabled buttons, so a double tap cannot submit two approvals.
  const submitLock = useRef(false);

  const approveMutation = useMutation({
    mutationFn: (decision: CurationDecision) =>
      apiPost<ApproveResult>(`/approve/${item.queueId}`, decision),
    onMutate: () => setActionError(null),
    onSuccess: () => onDecided(item.queueId),
    onError: (error) => setActionError(errorMessage(error)),
    onSettled: () => {
      submitLock.current = false;
    },
  });

  const skipMutation = useMutation({
    mutationFn: () => apiPost<{ item: CurationItem }>(`/skip/${item.queueId}`),
    onMutate: () => setActionError(null),
    onSuccess: () => onDecided(item.queueId),
    onError: (error) => setActionError(errorMessage(error)),
    onSettled: () => {
      submitLock.current = false;
    },
  });

  const busy = approveMutation.isPending || skipMutation.isPending;

  const approveBlockReason =
    unit.status !== 'active'
      ? `Approve is disabled because the files are ${trackedStatusLabel(unit.status)}. Resolve this on the Issues page first.`
      : isPair && unit.currentSidecarRelPath === null
        ? 'Approve is disabled because the CDG sidecar is missing. Resolve this on the Issues page first.'
        : null;

  const currentDiffers =
    unit.currentFilename !== unit.originalFilename ||
    unit.currentSidecarFilename !== unit.originalSidecarFilename;

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy || submitLock.current) return;

    const nextArtist = artist.trim();
    const nextTitle = title.trim();
    if (nextArtist === '' || nextTitle === '') {
      setActionError('Artist and title are required.');
      return;
    }
    if (approveBlockReason !== null) {
      setActionError(approveBlockReason);
      return;
    }

    submitLock.current = true;
    approveMutation.mutate({ artist: nextArtist, title: nextTitle });
  };

  const handleSkip = (): void => {
    if (busy || submitLock.current) return;
    setActionError(null);
    submitLock.current = true;
    skipMutation.mutate();
  };

  return (
    <article className="card p-4 sm:p-5" aria-label={`Review ${unit.originalFilename}`}>
      <div className="flex flex-wrap items-center gap-2">
        <MediaKindBadge kind={unit.mediaKind} />
        <CurationStatusBadge status={item.status} />
        <span
          className="ml-auto text-xs text-slate-500 dark:text-slate-400"
          title={formatDateTime(unit.firstSeenAt)}
        >
          {formatRelativeTime(unit.firstSeenAt)}
        </span>
      </div>

      <div className="mt-3">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          {isPair ? 'Original audio file' : 'Original file'}
        </p>
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          aria-expanded={expanded}
          title={expanded ? 'Collapse filenames' : 'Show full filenames'}
          className="mt-0.5 block w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
        >
          <span
            className={`block text-sm font-semibold text-slate-900 dark:text-slate-100 ${
              expanded ? 'break-all' : 'truncate'
            }`}
          >
            {unit.originalFilename}
          </span>
          <span className="sr-only">{expanded ? 'Collapse filenames' : 'Show full filenames'}</span>
        </button>

        {isPair && (
          <p className="mt-1 flex gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="shrink-0 font-semibold uppercase tracking-wide">CDG</span>
            <span className={`min-w-0 ${expanded ? 'break-all' : 'truncate'}`}>
              {unit.originalSidecarFilename ?? 'Sidecar missing'}
            </span>
          </p>
        )}

        {currentDiffers && (
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
            <span className="font-semibold">Currently on disk:</span>{' '}
            <span className={expanded ? 'break-all' : 'inline-block max-w-full truncate align-bottom'}>
              {unit.currentFilename}
              {isPair && unit.currentSidecarFilename !== null
                ? ` · ${unit.currentSidecarFilename}`
                : ''}
            </span>
          </p>
        )}
      </div>

      <form onSubmit={handleSubmit} className="mt-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="field-label">Artist</span>
            <input
              type="text"
              className="text-input"
              value={artist}
              onChange={(event) => setArtist(event.target.value)}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
          <label className="block">
            <span className="field-label">Title</span>
            <input
              type="text"
              className="text-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
        </div>

        {approveBlockReason !== null && (
          <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
            {approveBlockReason}
          </p>
        )}

        {actionError !== null && <InlineError>{actionError}</InlineError>}

        <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button
            type="submit"
            className="btn btn-approve w-full"
            disabled={busy || approveBlockReason !== null}
          >
            {approveMutation.isPending ? (
              <>
                <Spinner />
                Approving…
              </>
            ) : (
              'Approve'
            )}
          </button>
          <button
            type="button"
            className="btn btn-neutral w-full"
            onClick={handleSkip}
            disabled={busy}
          >
            {skipMutation.isPending ? (
              <>
                <Spinner />
                Skipping…
              </>
            ) : (
              'Skip'
            )}
          </button>
        </div>
      </form>

      <footer className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
        <span className="inline-flex items-center gap-1.5">
          Status: <CurationStatusBadge status={item.status} />
        </span>
        <span>
          Proposed{' '}
          <time dateTime={unit.firstSeenAt} title={formatDateTime(unit.firstSeenAt)}>
            {formatRelativeTime(unit.firstSeenAt)}
          </time>
        </span>
        <span>{formatBytes(unit.sizeBytesTotal)}</span>
      </footer>
    </article>
  );
}
