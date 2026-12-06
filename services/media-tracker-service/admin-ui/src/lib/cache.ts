import type { QueryClient } from '@tanstack/react-query';

import type { CurationPage } from '../types';

/**
 * Removes an item from every cached page of a curation list so approve/skip/
 * reopen disappears immediately; the caller still invalidates for a canonical
 * refetch from the server.
 */
export function removeCurationItem(
  queryClient: QueryClient,
  rootKey: readonly unknown[],
  queueId: number,
): void {
  queryClient.setQueriesData<CurationPage>({ queryKey: rootKey }, (current) => {
    if (current === undefined) return undefined;
    if (!current.items.some((item) => item.queueId === queueId)) return current;
    return {
      ...current,
      items: current.items.filter((item) => item.queueId !== queueId),
      total: Math.max(0, current.total - 1),
    };
  });
}
