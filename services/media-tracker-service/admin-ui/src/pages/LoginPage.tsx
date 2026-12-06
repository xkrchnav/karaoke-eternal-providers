import { useState } from 'react';
import type { FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';

import { errorMessage } from '../api';
import { useAuth } from '../auth';
import { ErrorState, FullPageLoading } from '../components/State';
import { ThemeToggle } from '../components/ThemeToggle';

export function LoginPage() {
  const { status, user, login, isLoggingIn, error, retrySession } = useAuth();
  const navigate = useNavigate();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  if (status === 'loading') {
    return <FullPageLoading label="Checking your session…" />;
  }

  if (user !== null) {
    return <Navigate to="/queue" replace />;
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (isLoggingIn) return;

    const nextUsername = username.trim();
    if (nextUsername === '' || password === '') {
      setFormError('Enter your username and password.');
      return;
    }

    setFormError(null);
    try {
      await login(nextUsername, password);
      navigate('/queue', { replace: true });
    } catch (loginError) {
      setPassword('');
      setFormError(errorMessage(loginError));
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="absolute right-3 top-3">
        <ThemeToggle />
      </div>

      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <span
            aria-hidden="true"
            className="mx-auto grid h-12 w-12 place-items-center rounded-xl bg-sky-600 text-xs font-black tracking-tight text-white"
          >
            KE
          </span>
          <h1 className="mt-3 text-xl font-bold text-slate-900 dark:text-slate-50">
            Karaoke Eternal Media Tracker
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">Admin curation</p>
        </div>

        {status === 'error' ? (
          <ErrorState
            title="Cannot reach the media tracker"
            message={errorMessage(error)}
            onRetry={retrySession}
          />
        ) : (
          <div className="card p-5 sm:p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Sign in</h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Use the admin credentials configured for this tracker.
            </p>

            <form onSubmit={handleSubmit} className="mt-4 space-y-4" noValidate>
              <label className="block">
                <span className="field-label">Username</span>
                <input
                  type="text"
                  className="text-input"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={200}
                  autoFocus
                  disabled={isLoggingIn}
                />
              </label>

              <label className="block">
                <span className="field-label">Password</span>
                <input
                  type="password"
                  className="text-input"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="current-password"
                  maxLength={1024}
                  disabled={isLoggingIn}
                />
              </label>

              {formError !== null && (
                <p
                  role="alert"
                  className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200"
                >
                  {formError}
                </p>
              )}

              <button type="submit" className="btn btn-primary w-full" disabled={isLoggingIn}>
                {isLoggingIn ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
          </div>
        )}

        <p className="mt-4 text-center text-xs text-slate-500 dark:text-slate-400">
          Admin access only. The public provider feed is unaffected by this screen.
        </p>
      </div>
    </div>
  );
}
