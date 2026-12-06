/**
 * Small "×" button that clears one text input.
 *
 * It is absolutely positioned by the caller (inside a `relative` wrapper) so it
 * sits at the right edge of the input without shifting the layout. The label is
 * exposed to assistive technology; the icon itself is decorative.
 */
export function InputClearButton({
  label,
  onClear,
  disabled = false,
}: {
  label: string;
  onClear: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClear}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 disabled:cursor-not-allowed disabled:opacity-60 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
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
  );
}
