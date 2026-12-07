import { useCallback, useEffect, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiGet, apiPost, curationPageQuery, errorMessage } from '../api';
import { Badge } from '../components/Badge';
import { CurationCard } from '../components/CurationCard';
import type { CurationOutcome } from '../components/CurationCard';
import { PageHeader } from '../components/PageHeader';
import { Pagination } from '../components/Pagination';
import { Spinner } from '../components/Spinner';
import { EmptyState, ErrorState, InlineError, LoadingState } from '../components/State';
import { formatNumber } from '../lib/format';
import { useDocumentVisible } from '../lib/hooks';
import { removeCurationItem } from '../lib/cache';
import { queryKeys } from '../queryKeys';
import type { ArtistSuggestionsResponse, CurationItem, CurationPage } from '../types';

const PAGE_SIZE = 100;
const POLL_INTERVAL_MS = 10_000;

/** The last skip, shown above the list with an Undo action. */
interface SkipNotice {
  item: CurationItem;
  /** True once Undo has moved the item back to the queue. */
  restored: boolean;
  error: string | null;
}

export function QueuePage() {
  const queryClient = useQueryClient();
  const visible = useDocumentVisible();
  const [page, setPage] = useState(1);
  const [skipNotice, setSkipNotice] = useState<SkipNotice | null>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);

  const query = useQuery({
    queryKey: queryKeys.queue(page),
    queryFn: ({ signal }) =>
      apiGet<CurationPage>(`/queue${curationPageQuery(page, PAGE_SIZE)}`, { signal }),
    refetchInterval: visible ? POLL_INTERVAL_MS : false,
    placeholderData: keepPreviousData,
  });

  // Artist suggestions are shared by every card on the page.
  const artistsQuery = useQuery({
    queryKey: queryKeys.artistSuggestions,
    queryFn: ({ signal }) => apiGet<ArtistSuggestionsResponse>('/artists', { signal }),
    staleTime: 60_000,
  });

  // A decision can remove the last row on the final page; step back so the
  // admin never lands on a valid-but-empty page.
  useEffect(() => {
    if (query.data === undefined) return;
    const totalPages = Math.max(1, Math.ceil(query.data.total / query.data.pageSize));
    if (page > totalPages) setPage(totalPages);
  }, [page, query.data]);

  const handleDecided = useCallback(
    (item: CurationItem, outcome: CurationOutcome) => {
      removeCurationItem(queryClient, queryKeys.queueRoot, item.queueId);
      // A new decision replaces the notice: a skip offers Undo, an approval clears it.
      setSkipNotice(outcome === 'skipped' ? { item, restored: false, error: null } : null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.queueRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.approvedRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.skippedRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues });
      void queryClient.invalidateQueries({ queryKey: queryKeys.knownArtists });
      void queryClient.invalidateQueries({ queryKey: queryKeys.artistSuggestions });
      if (outcome === 'approved') {
        // A new known artist changes the spelling other cards' previews would use.
        void queryClient.invalidateQueries({ queryKey: queryKeys.previewRoot });
      }
    },
    [queryClient],
  );

  // Results are matched by queue id: a newer skip may have replaced the notice.
  const updateNotice = (queueId: number, patch: Partial<Omit<SkipNotice, 'item'>>): void => {
    setSkipNotice((current) =>
      current !== null && current.item.queueId === queueId ? { ...current, ...patch } : current,
    );
  };

  const undoMutation = useMutation({
    mutationFn: (queueId: number) => apiPost<{ item: CurationItem }>(`/unskip/${queueId}`),
    onMutate: (queueId) => updateNotice(queueId, { error: null }),
    onSuccess: (_result, queueId) => {
      updateNotice(queueId, { restored: true });
      void queryClient.invalidateQueries({ queryKey: queryKeys.queueRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.skippedRoot });
    },
    onError: (error, queueId) => updateNotice(queueId, { error: errorMessage(error) }),
  });

  const undoPending =
    skipNotice !== null &&
    undoMutation.isPending &&
    undoMutation.variables === skipNotice.item.queueId;

  // A successful Undo removes its own button; keep keyboard focus in the notice.
  const restored = skipNotice?.restored === true;
  useEffect(() => {
    if (!restored) return;
    const active = document.activeElement;
    if (active === null || active === document.body) dismissRef.current?.focus();
  }, [restored]);

  const data = query.data;

  return (
    <>
      <PageHeader
        title="Queue"
        description="Review new media, fix the artist and title, then approve the rename. Newest first."
      >
        <Badge tone="warning">
          {data === undefined ? 'Pending' : `${formatNumber(data.total)} pending`}
        </Badge>
      </PageHeader>

      {/* Always mounted: a live region must exist before its message changes to be announced. */}
      <div role="status">
        {skipNotice !== null && (
          <div className="card mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 p-3 sm:px-4">
            <p className="min-w-0 flex-1 text-sm text-slate-700 dark:text-slate-300">
              {skipNotice.restored ? 'Returned' : 'Skipped'} “
              <span className="break-all font-semibold text-slate-900 dark:text-slate-100">
                {skipNotice.item.unit.originalFilename}
              </span>
              ”{skipNotice.restored ? ' to the queue.' : '.'}
            </p>
            <div className="flex shrink-0 items-center gap-1">
              {!skipNotice.restored && (
                <button
                  type="button"
                  className="btn btn-neutral"
                  onClick={() => undoMutation.mutate(skipNotice.item.queueId)}
                  disabled={undoPending}
                >
                  {undoPending ? (
                    <>
                      <Spinner />
                      Undoing…
                    </>
                  ) : (
                    'Undo'
                  )}
                </button>
              )}
              <button
                ref={dismissRef}
                type="button"
                className="btn-icon"
                aria-label="Dismiss"
                onClick={() => setSkipNotice(null)}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="h-5 w-5"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            {skipNotice.error !== null && (
              <div className="w-full">
                <InlineError>Could not undo the skip: {skipNotice.error}</InlineError>
              </div>
            )}
          </div>
        )}
      </div>

      {query.isPending ? (
        <LoadingState label="Loading the review queue…" />
      ) : data === undefined ? (
        <ErrorState
          title="Could not load the queue"
          message={errorMessage(query.error)}
          onRetry={() => {
            void query.refetch();
          }}
        />
      ) : data.items.length === 0 ? (
        <EmptyState
          title="No pending items"
          description="New karaoke media appears here after the scanner finds it."
        />
      ) : (
        <>
          <ul className="space-y-3">
            {data.items.map((item) => (
              <li key={item.queueId}>
                <CurationCard
                  item={item}
                  onDecided={handleDecided}
                  artistSuggestions={artistsQuery.data?.artists ?? []}
                  artistSuggestMinChars={artistsQuery.data?.minChars ?? 3}
                />
              </li>
            ))}
          </ul>

          <Pagination
            page={page}
            pageSize={data.pageSize}
            total={data.total}
            onPageChange={setPage}
            disabled={query.isFetching}
          />
        </>
      )}
    </>
  );
}
