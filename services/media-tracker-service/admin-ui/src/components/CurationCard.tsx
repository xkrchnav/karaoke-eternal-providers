import { useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';

import { ApiError, apiGet, apiPost, errorMessage, renamePreviewQuery } from '../api';
import { findSimilarArtist, normalizeArtistKey } from '../lib/artistKey';
import { formatBytes, formatDateTime, formatRelativeTime } from '../lib/format';
import { useDebouncedValue, useSeenInViewport } from '../lib/hooks';
import { queryKeys } from '../queryKeys';
import type {
  ApproveResult,
  ArtistSuggestion,
  CurationDecision,
  CurationItem,
  RenamePreview,
} from '../types';
import { ArtistCombobox } from './ArtistCombobox';
import { InputClearButton } from './InputClearButton';
import { InlineError } from './State';
import { Spinner } from './Spinner';
import { CurationStatusBadge, MediaKindBadge, trackedStatusLabel } from './StatusBadges';

/** What happened to a queue item; the queue offers Undo after a skip. */
export type CurationOutcome = 'approved' | 'skipped';

const PREVIEW_DEBOUNCE_MS = 300;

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
 * from the scan's proposal and submitted as edited. Each field can be cleared
 * with a small "×", and the double-arrow button swaps artist and title for
 * downloads whose filename order is reversed. Below the fields, a debounced
 * server preview shows the exact file name(s) an approval would write; it is
 * informational only and never blocks Approve. Both action buttons disable
 * while either mutation is in flight so a double tap cannot approve twice.
 */
export function CurationCard({
  item,
  onDecided,
  artistSuggestions,
  artistSuggestMinChars,
}: {
  item: CurationItem;
  onDecided: (item: CurationItem, outcome: CurationOutcome) => void;
  artistSuggestions: readonly ArtistSuggestion[];
  artistSuggestMinChars: number;
}) {
  const unit = item.unit;
  const isPair = unit.mediaKind === 'pair';
  const cardRef = useRef<HTMLElement>(null);
  const nearViewport = useSeenInViewport(cardRef);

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
    onSuccess: () => onDecided(item, 'approved'),
    onError: (error) => setActionError(errorMessage(error)),
    onSettled: () => {
      submitLock.current = false;
    },
  });

  const skipMutation = useMutation({
    mutationFn: () => apiPost<{ item: CurationItem }>(`/skip/${item.queueId}`),
    onMutate: () => setActionError(null),
    onSuccess: () => onDecided(item, 'skipped'),
    onError: (error) => setActionError(errorMessage(error)),
    onSettled: () => {
      submitLock.current = false;
    },
  });

  const busy = approveMutation.isPending || skipMutation.isPending;

  const trimmedArtist = artist.trim();
  const artistKey = normalizeArtistKey(trimmedArtist);
  const duplicateArtist =
    trimmedArtist === ''
      ? undefined
      : artistSuggestions.find((suggestion) => suggestion.key === artistKey);
  const showDuplicateHint =
    duplicateArtist !== undefined && duplicateArtist.name !== trimmedArtist;

  // Only a "did you mean" hint for a likely typo; it never changes the input on
  // its own, because the admin may genuinely be adding a similar artist.
  const similarArtist = useMemo(
    () =>
      duplicateArtist === undefined && artistKey.length >= 4
        ? findSimilarArtist(artistKey, artistSuggestions)
        : undefined,
    [artistKey, artistSuggestions, duplicateArtist],
  );

  const approveBlockReason =
    unit.status !== 'active'
      ? `Approve is disabled because the files are ${trackedStatusLabel(unit.status)}. Resolve this on the Issues page first.`
      : isPair && unit.currentSidecarRelPath === null
        ? 'Approve is disabled because the CDG sidecar is missing. Resolve this on the Issues page first.'
        : null;

  // The preview follows the fields after a short pause. One memoized object is
  // debounced so a swap changes artist and title together in a single request.
  const trimmedTitle = title.trim();
  const previewInput = useMemo(
    () => ({ artist: trimmedArtist, title: trimmedTitle }),
    [trimmedArtist, trimmedTitle],
  );
  const debouncedPreview = useDebouncedValue(previewInput, PREVIEW_DEBOUNCE_MS);
  const showPreview = approveBlockReason === null && trimmedArtist !== '' && trimmedTitle !== '';

  const previewQuery = useQuery({
    queryKey: queryKeys.preview(item.queueId, debouncedPreview.artist, debouncedPreview.title),
    queryFn: ({ signal }) =>
      apiGet<RenamePreview>(
        `/preview/${item.queueId}${renamePreviewQuery(debouncedPreview.artist, debouncedPreview.title)}`,
        { signal },
      ),
    enabled:
      nearViewport &&
      approveBlockReason === null &&
      debouncedPreview.artist !== '' &&
      debouncedPreview.title !== '',
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });

  const previewSettling =
    debouncedPreview !== previewInput || previewQuery.isPlaceholderData || previewQuery.isFetching;
  const previewError = previewQuery.isError ? previewQuery.error : null;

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
    // Reuse the canonical spelling when this normalized artist already exists;
    // this keeps filenames and the known-artist list free of duplicates.
    if (duplicateArtist !== undefined && duplicateArtist.name !== nextArtist) {
      setArtist(duplicateArtist.name);
    }
    approveMutation.mutate({
      artist: duplicateArtist?.name ?? nextArtist,
      title: nextTitle,
    });
  };

  const handleSkip = (): void => {
    if (busy || submitLock.current) return;
    setActionError(null);
    submitLock.current = true;
    skipMutation.mutate();
  };

  // Downloads often have "Title - Artist" instead of "Artist - Title"; one tap
  // swaps both fields so the admin does not have to retype them on a phone.
  const handleSwap = (): void => {
    setArtist(title);
    setTitle(artist);
  };

  const nothingToSwap = artist.trim() === '' && title.trim() === '';

  return (
    <article
      ref={cardRef}
      className="card p-4 sm:p-5"
      aria-label={`Review ${unit.originalFilename}`}
    >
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
        <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
          <div>
            <label htmlFor={`artist-${item.queueId}`} className="field-label">
              Artist
            </label>
            <ArtistCombobox
              id={`artist-${item.queueId}`}
              value={artist}
              onChange={setArtist}
              suggestions={artistSuggestions}
              minChars={artistSuggestMinChars}
              disabled={busy}
            />
          </div>
          <div className="flex justify-center">
            <button
              type="button"
              className="btn-icon border border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900"
              onClick={handleSwap}
              disabled={busy || nothingToSwap}
              aria-label="Swap artist and title"
              title="Swap artist and title"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                className="h-5 w-5"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M8 20V6m0 0L5 9m3-3l3 3M16 4v14m0 0l3-3m-3 3l-3-3"
                />
              </svg>
            </button>
          </div>
          <div>
            <label htmlFor={`title-${item.queueId}`} className="field-label">
              Title
            </label>
            <div className="relative">
              <input
                id={`title-${item.queueId}`}
                type="text"
                className="text-input pr-10"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={200}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
              {title !== '' && (
                <InputClearButton
                  label="Clear title"
                  onClear={() => setTitle('')}
                  disabled={busy}
                />
              )}
            </div>
          </div>
        </div>

        {approveBlockReason === null && (
          <div aria-live="polite" aria-busy={showPreview && previewSettling}>
            {showPreview &&
              (previewError !== null ? (
                previewError instanceof ApiError && previewError.status === 400 ? (
                  <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
                    This name cannot be used: {errorMessage(previewError)}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                    The filename preview is unavailable: {errorMessage(previewError)}
                  </p>
                )
              ) : previewQuery.data !== undefined ? (
                <div
                  className={`mt-2 rounded-lg bg-slate-50 px-3 py-2.5 transition-opacity dark:bg-slate-950/50 ${
                    previewSettling ? 'opacity-60' : ''
                  }`}
                >
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    Will be renamed to
                  </p>
                  <ul className="mt-1 space-y-1">
                    {previewQuery.data.files.map((file) => (
                      <li
                        key={`${file.role}:${file.currentFilename}`}
                        className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
                      >
                        {file.role === 'sidecar' && (
                          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                            CDG
                          </span>
                        )}
                        <span className="min-w-0 break-all font-mono text-xs text-slate-900 dark:text-slate-100">
                          {file.newFilename}
                        </span>
                        {file.unchanged && (
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            (already named like this)
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="mt-2 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <Spinner className="h-3 w-3" />
                  Checking the final filename…
                </p>
              ))}
          </div>
        )}

        {showDuplicateHint && duplicateArtist !== undefined && (
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:border-sky-900 dark:bg-sky-950/60 dark:text-sky-200">
            <span>
              This matches existing artist <strong>{duplicateArtist.name}</strong>. Reusing that spelling avoids a
              duplicate.
            </span>
            <button
              type="button"
              className="font-semibold underline underline-offset-2 disabled:opacity-60"
              onClick={() => setArtist(duplicateArtist.name)}
              disabled={busy}
            >
              Use “{duplicateArtist.name}”
            </button>
          </p>
        )}

        {similarArtist !== undefined && (
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
            <span>
              Similar to existing artist <strong>{similarArtist.name}</strong>. If this is a typo, reuse that
              spelling.
            </span>
            <button
              type="button"
              className="font-semibold underline underline-offset-2 disabled:opacity-60"
              onClick={() => setArtist(similarArtist.name)}
              disabled={busy}
            >
              Use “{similarArtist.name}”
            </button>
          </p>
        )}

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
