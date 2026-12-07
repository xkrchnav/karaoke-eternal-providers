/**
 * Typed fetch wrapper for the admin API.
 *
 * Everything lives under `{BASE_URL}api` (i.e. `/admin/api` in production and
 * through the Vite proxy in development). Cookies are always included and every
 * mutation carries `X-Requested-With: XMLHttpRequest` for the server's CSRF
 * check. A 401 on a protected endpoint dispatches `UNAUTHORIZED_EVENT`, which
 * `auth.tsx` turns into a redirect to `/login`.
 */

const API_BASE = `${import.meta.env.BASE_URL.replace(/\/+$/, '')}/api`;

export const UNAUTHORIZED_EVENT = 'tracker:unauthorized';

/** Error thrown for non-2xx responses and for network failures (`status` 0). */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface ApiRequestOptions {
  /** Allows React Query to cancel the request when a query is superseded. */
  signal?: AbortSignal;
  /**
   * Skip the global 401 redirect. Used only by `/login`, where a 401 means bad
   * credentials and must stay an inline form error. Every other 401, including
   * the `/me` session probe, clears auth state and navigates to the login page.
   */
  suppressAuthEvent?: boolean;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return 'Something went wrong. Please try again.';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readErrorMessage(response: Response): Promise<string> {
  let text = '';
  try {
    text = (await response.text()).trim();
  } catch {
    // The body could not be read; fall back to a status message below.
  }

  if (text !== '') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && typeof parsed.error === 'string' && parsed.error.trim() !== '') {
        return parsed.error;
      }
    } catch {
      // Plain-text errors (for example an admin-disabled 503) are valid too.
    }
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  }

  return `The media tracker responded with status ${response.status}.`;
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (text.trim() === '') {
    // No endpoint currently returns 204, but treating an empty 2xx as "no data"
    // keeps the wrapper tolerant of one being added later.
    return undefined as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(response.status, 'The media tracker returned an unreadable response.');
  }
}

async function request<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: unknown,
  options: ApiRequestOptions,
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const init: RequestInit = {
    method,
    credentials: 'include',
    headers,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (method !== 'GET') {
    headers['X-Requested-With'] = 'XMLHttpRequest';
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, init);
  } catch (error) {
    // Preserve aborts so React Query can ignore a cancelled request.
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'Network error: could not reach the media tracker.');
  }

  if (!response.ok) {
    const message = await readErrorMessage(response);
    if (response.status === 401 && options.suppressAuthEvent !== true) {
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    }
    throw new ApiError(response.status, message);
  }

  return readJson<T>(response);
}

export function apiGet<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  return request<T>('GET', path, undefined, options);
}

export function apiPost<T>(
  path: string,
  body?: unknown,
  options: ApiRequestOptions = {},
): Promise<T> {
  return request<T>('POST', path, body, options);
}

export function apiDelete<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  return request<T>('DELETE', path, undefined, options);
}

/** Builds the `page`/`pageSize`/`search` query string used by the curation lists. */
export function curationPageQuery(page: number, pageSize: number, search = ''): string {
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
  });
  const term = search.trim();
  if (term !== '') params.set('search', term);
  return `?${params.toString()}`;
}

/** Builds the `artist`/`title` query string of `GET /preview/:queueId`. */
export function renamePreviewQuery(artist: string, title: string): string {
  return `?${new URLSearchParams({ artist, title }).toString()}`;
}
