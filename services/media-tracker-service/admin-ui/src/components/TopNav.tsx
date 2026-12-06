import { NavLink } from 'react-router-dom';

import { NAV_ITEMS } from './navItems';

export function TopNav({
  onLogout,
  loggingOut,
}: {
  /** Omitted in UNSAFE_ANONYMOUS mode, where there is no session to end. */
  onLogout?: () => void;
  loggingOut: boolean;
}) {
  return (
    <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
      {NAV_ITEMS.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          className={({ isActive }) =>
            `inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${
              isActive
                ? 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
            }`
          }
        >
          {item.label}
        </NavLink>
      ))}
      {onLogout !== undefined && (
        <button
          type="button"
          onClick={onLogout}
          disabled={loggingOut}
          className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium text-rose-600 transition-colors hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:cursor-not-allowed disabled:opacity-60 dark:text-rose-400 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
        >
          {loggingOut ? 'Signing out…' : 'Logout'}
        </button>
      )}
    </nav>
  );
}
