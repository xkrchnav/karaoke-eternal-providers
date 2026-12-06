import { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate } from 'react-router-dom';

import { ApiError, UNAUTHORIZED_EVENT, apiGet, apiPost, errorMessage } from './api';
import { ErrorState, FullPageLoading } from './components/State';
import { queryKeys } from './queryKeys';
import type { AdminUser, LoginResponse, OkResponse } from './types';

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous' | 'error';

interface AuthContextValue {
  user: AdminUser | null;
  status: AuthStatus;
  error: unknown;
  login: (username: string, password: string) => Promise<AdminUser>;
  logout: () => Promise<void>;
  isLoggingIn: boolean;
  isLoggingOut: boolean;
  retrySession: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Drops cached admin data without discarding the session marker itself. */
function clearAdminQueries(queryClient: ReturnType<typeof useQueryClient>): void {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] !== queryKeys.me[0],
  });
}

/**
 * Turns a global API 401 into "signed out" and navigates to the login screen.
 * Mounted inside both the router and the auth provider.
 */
function UnauthorizedWatcher() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  useEffect(() => {
    const onUnauthorized = (): void => {
      queryClient.setQueryData(queryKeys.me, null);
      clearAdminQueries(queryClient);
      navigate('/login', { replace: true });
    };

    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [navigate, queryClient]);

  return null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const session = useQuery({
    queryKey: queryKeys.me,
    queryFn: async ({ signal }) => {
      try {
        return await apiGet<AdminUser>('/me', { signal });
      } catch (error) {
        // A 401 already triggered the global sign-out watcher; report it as the
        // normal anonymous state instead of a retryable error.
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }
    },
    retry: false,
    staleTime: 60_000,
  });

  const loginMutation = useMutation({
    mutationFn: (credentials: { username: string; password: string }) =>
      apiPost<LoginResponse>('/login', credentials, { suppressAuthEvent: true }),
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.me, result.user);
      clearAdminQueries(queryClient);
    },
  });

  const logoutMutation = useMutation({
    mutationFn: () => apiPost<OkResponse>('/logout'),
    onSuccess: () => {
      queryClient.setQueryData(queryKeys.me, null);
      clearAdminQueries(queryClient);
      navigate('/login', { replace: true });
    },
  });

  const login = useCallback(
    async (username: string, password: string): Promise<AdminUser> => {
      const result = await loginMutation.mutateAsync({ username, password });
      return result.user;
    },
    [loginMutation],
  );

  const logout = useCallback(async (): Promise<void> => {
    await logoutMutation.mutateAsync();
  }, [logoutMutation]);

  const { refetch } = session;
  const retrySession = useCallback(() => {
    void refetch();
  }, [refetch]);

  const user = session.data ?? null;
  const status: AuthStatus = session.isPending
    ? 'loading'
    : user !== null
      ? 'authenticated'
      : session.isError
        ? 'error'
        : 'anonymous';

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      status,
      error: session.isError ? session.error : null,
      login,
      logout,
      isLoggingIn: loginMutation.isPending,
      isLoggingOut: logoutMutation.isPending,
      retrySession,
    }),
    [
      user,
      status,
      session.isError,
      session.error,
      login,
      logout,
      loginMutation.isPending,
      logoutMutation.isPending,
      retrySession,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      <UnauthorizedWatcher />
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}

/**
 * Route guard: a minimal loading state while `/me` resolves, a retryable error
 * for unreachable/disabled admin API, and a redirect to `/login` otherwise.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { status, error, retrySession } = useAuth();

  if (status === 'loading') {
    return <FullPageLoading label="Checking your session…" />;
  }

  if (status === 'error') {
    return (
      <div className="flex min-h-dvh items-center justify-center px-4 py-10">
        <ErrorState
          title="The media tracker is unavailable"
          message={errorMessage(error)}
          onRetry={retrySession}
        />
      </div>
    );
  }

  if (status === 'anonymous') {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
}
