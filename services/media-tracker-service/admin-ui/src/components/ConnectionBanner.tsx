import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../api';
import { useOnlineStatus } from '../lib/hooks';

/**
 * A failing query only deserves the "reconnecting" banner when the tracker is
 * unreachable (network failure or a 5xx). Validation/auth errors are shown in
 * place by the page or handled by the global 401 redirect.
 */
function hasConnectionFailure(queryClient: ReturnType<typeof useQueryClient>): boolean {
  return queryClient
    .getQueryCache()
    .getAll()
    .some((query) => {
      if (query.getObserversCount() === 0) return false;
      if (query.state.status !== 'error') return false;
      const error = query.state.error;
      if (error instanceof ApiError) return error.status === 0 || error.status >= 500;
      return true;
    });
}

/**
 * Shell-wide connectivity state. Cached query data stays rendered by every
 * page; this banner explains why it may be stale and disappears automatically
 * once a refetch succeeds.
 */
export function ConnectionBanner() {
  const queryClient = useQueryClient();
  const online = useOnlineStatus();
  const [failing, setFailing] = useState(false);

  useEffect(() => {
    const cache = queryClient.getQueryCache();
    const update = (): void => setFailing(hasConnectionFailure(queryClient));
    update();
    return cache.subscribe(update);
  }, [queryClient]);

  if (online && !failing) return null;

  return (
    <div
      role="status"
      className="border-t border-amber-200 bg-amber-50 px-4 py-1.5 text-center text-xs font-medium text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
    >
      <span
        aria-hidden="true"
        className="mr-1.5 inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500 align-middle"
      />
      {online
        ? 'Reconnecting… showing cached data.'
        : 'You are offline — showing cached data. Polling resumes when the connection returns.'}
    </div>
  );
}
