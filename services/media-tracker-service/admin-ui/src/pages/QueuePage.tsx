import { useCallback, useEffect, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiGet, curationPageQuery, errorMessage } from '../api';
import { Badge } from '../components/Badge';
import { CurationCard } from '../components/CurationCard';
import { PageHeader } from '../components/PageHeader';
import { Pagination } from '../components/Pagination';
import { EmptyState, ErrorState, LoadingState } from '../components/State';
import { formatNumber } from '../lib/format';
import { useDocumentVisible } from '../lib/hooks';
import { removeCurationItem } from '../lib/cache';
import { queryKeys } from '../queryKeys';
import type { ArtistSuggestionsResponse, CurationPage } from '../types';

const PAGE_SIZE = 100;
const POLL_INTERVAL_MS = 10_000;

export function QueuePage() {
  const queryClient = useQueryClient();
  const visible = useDocumentVisible();
  const [page, setPage] = useState(1);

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
    (queueId: number) => {
      removeCurationItem(queryClient, queryKeys.queueRoot, queueId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.queueRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.approvedRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues });
      void queryClient.invalidateQueries({ queryKey: queryKeys.knownArtists });
      void queryClient.invalidateQueries({ queryKey: queryKeys.artistSuggestions });
    },
    [queryClient],
  );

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
