import { formatDateTime } from '../lib/format';
import type { KnownArtist } from '../types';
import { Badge } from './Badge';

export function KnownArtistRow({
  artist,
  onRequestDelete,
}: {
  artist: KnownArtist;
  onRequestDelete: (artist: KnownArtist) => void;
}) {
  return (
    <li className="card flex flex-wrap items-center gap-3 p-3 sm:p-4">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
          {artist.displayArtist}
        </p>
        <p className="truncate font-mono text-xs text-slate-500 dark:text-slate-400">
          {artist.artistKey}
        </p>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          First approved {formatDateTime(artist.firstApprovedAt)}
        </p>
      </div>

      <div className="flex items-center gap-2">
        <Badge tone="info">
          {artist.approveCount} {artist.approveCount === 1 ? 'approval' : 'approvals'}
        </Badge>
        <button
          type="button"
          className="btn btn-neutral"
          onClick={() => onRequestDelete(artist)}
          aria-label={`Delete known artist ${artist.displayArtist}`}
        >
          Delete
        </button>
      </div>
    </li>
  );
}
