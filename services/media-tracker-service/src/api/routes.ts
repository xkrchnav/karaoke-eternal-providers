/**
 * HTTP routes for the provider-facing tracker API.
 *
 * The routes depend only on the injected `MediaTrackerService` facade: lookup
 * rules, reports and scan state all live in `service.ts`. This module owns URL
 * parsing, query-parameter validation and response shaping.
 *
 * The `/api/tracked/*` reads describe the library, so they require
 * `Authorization: Bearer <TRACKER_FEED_TOKEN>` when a feed token is configured.
 * Reports and manual rescans are operator actions and live in the admin API.
 *
 * All error responses are JSON (`{ "error": "..." }`) so provider clients can
 * degrade gracefully on any non-2xx status.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

import { Router } from 'express';
import type { Request, RequestHandler, Router as ExpressRouter } from 'express';

import { AppError } from '../errors.js';
import type { LookupQuery, MediaTrackerService } from '../types.js';

export interface ApiRoutesOptions {
  service: MediaTrackerService;
  /** `TRACKER_FEED_TOKEN`; `null` leaves the provider reads open (trusted networks only). */
  feedToken?: string | null;
}

/** A handled HTTP error with a safe, client-facing message. */
export class ApiError extends AppError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = 'ApiError';
  }
}

/** Renames report default when the client sends no `limit`. */
export const DEFAULT_RENAME_LIMIT = 100;
/** Upper bound for `GET /admin/api/reports/renames?limit=`. */
export const MAX_RENAME_LIMIT = 1_000;
/** Defensive bound for free-text query values (artist/title/filename/fingerprint). */
const MAX_QUERY_VALUE_LENGTH = 1_024;

/**
 * Reads one optional query parameter as a trimmed string.
 *
 * Repeated parameters (`?a=1&a=2`), object-shaped parameters (`?a[b]=1`) and
 * overlong values are rejected with 400. Blank values are treated as absent so
 * `?fingerprint=` produces the same "required" error as a missing parameter.
 */
function optionalQueryString(request: Request, name: string, maxLength = MAX_QUERY_VALUE_LENGTH): string | undefined {
  const raw = request.query[name];
  if (raw === undefined) return undefined;

  if (typeof raw !== 'string') {
    throw new ApiError(400, `query parameter "${name}" must be a single string value`);
  }

  const value = raw.trim();
  if (value.length === 0) return undefined;
  if (value.length > maxLength) {
    throw new ApiError(400, `query parameter "${name}" must be at most ${maxLength} characters`);
  }
  return value;
}

function requiredQueryString(request: Request, name: string): string {
  const value = optionalQueryString(request, name);
  if (value === undefined) throw new ApiError(400, `query parameter "${name}" is required`);
  return value;
}

export function readRenameLimit(request: Request): number {
  const raw = optionalQueryString(request, 'limit', 16);
  if (raw === undefined) return DEFAULT_RENAME_LIMIT;
  if (!/^\d+$/.test(raw)) {
    throw new ApiError(400, 'query parameter "limit" must be a positive integer');
  }

  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RENAME_LIMIT) {
    throw new ApiError(400, `query parameter "limit" must be an integer between 1 and ${MAX_RENAME_LIMIT}`);
  }
  return limit;
}

/** Collects the optional lookup parameters, only forwarding the ones present. */
function readLookupQuery(request: Request): LookupQuery {
  const query: LookupQuery = {};

  const fingerprint = optionalQueryString(request, 'fingerprint');
  if (fingerprint !== undefined) query.fingerprint = fingerprint;

  const artist = optionalQueryString(request, 'artist');
  if (artist !== undefined) query.artist = artist;

  const title = optionalQueryString(request, 'title');
  if (title !== undefined) query.title = title;

  const filename = optionalQueryString(request, 'filename');
  if (filename !== undefined) query.filename = filename;

  if (
    query.fingerprint === undefined &&
    query.artist === undefined &&
    query.title === undefined &&
    query.filename === undefined
  ) {
    throw new ApiError(
      400,
      'at least one of "fingerprint", "artist", "title" or "filename" query parameters is required',
    );
  }

  return query;
}

const ENDPOINT_INDEX = [
  'media-tracker-service - Karaoke Eternal media tracker',
  '',
  'Health:         GET  /health',
  'Fingerprint:    GET  /api/tracked/by-fingerprint?fingerprint=...',
  'Lookup:         GET  /api/tracked/lookup?artist=...&title=...&filename=...',
  'Original names: GET  /api/tracked/original-names',
  '                (Authorization: Bearer <TRACKER_FEED_TOKEN> when a feed token is configured)',
  '',
  'Admin UI:       GET  /admin/ (requires TRACKER_ADMIN_PASSWORD_HASH)',
  'Admin API:      /admin/api/* (admin session), including:',
  'Rescan:         POST /admin/api/rescan',
  'Scan status:    GET  /admin/api/status',
  'Renames:        GET  /admin/api/reports/renames?limit=...',
  'Conflicts:      GET  /admin/api/reports/conflicts',
  'Incomplete:     GET  /admin/api/reports/incomplete',
  '',
].join('\n');

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Bearer check for the provider reads; compares digests so the token length does not leak. */
function feedTokenGuard(feedToken: string | null): RequestHandler {
  const expected = feedToken === null ? null : sha256(feedToken);
  return (request, response, next) => {
    if (expected === null) {
      next();
      return;
    }
    const match = /^Bearer\s+(\S+)$/i.exec((request.get('authorization') ?? '').trim());
    if (match?.[1] !== undefined && timingSafeEqual(sha256(match[1]), expected)) {
      next();
      return;
    }
    response.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'a valid feed token is required' });
  };
}

/** Builds the router mounted at `/` by `createApiServer`. */
export function createApiRoutes(options: ApiRoutesOptions): ExpressRouter {
  const { service } = options;
  const router = Router();
  const requireFeedToken = feedTokenGuard(options.feedToken ?? null);

  // Plain-text endpoint index, mirroring the other services in the monorepo.
  router.get('/', (_request, response) => {
    response.status(200).type('text/plain').send(ENDPOINT_INDEX);
  });

  // Cheap health check: only reads the cached service status, never scans.
  // Required by the Docker healthcheck and the compose stack.
  router.get('/health', (_request, response) => {
    response.status(200).json(service.getStatus());
  });

  router.get('/api/tracked/by-fingerprint', requireFeedToken, (request, response) => {
    const fingerprint = requiredQueryString(request, 'fingerprint');
    response.status(200).json(service.lookup({ fingerprint }));
  });

  router.get('/api/tracked/lookup', requireFeedToken, (request, response) => {
    response.status(200).json(service.lookup(readLookupQuery(request)));
  });

  router.get('/api/tracked/original-names', requireFeedToken, (_request, response) => {
    response.status(200).json(service.getOriginalNames());
  });

  // Operator actions moved behind the admin session; tell old scripts where.
  router.all('/api/rescan', (_request, response) => {
    response.status(410).json({ error: 'moved to POST /admin/api/rescan (admin session required)' });
  });
  router.all('/api/reports/:report', (request, response) => {
    response
      .status(410)
      .json({ error: `moved to GET /admin/api/reports/${String(request.params['report'])} (admin session required)` });
  });

  return router;
}
