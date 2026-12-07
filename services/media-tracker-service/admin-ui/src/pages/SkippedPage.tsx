import { useCallback, useEffect, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiGet, curationPageQuery, errorMessage } from '../api';
import { Badge } from '../components/Badge';
import { PageHeader } from '../components/PageHeader';
import { Pagination } from '../components/Pagination';
import { SkippedRow } from '../components/SkippedRow';
import { EmptyState, ErrorState, LoadingState } from '../components/State';
import { removeCurationItem } from '../lib/cache';
import { formatNumber } from '../lib/format';
import { useDebouncedValue } from '../lib/hooks';
import { queryKeys } from '../queryKeys';
import type { CurationPage } from '../types';

const PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 300;

export function SkippedPage() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const debouncedSearch = useDebouncedValue(search, SEARCH_DEBOUNCE_MS);
  const searchTerm = debouncedSearch.trim();

  const query = useQuery({
    queryKey: queryKeys.skipped(page, searchTerm),
    queryFn: ({ signal }) =>
      apiGet<CurationPage>(`/skipped${curationPageQuery(page, PAGE_SIZE, searchTerm)}`, {
        signal,
      }),
    placeholderData: keepPreviousData,
  });

  // Returning every row on the last page to the queue can leave the current
  // page out of range; step back so the list never shows an empty page.
  useEffect(() => {
    if (query.data === undefined) return;
    const totalPages = Math.max(1, Math.ceil(query.data.total / query.data.pageSize));
    if (page > totalPages) setPage(totalPages);
  }, [page, query.data]);

  const changeSearch = (next: string): void => {
    setSearch(next);
    setPage(1);
  };

  const handleReturned = useCallback(
    (queueId: number) => {
      removeCurationItem(queryClient, queryKeys.skippedRoot, queueId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.skippedRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.queueRoot });
    },
    [queryClient],
  );

  const data = query.data;
  const hasSearch = searchTerm !== '';

  return (
    <>
      <PageHeader
        title="Skipped"
        description="Media you chose to leave untouched, newest first. Return an item to the queue to review it again."
      >
        <Badge tone="neutral">
          {data === undefined ? 'Skipped' : `${formatNumber(data.total)} skipped`}
        </Badge>
      </PageHeader>

      <div className="mb-4">
        <label htmlFor="skipped-search" className="sr-only">
          Search skipped media
        </label>
        <div className="relative w-full sm:max-w-sm">
          <input
            id="skipped-search"
            type="search"
            className="text-input pr-12"
            placeholder="Search artist, title or filename"
            value={search}
            onChange={(event) => changeSearch(event.target.value)}
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
          />
          {search !== '' && (
            <button
              type="button"
              onClick={() => changeSearch('')}
              aria-label="Clear search"
              className="btn-icon absolute right-0.5 top-1/2 -translate-y-1/2"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                className="h-4 w-4"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {query.isPending ? (
        <LoadingState label="Loading skipped media…" />
      ) : data === undefined ? (
        <ErrorState
          title="Could not load skipped media"
          message={errorMessage(query.error)}
          onRetry={() => {
            void query.refetch();
          }}
        />
      ) : data.items.length === 0 ? (
        <EmptyState
          title={hasSearch ? 'No matches' : 'No skipped items'}
          description={
            hasSearch
              ? `Nothing matches “${searchTerm}”. Try a different artist, title or filename.`
              : 'Items you skip in the queue are listed here, so you can return them for review later.'
          }
        >
          {hasSearch && (
            <button type="button" className="btn btn-neutral" onClick={() => changeSearch('')}>
              Clear search
            </button>
          )}
        </EmptyState>
      ) : (
        <>
          <ul className="space-y-3">
            {data.items.map((item) => (
              <SkippedRow key={item.queueId} item={item} onReturned={handleReturned} />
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
