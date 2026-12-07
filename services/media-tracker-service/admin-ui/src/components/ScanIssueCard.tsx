import { formatDateTime, formatRelativeTime } from '../lib/format';
import type { ScanIssue } from '../types';
import { Badge } from './Badge';

/**
 * A scanner-reported issue. It is not tied to a tracked unit and clears on the
 * next complete scan, which "Rescan library" in the page header can start.
 */
export function ScanIssueCard({ issue }: { issue: ScanIssue }) {
  return (
    <li className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={issue.kind === 'conflict' ? 'danger' : 'warning'}>
          {issue.kind === 'conflict' ? 'Conflict' : 'Incomplete'}
        </Badge>
        <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">
          Detected{' '}
          <time dateTime={issue.detectedAt} title={formatDateTime(issue.detectedAt)}>
            {formatRelativeTime(issue.detectedAt)}
          </time>
        </span>
      </div>

      <p className="mt-3 text-sm text-slate-800 dark:text-slate-200">{issue.detail}</p>

      <ul className="mt-2 space-y-1">
        {issue.relPaths.map((relPath) => (
          <li
            key={relPath}
            className="break-all rounded bg-slate-50 px-2 py-1 font-mono text-xs text-slate-600 dark:bg-slate-950/50 dark:text-slate-300"
          >
            {relPath}
          </li>
        ))}
      </ul>

      <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
        Scanner issues are not tied to a tracked unit and clear on a future complete scan.
      </p>
    </li>
  );
}
