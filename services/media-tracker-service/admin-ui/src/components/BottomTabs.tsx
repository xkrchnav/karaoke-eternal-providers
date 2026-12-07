import { NavLink } from 'react-router-dom';

import { NAV_ITEMS } from './navItems';

export function BottomTabs({
  onLogout,
  loggingOut,
}: {
  /** Omitted in UNSAFE_ANONYMOUS mode, where there is no session to end. */
  onLogout?: () => void;
  loggingOut: boolean;
}) {
  return (
    <nav
      aria-label="Primary"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur dark:border-slate-800 dark:bg-slate-950/95 md:hidden"
    >
      <div className={`mx-auto grid max-w-lg ${onLogout === undefined ? 'grid-cols-5' : 'grid-cols-6'}`}>
        {NAV_ITEMS.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              `flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium leading-4 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-500 ${
                isActive
                  ? 'bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100'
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
            className="flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium leading-4 text-rose-600 transition-colors hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-500 disabled:cursor-not-allowed disabled:opacity-60 dark:text-rose-400 dark:hover:bg-rose-950/40 dark:hover:text-rose-300"
          >
            {loggingOut ? 'Signing out…' : 'Logout'}
          </button>
        )}
      </div>
    </nav>
  );
}
