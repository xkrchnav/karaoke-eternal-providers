import { QueryClient } from '@tanstack/react-query';

/**
 * Shared query client.
 *
 * Five seconds of staleness keeps tab switches from refetching while still
 * letting polling and mutation invalidation pick up admin changes quickly.
 * One retry smooths over a transient network blip without hiding a tracker that
 * is actually down; the shell shows a reconnecting banner in that case.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
    },
    mutations: {
      retry: 0,
    },
  },
});
