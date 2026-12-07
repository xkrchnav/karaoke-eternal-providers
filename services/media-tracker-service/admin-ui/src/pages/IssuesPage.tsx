import { useQuery } from '@tanstack/react-query';

import { apiGet, errorMessage } from '../api';
import { Badge } from '../components/Badge';
import { IssueUnitCard } from '../components/IssueUnitCard';
import { PageHeader } from '../components/PageHeader';
import { RescanLibraryButton } from '../components/RescanLibraryButton';
import { ScanIssueCard } from '../components/ScanIssueCard';
import { EmptyState, ErrorState, LoadingState } from '../components/State';
import { formatNumber } from '../lib/format';
import { useDocumentVisible } from '../lib/hooks';
import { queryKeys } from '../queryKeys';
import type { IssuesResponse } from '../types';

const POLL_INTERVAL_MS = 10_000;

export function IssuesPage() {
  const visible = useDocumentVisible();

  const query = useQuery({
    queryKey: queryKeys.issues,
    queryFn: ({ signal }) => apiGet<IssuesResponse>('/issues', { signal }),
    refetchInterval: visible ? POLL_INTERVAL_MS : false,
  });

  const data = query.data;
  const totalIssues = data === undefined ? 0 : data.units.length + data.issues.length;

  return (
    <>
      <PageHeader
        title="Issues"
        description="Conflicted or incomplete units and scanner findings. Fix the files, then rescan the library."
      >
        <Badge tone={totalIssues > 0 ? 'warning' : 'neutral'}>
          {data === undefined ? 'Scan status' : `${formatNumber(totalIssues)} open`}
        </Badge>
        <RescanLibraryButton />
      </PageHeader>

      {query.isPending ? (
        <LoadingState label="Loading issues…" />
      ) : data === undefined ? (
        <ErrorState
          title="Could not load issues"
          message={errorMessage(query.error)}
          onRetry={() => {
            void query.refetch();
          }}
        />
      ) : data.units.length === 0 && data.issues.length === 0 ? (
        <EmptyState
          title="No issues"
          description="Every tracked unit is complete and unambiguous. Nothing needs attention."
        />
      ) : (
        <div className="space-y-8">
          <section aria-labelledby="issue-units-heading">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2
                id="issue-units-heading"
                className="text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                Units needing attention
              </h2>
              <Badge tone={data.units.length > 0 ? 'warning' : 'success'}>
                {formatNumber(data.units.length)}
              </Badge>
            </div>
            {data.units.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400">
                No tracked units are conflicted or incomplete.
              </p>
            ) : (
              <ul className="space-y-3">
                {data.units.map((unit) => (
                  <IssueUnitCard key={unit.id} unit={unit} />
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="scanner-issues-heading">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2
                id="scanner-issues-heading"
                className="text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                Scanner issues
              </h2>
              <Badge tone={data.issues.length > 0 ? 'warning' : 'success'}>
                {formatNumber(data.issues.length)}
              </Badge>
            </div>
            {data.issues.length === 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400">
                The last scan reported no ambiguous or incomplete files.
              </p>
            ) : (
              <ul className="space-y-3">
                {data.issues.map((issue) => (
                  <ScanIssueCard key={issue.id} issue={issue} />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </>
  );
}
