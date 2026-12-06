import { useEffect, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';

import { errorMessage } from '../api';
import { useAuth } from '../auth';
import { formatDateTime } from '../lib/format';
import { BottomTabs } from './BottomTabs';
import { ConnectionBanner } from './ConnectionBanner';
import { ThemeToggle } from './ThemeToggle';
import { TopNav } from './TopNav';

export function Layout() {
  const { user, logout, isLoggingOut } = useAuth();
  const location = useLocation();
  const [logoutError, setLogoutError] = useState<string | null>(null);
  // UNSAFE_ANONYMOUS mode: there is no session to end, so no Logout affordance.
  const anonymous = user?.anonymous === true;

  useEffect(() => {
    setLogoutError(null);
  }, [location.pathname]);

  const handleLogout = (): void => {
    if (isLoggingOut) return;
    setLogoutError(null);
    void logout().catch((error: unknown) => setLogoutError(errorMessage(error)));
  };

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-3 py-2 sm:px-4">
          <Link
            to="/queue"
            className="flex min-w-0 items-center gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
          >
            <span
              aria-hidden="true"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-sky-600 text-xs font-black tracking-tight text-white"
            >
              KE
            </span>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold leading-5 text-slate-900 dark:text-slate-50">
                Karaoke Eternal Media Tracker
              </span>
              <span className="block text-[11px] leading-4 text-slate-500 dark:text-slate-400">
                Admin curation
              </span>
            </span>
          </Link>

          <div className="ml-auto flex items-center gap-1">
            <TopNav onLogout={anonymous ? undefined : handleLogout} loggingOut={isLoggingOut} />
            <span
              className="ml-1 hidden max-w-36 truncate text-xs text-slate-500 dark:text-slate-400 lg:block"
              title={
                user === null
                  ? undefined
                  : anonymous
                    ? 'UNSAFE_ANONYMOUS is enabled: no login required'
                    : `Signed in as ${user.username} · session expires ${formatDateTime(user.expiresAt)}`
              }
            >
              {user?.username}
            </span>
            <ThemeToggle />
          </div>
        </div>

        <ConnectionBanner />

        {logoutError !== null && !anonymous && (
          <div
            role="alert"
            className="border-t border-rose-200 bg-rose-50 px-4 py-1.5 text-center text-xs font-medium text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200"
          >
            Could not sign out: {logoutError}{' '}
            <button
              type="button"
              onClick={handleLogout}
              className="min-h-11 rounded px-1 font-semibold underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            >
              Retry
            </button>
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 px-3 pb-28 pt-4 sm:px-4 md:pb-10">
        <Outlet />
      </main>

      <BottomTabs onLogout={anonymous ? undefined : handleLogout} loggingOut={isLoggingOut} />
    </div>
  );
}
