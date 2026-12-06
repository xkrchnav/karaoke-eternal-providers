export interface PaginationProps {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  disabled?: boolean;
}

export function Pagination({ page, pageSize, total, onPageChange, disabled = false }: PaginationProps) {
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  const canGoPrevious = page > 1;
  const canGoNext = page < totalPages;

  return (
    <nav
      aria-label="Pagination"
      className="mt-4 flex flex-col gap-3 border-t border-slate-200 pt-4 text-sm dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Page <span className="font-semibold text-slate-700 dark:text-slate-200">{page}</span> of{' '}
        {totalPages} · {total} {total === 1 ? 'item' : 'items'}
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          className="btn btn-neutral flex-1 sm:flex-none"
          onClick={() => onPageChange(page - 1)}
          disabled={disabled || !canGoPrevious}
        >
          Previous
        </button>
        <button
          type="button"
          className="btn btn-neutral flex-1 sm:flex-none"
          onClick={() => onPageChange(page + 1)}
          disabled={disabled || !canGoNext}
        >
          Next
        </button>
      </div>
    </nav>
  );
}
