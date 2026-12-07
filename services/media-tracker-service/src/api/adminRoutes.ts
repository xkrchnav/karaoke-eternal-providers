/**
 * Admin API routes, mounted at `/admin/api`.
 *
 * Auth model:
 * - `POST /login` verifies the single admin account and sets an HttpOnly,
 *   SameSite=Strict session cookie (Secure when configured for TLS) scoped to
 *   `/admin/api`, so the browser does not send it to other paths of the host.
 * - Every other route except `logout` requires a valid session; `logout`
 *   revokes the session server-side, so a copied token stops working too.
 * - Every mutating request (POST/DELETE) must carry
 *   `X-Requested-With: XMLHttpRequest` in addition to SameSite=Strict.
 * - When no password hash is configured every `/admin/*` route answers 503;
 *   the scanner and the provider feed are unaffected.
 * - With `UNSAFE_ANONYMOUS=true` every route acts as the synthetic `anonymous`
 *   admin: no login or session cookie is required and configured credentials are
 *   ignored. Mutations still require the CSRF header.
 */

import { Router } from 'express';
import type { Request, RequestHandler, Response, Router as ExpressRouter } from 'express';

import { readCookie } from '../auth/authService.js';
import type { AuthService, LoginResult } from '../auth/authService.js';
import type { CurationService } from '../curation/curationService.js';
import { AppError, badRequest, notFound, unauthorized } from '../errors.js';
import { readRenameLimit } from './routes.js';
import type {
  AdminMe,
  AdminSession,
  ArtistSuggestionsResponse,
  Config,
  CurationDecision,
  CurationListQuery,
  MediaTrackerService,
  TrackerRepository,
} from '../types.js';

export interface AdminRoutesOptions {
  config: Config;
  auth: AuthService;
  curation: CurationService;
  tracker: MediaTrackerService;
  repository: TrackerRepository;
}

const MAX_PAGE_SIZE = 200;
const MAX_SEARCH_LENGTH = 200;
const MAX_NAME_LENGTH = 200;
const MAX_USERNAME_LENGTH = 200;
const MAX_PASSWORD_LENGTH = 1_024;

/** The session cookie is only sent to the admin API, never to other paths of the host. */
export const SESSION_COOKIE_PATH = '/admin/api';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a bounded, trimmed string from a JSON body. */
function readBodyString(body: unknown, field: string, maxLength: number): string {
  if (!isRecord(body)) throw badRequest('request body must be a JSON object');
  const value = body[field];
  if (typeof value !== 'string') throw badRequest(`"${field}" must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw badRequest(`"${field}" is required`);
  if (trimmed.length > maxLength) throw badRequest(`"${field}" must be at most ${maxLength} characters`);
  return trimmed;
}

/** Reads a bounded string from a JSON body without trimming it (passwords). */
function readRawBodyString(body: unknown, field: string, maxLength: number): string {
  if (!isRecord(body)) throw badRequest('request body must be a JSON object');
  const value = body[field];
  if (typeof value !== 'string') throw badRequest(`"${field}" must be a string`);
  if (value.length === 0) throw badRequest(`"${field}" is required`);
  if (value.length > maxLength) throw badRequest(`"${field}" must be at most ${maxLength} characters`);
  return value;
}

/** Reads a positive integer route parameter (`:queueId`, `:trackedMediaId`). */
function readIdParameter(request: Request, name: string): number {
  const raw = request.params[name];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw badRequest(`"${name}" must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw badRequest(`"${name}" must be a positive integer`);
  }
  return value;
}

/** Reads the optional `page`, `pageSize` and `search` query parameters. */
function readListQuery(request: Request): CurationListQuery {
  const query: CurationListQuery = {};

  for (const [name, max] of [
    ['page', 1_000_000],
    ['pageSize', MAX_PAGE_SIZE],
  ] as const) {
    const raw = request.query[name];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
      throw badRequest(`"${name}" must be a positive integer`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      throw badRequest(`"${name}" must be an integer between 1 and ${max}`);
    }
    if (name === 'page') query.page = value;
    else query.pageSize = value;
  }

  const search = request.query['search'];
  if (search !== undefined) {
    if (typeof search !== 'string') throw badRequest('"search" must be a single string value');
    const trimmed = search.trim();
    if (trimmed.length > MAX_SEARCH_LENGTH) {
      throw badRequest(`"search" must be at most ${MAX_SEARCH_LENGTH} characters`);
    }
    if (trimmed !== '') query.search = trimmed;
  }

  return query;
}

/** Reads a required, bounded, trimmed query parameter. */
function readQueryString(request: Request, name: string, maxLength: number): string {
  const raw = request.query[name];
  if (typeof raw !== 'string') throw badRequest(`"${name}" must be a single string value`);
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw badRequest(`"${name}" is required`);
  if (trimmed.length > maxLength) throw badRequest(`"${name}" must be at most ${maxLength} characters`);
  return trimmed;
}

function readSession(res: Response): AdminSession {
  const session = res.locals['adminSession'] as AdminSession | undefined;
  if (session === undefined) throw unauthorized();
  return session;
}

/** Wire shape of the current session for the SPA. */
function adminMe(session: AdminSession, anonymous: boolean): AdminMe {
  return {
    username: session.username,
    expiresAt: new Date(session.expiresAt * 1000).toISOString(),
    anonymous,
  };
}

/**
 * Builds the admin API router. The caller mounts it at `/admin/api` and decides
 * how to answer `/admin/*` when the UI is disabled.
 */
export function createAdminRoutes(options: AdminRoutesOptions): ExpressRouter {
  const { config, auth, curation, tracker } = options;
  const router = Router();

  /** 503 for every admin route when no admin account is configured. */
  const requireConfigured: RequestHandler = (_request, response, next) => {
    if (!auth.configured) {
      response.status(503).json({
        error:
          'the admin UI is disabled: set TRACKER_ADMIN_PASSWORD_HASH and TRACKER_SESSION_SECRET, ' +
          'or set UNSAFE_ANONYMOUS=true to run it without a login (unsafe), then restart the tracker. ' +
          'The scanner and provider feed keep working without it.',
      });
      return;
    }
    next();
  };

  /** CSRF defense-in-depth: SameSite=Strict plus an explicit header on mutations. */
  const requireCsrf: RequestHandler = (request, _response, next) => {
    const mutating = request.method === 'POST' || request.method === 'DELETE' || request.method === 'PUT' || request.method === 'PATCH';
    if (!mutating) {
      next();
      return;
    }
    if (request.get('x-requested-with') !== 'XMLHttpRequest') {
      throw new AppError(403, 'missing X-Requested-With: XMLHttpRequest header');
    }
    next();
  };

  const setSessionCookie = (response: Response, issued: LoginResult): void => {
    response.cookie(config.sessionCookieName, issued.token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.secureCookies,
      maxAge: Math.max(0, issued.session.expiresAt * 1000 - Date.now()),
      path: SESSION_COOKIE_PATH,
    });
  };

  /** Requires a valid session and slides the cookie forward on activity. */
  const requireSession: RequestHandler = (request, response, next) => {
    if (auth.anonymous) {
      // UNSAFE_ANONYMOUS: every request is the anonymous admin; no cookie is
      // read, issued or refreshed.
      response.locals['adminSession'] = auth.anonymousSession();
      next();
      return;
    }

    const token = readCookie(request.headers.cookie, auth.cookieName);
    const session = auth.verifySession(token);
    if (session === null) {
      response.status(401).json({ error: 'authentication required' });
      return;
    }

    response.locals['adminSession'] = session;
    if (auth.shouldRefresh(session)) {
      const refreshed = auth.refreshSession(session);
      if (refreshed !== null) setSessionCookie(response, refreshed);
    }
    next();
  };

  router.use(requireConfigured);
  router.use(requireCsrf);

  // --- Auth ----------------------------------------------------------------

  router.post('/login', async (request, response) => {
    if (auth.anonymous) {
      // No credentials are checked in anonymous mode; answering 200 keeps a
      // stale SPA build from getting stuck on the login screen.
      response.status(200).json({ user: adminMe(auth.anonymousSession(), true) });
      return;
    }

    const username = readBodyString(request.body, 'username', MAX_USERNAME_LENGTH);
    const password = readRawBodyString(request.body, 'password', MAX_PASSWORD_LENGTH);

    const result = await auth.login(username, password);
    if (result === null) {
      throw unauthorized('invalid username or password');
    }

    setSessionCookie(response, result);
    response.status(200).json({ user: adminMe(result.session, false) });
  });

  router.post('/logout', (request, response) => {
    if (!auth.anonymous) {
      const session = auth.verifySession(readCookie(request.headers.cookie, auth.cookieName));
      auth.revokeSession(session?.sessionId ?? null);
    }
    response.clearCookie(config.sessionCookieName, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.secureCookies,
      path: SESSION_COOKIE_PATH,
    });
    // Earlier versions scoped the cookie to "/"; remove such a leftover too.
    response.clearCookie(config.sessionCookieName, { path: '/' });
    response.status(200).json({ ok: true });
  });

  router.get('/me', requireSession, (_request, response) => {
    const session = readSession(response);
    response.status(200).json(adminMe(session, auth.anonymous));
  });

  // Everything below requires a session.
  router.use(requireSession);

  // --- Queue / approved / issues ------------------------------------------

  router.get('/queue', (request, response) => {
    response.status(200).json(curation.listQueue(readListQuery(request)));
  });

  router.get('/approved', (request, response) => {
    response.status(200).json(curation.listApproved(readListQuery(request)));
  });

  router.get('/skipped', (request, response) => {
    response.status(200).json(curation.listSkipped(readListQuery(request)));
  });

  /** The file names an approval would write; nothing is reserved or renamed. */
  router.get('/preview/:queueId', (request, response) => {
    const queueId = readIdParameter(request, 'queueId');
    const preview = curation.preview(queueId, {
      artist: readQueryString(request, 'artist', MAX_NAME_LENGTH),
      title: readQueryString(request, 'title', MAX_NAME_LENGTH),
    });
    response.status(200).json(preview);
  });

  router.get('/issues', (_request, response) => {
    response.status(200).json(curation.listIssues());
  });

  // --- Decisions -----------------------------------------------------------

  router.post('/approve/:queueId', async (request, response) => {
    const queueId = readIdParameter(request, 'queueId');
    const decision: CurationDecision = {
      artist: readBodyString(request.body, 'artist', MAX_NAME_LENGTH),
      title: readBodyString(request.body, 'title', MAX_NAME_LENGTH),
    };
    const result = await curation.approve(queueId, decision, readSession(response).username);
    response.status(200).json(result);
  });

  router.post('/skip/:queueId', (request, response) => {
    const queueId = readIdParameter(request, 'queueId');
    const item = curation.skip(queueId, readSession(response).username);
    response.status(200).json({ item });
  });

  router.post('/unskip/:queueId', (request, response) => {
    const queueId = readIdParameter(request, 'queueId');
    const item = curation.unskip(queueId);
    response.status(200).json({ item });
  });

  router.post('/reopen/:queueId', (request, response) => {
    const queueId = readIdParameter(request, 'queueId');
    const item = curation.reopen(queueId, readSession(response).username);
    response.status(200).json({ item });
  });

  // --- Operations ----------------------------------------------------------

  /** Scan state for the "Rescan library" control (and anything else operational). */
  router.get('/status', (_request, response) => {
    response.status(200).json(tracker.getStatus());
  });

  /** Starts a full media-root scan; 409 while one is already running. */
  router.post('/rescan', (_request, response) => {
    const result = tracker.triggerRescan();
    if (!result.started) {
      response.status(409).json({ error: 'a scan is already running', started: false, reason: result.reason });
      return;
    }
    response.status(202).json({ started: true, reason: null });
  });

  router.get('/reports/renames', (request, response) => {
    response.status(200).json({ renames: tracker.listRenames(readRenameLimit(request)) });
  });

  router.get('/reports/conflicts', (_request, response) => {
    response.status(200).json(tracker.listConflicts());
  });

  router.get('/reports/incomplete', (_request, response) => {
    response.status(200).json(tracker.listIncomplete());
  });

  router.post('/rescan/:trackedMediaId', (request, response) => {
    const trackedMediaId = readIdParameter(request, 'trackedMediaId');
    const unit = options.repository.getUnit(trackedMediaId);
    if (unit === null) throw notFound(`tracked media ${trackedMediaId} does not exist`);

    // A rescan is always a full media-root scan; the id only validates that the
    // caller is asking about a unit this tracker knows.
    const result = tracker.triggerRescan();
    if (!result.started) {
      response.status(409).json({ error: 'a scan is already running', started: false, reason: result.reason });
      return;
    }
    response.status(202).json({ started: true, reason: null, trackedMediaId });
  });

  // --- Known artists / settings -------------------------------------------

  /**
   * Known-artist suggestions for the approval autocomplete. `minChars` tells the
   * SPA when a typed query may also match in the middle of an artist name.
   */
  router.get('/artists', (_request, response) => {
    const payload: ArtistSuggestionsResponse = {
      artists: curation.listArtistSuggestions(),
      minChars: config.artistSuggestMinChars,
    };
    response.status(200).json(payload);
  });

  router.get('/known-artists', (_request, response) => {
    response.status(200).json({ artists: curation.listKnownArtists() });
  });

  router.delete('/known-artists/:id', (request, response) => {
    const id = readIdParameter(request, 'id');
    curation.deleteKnownArtist(id);
    response.status(200).json({ ok: true });
  });

  router.get('/settings', (_request, response) => {
    response.status(200).json({
      adminUsername: auth.username,
      anonymous: auth.anonymous,
      autoApproveKnownArtists: config.autoApproveKnownArtists,
      autoApproveBlocklist: config.autoApproveBlocklist,
      filenameForbiddenChars: config.filenameForbiddenChars,
      filenameMaxLength: config.filenameMaxLength,
      artistSuggestMinChars: config.artistSuggestMinChars,
    });
  });

  // A JSON 404 for unknown admin API paths (instead of the SPA HTML fallback).
  router.use((_request, _response, next) => {
    next(notFound('unknown admin API route'));
  });

  return router;
}
