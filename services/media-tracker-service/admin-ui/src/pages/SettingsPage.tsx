import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, errorMessage } from '../api';
import { Badge } from '../components/Badge';
import { KnownArtistRow } from '../components/KnownArtistRow';
import { Modal } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorState, InlineError, LoadingState } from '../components/State';
import { Spinner } from '../components/Spinner';
import { formatNumber } from '../lib/format';
import { queryKeys } from '../queryKeys';
import type { KnownArtist, KnownArtistsResponse, OkResponse, Settings } from '../types';

function forbiddenCharLabel(character: string): string {
  if (character === ' ') return 'space';
  return character;
}

export function SettingsPage() {
  const queryClient = useQueryClient();
  const [pendingDelete, setPendingDelete] = useState<KnownArtist | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const knownArtistsHeadingRef = useRef<HTMLHeadingElement>(null);
  // Set by a successful delete until the refetched list no longer shows that artist.
  const removedArtistIdRef = useRef<number | null>(null);

  const settingsQuery = useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => apiGet<Settings>('/settings', { signal }),
    staleTime: 30_000,
  });

  const artistsQuery = useQuery({
    queryKey: queryKeys.knownArtists,
    queryFn: ({ signal }) => apiGet<KnownArtistsResponse>('/known-artists', { signal }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete<OkResponse>(`/known-artists/${id}`),
    onMutate: () => setDeleteError(null),
    onSuccess: (_result, id) => {
      removedArtistIdRef.current = id;
      setPendingDelete(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.knownArtists });
      void queryClient.invalidateQueries({ queryKey: queryKeys.artistSuggestions });
    },
    onError: (error) => setDeleteError(errorMessage(error)),
  });

  // Closing the dialog returns focus to the row's Delete button, which leaves
  // the document with the refetched list. Continue from the section heading
  // then, unless the admin has already moved focus somewhere else.
  useEffect(() => {
    const removedId = removedArtistIdRef.current;
    const data = artistsQuery.data;
    if (removedId === null || data === undefined) return;
    if (data.artists.some((artist) => artist.id === removedId)) return;

    removedArtistIdRef.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) knownArtistsHeadingRef.current?.focus();
  }, [artistsQuery.data]);

  const closeModal = (): void => {
    if (deleteMutation.isPending) return;
    setPendingDelete(null);
    setDeleteError(null);
  };

  const confirmDelete = (): void => {
    if (pendingDelete === null || deleteMutation.isPending) return;
    deleteMutation.mutate(pendingDelete.id);
  };

  const settings = settingsQuery.data;
  const artists = artistsQuery.data?.artists ?? [];

  return (
    <>
      <PageHeader
        title="Settings"
        description="Tracker configuration and the known artists used for automatic approval."
      />

      <div className="space-y-4">
        <section className="card p-4 sm:p-5" aria-labelledby="account-heading">
          <h2
            id="account-heading"
            className="text-base font-semibold text-slate-900 dark:text-slate-100"
          >
            Access
          </h2>
          {settingsQuery.isPending ? (
            <LoadingState label="Loading settings…" />
          ) : settings === undefined ? (
            <div className="mt-3">
              <ErrorState
                title="Could not load settings"
                message={errorMessage(settingsQuery.error)}
                onRetry={() => {
                  void settingsQuery.refetch();
                }}
              />
            </div>
          ) : settings.anonymous ? (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="warning">Anonymous access</Badge>
                <span className="text-sm text-slate-600 dark:text-slate-400">No login required</span>
              </div>
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                <code className="font-mono text-xs">UNSAFE_ANONYMOUS=true</code> is enabled. Anyone who
                can reach this tracker can approve, skip or re-open files, and those actions are
                recorded as <code className="font-mono text-xs">anonymous</code>. Disable it or restrict
                access at the network layer.
              </p>
            </div>
          ) : (
            <dl className="mt-3 grid gap-3 sm:grid-cols-2">
              <div>
                <dt className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Username
                </dt>
                <dd className="mt-0.5 font-mono text-sm text-slate-900 dark:text-slate-100">
                  {settings.adminUsername}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Session
                </dt>
                <dd className="mt-0.5 text-sm text-slate-700 dark:text-slate-300">
                  Cookie-based admin session
                </dd>
              </div>
            </dl>
          )}
        </section>

        {settings !== undefined && (
          <>
            <section className="card p-4 sm:p-5" aria-labelledby="auto-approval-heading">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="auto-approval-heading"
                  className="text-base font-semibold text-slate-900 dark:text-slate-100"
                >
                  Auto-approval
                </h2>
                <Badge tone={settings.autoApproveKnownArtists ? 'success' : 'neutral'}>
                  {settings.autoApproveKnownArtists ? 'Enabled' : 'Disabled'}
                </Badge>
              </div>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
                {settings.autoApproveKnownArtists
                  ? 'New units by a known artist are renamed and approved automatically, unless the artist is blocklisted.'
                  : 'Every new unit waits for manual review, even when the artist was approved before.'}
              </p>

              <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">
                Auto-approval blocklist
              </h3>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                Known artists on this list are never approved automatically.
              </p>
              {settings.autoApproveBlocklist.length === 0 ? (
                <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
                  The blocklist is empty.
                </p>
              ) : (
                <ul className="mt-2 flex flex-wrap gap-2">
                  {settings.autoApproveBlocklist.map((artistKey, index) => (
                    <li key={`${artistKey}-${index}`}>
                      <code className="rounded bg-slate-100 px-2 py-1 font-mono text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                        {artistKey}
                      </code>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="card p-4 sm:p-5" aria-labelledby="filenames-heading">
              <h2
                id="filenames-heading"
                className="text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                Curated filenames
              </h2>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
                Approved files are renamed to{' '}
                <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {'{artist} - {title}.ext'}
                </code>
                . Karaoke Eternal discovers the new names through its normal library scan.
              </p>

              <dl className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    Forbidden characters
                  </dt>
                  <dd className="mt-2">
                    {settings.filenameForbiddenChars.length === 0 ? (
                      <p className="text-sm text-slate-500 dark:text-slate-400">
                        No characters are replaced.
                      </p>
                    ) : (
                      <ul className="flex flex-wrap gap-1.5">
                        {Array.from(settings.filenameForbiddenChars).map((character, index) => (
                          <li key={`${character}-${index}`}>
                            <code className="rounded bg-slate-100 px-2 py-1 font-mono text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                              {forbiddenCharLabel(character)}
                            </code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    Maximum filename length
                  </dt>
                  <dd className="mt-2 text-sm text-slate-700 dark:text-slate-300">
                    {formatNumber(settings.filenameMaxLength)} bytes (UTF-8) in the{' '}
                    <code className="font-mono text-xs">{'{artist} - {title}'}</code> base name; longer
                    names are shortened. Accented letters and other non-ASCII characters use 2–4 bytes
                    each.
                  </dd>
                </div>
              </dl>
            </section>

            <section className="card p-4 sm:p-5" aria-labelledby="autocomplete-heading">
              <h2
                id="autocomplete-heading"
                className="text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                Artist autocomplete
              </h2>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
                The artist field on the review card suggests artists you already approved. Matching
                ignores case, accents and leading articles: a name that appears in the field in full
                comes first, then the names sharing the longest stretch of text with it.
              </p>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
                A name is suggested once that shared stretch reaches{' '}
                <strong className="font-semibold text-slate-900 dark:text-slate-100">
                  {formatNumber(settings.artistSuggestMinChars)}
                </strong>{' '}
                characters, with longer matches first. Shorter input only matches names that start
                with it.{' '}
                <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  ARTIST_SUGGEST_MIN_CHARS
                </code>{' '}
                changes that threshold.
              </p>
            </section>
          </>
        )}

        <section aria-labelledby="known-artists-heading">
          <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2
                id="known-artists-heading"
                ref={knownArtistsHeadingRef}
                tabIndex={-1}
                className="rounded text-base font-semibold text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:text-slate-100"
              >
                Known artists
              </h2>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                Artists you approve are remembered and can enable automatic approval.
              </p>
            </div>
            <Badge tone="info">
              {artistsQuery.data === undefined
                ? 'Artists'
                : `${formatNumber(artistsQuery.data.artists.length)} artist${
                    artistsQuery.data.artists.length === 1 ? '' : 's'
                  }`}
            </Badge>
          </div>

          {artistsQuery.isPending ? (
            <LoadingState label="Loading known artists…" />
          ) : artistsQuery.data === undefined ? (
            <ErrorState
              title="Could not load known artists"
              message={errorMessage(artistsQuery.error)}
              onRetry={() => {
                void artistsQuery.refetch();
              }}
            />
          ) : artists.length === 0 ? (
            <EmptyState
              title="No known artists yet"
              description="Approve an item with an artist name to start building this list."
            />
          ) : (
            <ul className="space-y-2">
              {artists.map((artist) => (
                <KnownArtistRow
                  key={artist.id}
                  artist={artist}
                  onRequestDelete={(next) => {
                    setDeleteError(null);
                    setPendingDelete(next);
                  }}
                />
              ))}
            </ul>
          )}
        </section>
      </div>

      <Modal
        open={pendingDelete !== null}
        title="Remove known artist?"
        onClose={closeModal}
        busy={deleteMutation.isPending}
        initialFocusRef={cancelDeleteRef}
        returnFocusRef={knownArtistsHeadingRef}
        footer={
          <>
            <button
              ref={cancelDeleteRef}
              type="button"
              className="btn btn-neutral w-full sm:w-auto"
              onClick={closeModal}
              disabled={deleteMutation.isPending}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger w-full sm:w-auto"
              onClick={confirmDelete}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending ? (
                <>
                  <Spinner />
                  Removing…
                </>
              ) : (
                'Remove artist'
              )}
            </button>
          </>
        }
      >
        {pendingDelete !== null && (
          <>
            <p>
              Removing{' '}
              <strong className="font-semibold text-slate-900 dark:text-slate-100">
                {pendingDelete.displayArtist}
              </strong>{' '}
              stops future automatic approvals for this artist. Existing media and approval history are
              unchanged.
            </p>
            {deleteError !== null && <InlineError>{deleteError}</InlineError>}
          </>
        )}
      </Modal>
    </>
  );
}
