/**
 * HTTP routes for the provider-facing tracker API.
 *
 * The routes depend only on the injected `MediaTrackerService` facade: lookup
 * rules, reports and scan state all live in `service.ts`. This module owns URL
 * parsing, query-parameter validation and response shaping.
 *
 * All error responses are JSON (`{ "error": "..." }`) so provider clients can
 * degrade gracefully on any non-2xx status.
 */

import { Router } from 'express';
import type { Request, Router as ExpressRouter } from 'express';

import { AppError } from '../errors.js';
import type { LookupQuery, MediaTrackerService } from '../types.js';

export interface ApiRoutesOptions {
  service: MediaTrackerService;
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
/** Upper bound for `GET /api/reports/renames?limit=`. */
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

function readRenameLimit(request: Request): number {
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
  'Rescan:         POST /api/rescan',
  'Renames:        GET  /api/reports/renames?limit=...',
  'Conflicts:      GET  /api/reports/conflicts',
  'Incomplete:     GET  /api/reports/incomplete',
  '',
  'Admin UI:       GET  /admin/ (requires TRACKER_ADMIN_PASSWORD_HASH)',
  'Admin API:      /admin/api/*',
  '',
].join('\n');

/** Builds the router mounted at `/` by `createApiServer`. */
export function createApiRoutes(options: ApiRoutesOptions): ExpressRouter {
  const { service } = options;
  const router = Router();

  // Plain-text endpoint index, mirroring the other services in the monorepo.
  router.get('/', (_request, response) => {
    response.status(200).type('text/plain').send(ENDPOINT_INDEX);
  });

  // Cheap health check: only reads the cached service status, never scans.
  // Required by the Docker healthcheck and the compose stack.
  router.get('/health', (_request, response) => {
    response.status(200).json(service.getStatus());
  });

  router.get('/api/tracked/by-fingerprint', (request, response) => {
    const fingerprint = requiredQueryString(request, 'fingerprint');
    response.status(200).json(service.lookup({ fingerprint }));
  });

  router.get('/api/tracked/lookup', (request, response) => {
    response.status(200).json(service.lookup(readLookupQuery(request)));
  });

  router.get('/api/tracked/original-names', (_request, response) => {
    response.status(200).json(service.getOriginalNames());
  });

  router.post('/api/rescan', (_request, response) => {
    const result = service.triggerRescan();

    if (result.started) {
      response.status(202).json(result);
      return;
    }

    response.status(409).json({
      error: 'scan already running',
      started: result.started,
      reason: result.reason,
    });
  });

  router.get('/api/reports/renames', (request, response) => {
    const limit = readRenameLimit(request);
    response.status(200).json({ renames: service.listRenames(limit) });
  });

  router.get('/api/reports/conflicts', (_request, response) => {
    response.status(200).json(service.listConflicts());
  });

  router.get('/api/reports/incomplete', (_request, response) => {
    response.status(200).json(service.listIncomplete());
  });

  return router;
}
