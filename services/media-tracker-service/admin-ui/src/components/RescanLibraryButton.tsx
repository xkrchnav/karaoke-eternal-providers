import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { ApiError, apiGet, apiPost, errorMessage } from '../api';
import { formatDateTime, formatNumber, formatRelativeTime } from '../lib/format';
import { useDocumentVisible } from '../lib/hooks';
import { queryKeys } from '../queryKeys';
import type { RescanTriggerResult, ScanRunRecord, ServiceStatus } from '../types';
import { InlineError } from './State';
import { Spinner } from './Spinner';

const SCAN_POLL_INTERVAL_MS = 2_000;

/** For example "Last scan finished 2 minutes ago · 3 new · 1 issue". */
function scanSummary(scan: ScanRunRecord): string {
  const finishedAt = Date.parse(scan.finishedAt);
  // A browser clock slightly behind the server must not report "in 3 seconds".
  const now = Number.isNaN(finishedAt) ? Date.now() : Math.max(Date.now(), finishedAt);
  const issues = scan.conflicts + scan.incompletes;
  return [
    `Last scan finished ${formatRelativeTime(scan.finishedAt, now)}`,
    `${formatNumber(scan.newUnits)} new`,
    `${formatNumber(issues)} ${issues === 1 ? 'issue' : 'issues'}`,
  ].join(' · ');
}

/**
 * Starts a full library scan and reports how the last one went.
 *
 * `/status` is polled every two seconds only while a scan runs. A new
 * `lastScan` (it is only set when a scan finishes) refreshes the issues and the
 * review queue. A 409 means another scan is already running; the control then
 * follows that scan instead of reporting an error.
 */
export function RescanLibraryButton() {
  const queryClient = useQueryClient();
  const visible = useDocumentVisible();
  const summaryId = useId();
  const [notice, setNotice] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const seenScanIdRef = useRef<number | null | undefined>(undefined);

  const statusQuery = useQuery({
    queryKey: queryKeys.status,
    queryFn: ({ signal }) => apiGet<ServiceStatus>('/status', { signal }),
    refetchInterval: (query) =>
      visible && query.state.data?.scanning === true ? SCAN_POLL_INTERVAL_MS : false,
  });

  // Show the scan as running at once; the refetch and polling then follow it.
  const followScan = (): void => {
    queryClient.setQueryData<ServiceStatus>(queryKeys.status, (current) =>
      current === undefined ? current : { ...current, scanning: true },
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.status });
  };

  const rescanMutation = useMutation({
    mutationFn: () => apiPost<RescanTriggerResult>('/rescan'),
    onMutate: () => {
      setNotice(null);
      setRequestError(null);
    },
    onSuccess: () => followScan(),
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        setNotice('A scan is already running.');
        followScan();
        return;
      }
      setRequestError(errorMessage(error));
    },
  });

  const status = statusQuery.data;
  const hasStatus = status !== undefined;
  const lastScan = status?.lastScan ?? null;
  const lastScanId = lastScan?.id ?? null;

  useEffect(() => {
    if (!hasStatus) return;
    const previous = seenScanIdRef.current;
    seenScanIdRef.current = lastScanId;
    if (previous === undefined || previous === lastScanId) return;

    setNotice(null);
    void queryClient.invalidateQueries({ queryKey: queryKeys.issues });
    void queryClient.invalidateQueries({ queryKey: queryKeys.queueRoot });
  }, [hasStatus, lastScanId, queryClient]);

  const scanning = rescanMutation.isPending || status?.scanning === true;

  let summary: string;
  if (scanning) {
    summary = notice ?? 'Scanning the library…';
  } else if (status === undefined) {
    summary = statusQuery.isError
      ? `Scan status unavailable: ${errorMessage(statusQuery.error)}`
      : 'Loading scan status…';
  } else if (lastScan === null) {
    summary = 'No scan has finished yet.';
  } else {
    summary = scanSummary(lastScan);
  }

  return (
    <div className="flex w-full flex-col gap-1.5 sm:w-auto sm:max-w-md">
      {/* Reading order is button then summary; wider screens show the summary on its left. */}
      <div className="flex flex-col gap-1.5 sm:flex-row-reverse sm:items-center sm:gap-3">
        <button
          type="button"
          className="btn btn-neutral w-full sm:w-auto sm:shrink-0"
          onClick={() => rescanMutation.mutate()}
          disabled={scanning}
          aria-describedby={summaryId}
        >
          {scanning ? (
            <>
              <Spinner />
              Scanning…
            </>
          ) : (
            'Rescan library'
          )}
        </button>
        <p
          id={summaryId}
          role="status"
          className="text-xs text-slate-500 dark:text-slate-400 sm:max-w-56 sm:text-right"
          title={!scanning && lastScan !== null ? formatDateTime(lastScan.finishedAt) : undefined}
        >
          {summary}
        </p>
      </div>
      {!scanning && lastScan !== null && lastScan.error !== null && (
        <InlineError>The last scan failed: {lastScan.error}</InlineError>
      )}
      {requestError !== null && <InlineError>Could not start a scan: {requestError}</InlineError>}
    </div>
  );
}
