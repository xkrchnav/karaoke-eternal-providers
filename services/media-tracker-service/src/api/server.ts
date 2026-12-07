/**
 * HTTP server factory for the media tracker.
 *
 * Owns the Express app, the `http.Server` lifecycle and the response contract:
 * JSON errors (`{ "error": "..." }`) for API routes, the admin SPA for
 * `/admin/*`, and a JSON 404 for everything else. The injected services are
 * owned by the caller (`index.ts` closes them separately), so `close()` only
 * stops the HTTP server.
 */

import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import path from 'node:path';

import express from 'express';
import type { ErrorRequestHandler, Express, Request, Response } from 'express';

import type { AuthService } from '../auth/authService.js';
import type { CurationService } from '../curation/curationService.js';
import { AppError } from '../errors.js';
import { createLogger } from '../logger.js';
import type { Logger } from '../logger.js';
import type { Config, MediaTrackerService, TrackerRepository } from '../types.js';
import { createAdminRoutes } from './adminRoutes.js';
import { createApiRoutes } from './routes.js';

export interface ApiServerOptions {
  service: MediaTrackerService;
  config: Config;
  auth: AuthService;
  curation: CurationService;
  repository: TrackerRepository;
  /** Absolute path to `admin-ui/dist`; when absent `/admin` reports a build error. */
  adminUiDistPath?: string | undefined;
  logger?: Logger;
}

export interface ApiServer {
  /** Express app, exposed for tests and for mounting in another server. */
  app: Express;
  /** Starts listening; resolves with the live `http.Server` once bound. */
  start(port: number, host: string): Promise<Server>;
  /** Stops accepting connections and closes idle sockets. Idempotent. */
  close(): Promise<void>;
}

/**
 * Status for an error forwarded by Express middleware.
 *
 * `AppError` is ours and carries a deliberate status; errors from `express.json`
 * (malformed request body) carry a numeric 4xx `status` property; anything else
 * is a server-side failure.
 */
function errorStatus(error: unknown): number {
  if (error instanceof AppError) return error.status;
  if (error !== null && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
      return status;
    }
  }
  return 500;
}

/** Security headers for the admin HTML shell (the API is JSON-only). */
function applyAdminHeaders(response: Response): void {
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
}

/** Creates the API server wrapper. Nothing is bound until `start()` is called. */
export function createApiServer(options: ApiServerOptions): ApiServer {
  const logger = options.logger ?? createLogger(options.config.logLevel);
  const config = options.config;

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));

  // Request logging at debug level: one line per request on completion.
  app.use((request: Request, response: Response, next) => {
    const startedAt = Date.now();
    response.on('finish', () => {
      logger.debug('request', {
        method: request.method,
        path: request.originalUrl,
        status: response.statusCode,
        durationMs: Date.now() - startedAt,
      });
    });
    next();
  });

  // --- Admin: disabled state ----------------------------------------------
  // Every /admin route answers 503 when no admin account is configured and
  // UNSAFE_ANONYMOUS is off. The scanner and the provider feed do not depend on
  // the admin UI.
  app.use('/admin', (request: Request, response: Response, next) => {
    if (options.auth.configured) {
      next();
      return;
    }
    const message =
      'the admin UI is disabled: set TRACKER_ADMIN_PASSWORD_HASH and TRACKER_SESSION_SECRET, ' +
      'or set UNSAFE_ANONYMOUS=true to run it without a login (unsafe), then restart the tracker';
    if (request.path.startsWith('/api')) {
      response.status(503).json({ error: message });
      return;
    }
    response.status(503).type('text/plain').send(message);
  });

  // --- Admin: API ----------------------------------------------------------
  app.use(
    '/admin/api',
    createAdminRoutes({
      config,
      auth: options.auth,
      curation: options.curation,
      tracker: options.service,
      repository: options.repository,
    }),
  );

  // --- Admin: SPA ----------------------------------------------------------
  const adminDist = options.adminUiDistPath;
  const adminIndex = adminDist === undefined ? undefined : path.join(adminDist, 'index.html');
  const adminIndexAvailable = adminIndex !== undefined && fs.existsSync(adminIndex);

  if (adminDist !== undefined) {
    app.use(
      '/admin',
      express.static(adminDist, {
        index: false,
        fallthrough: true,
        setHeaders: (response, filePath) => {
          if (filePath.endsWith('index.html')) applyAdminHeaders(response);
        },
      }),
    );
  }

  // SPA history fallback: any non-API GET below /admin serves index.html.
  app.get(/^\/admin(?:\/.*)?$/, (request: Request, response: Response, next) => {
    if (request.path.startsWith('/api')) {
      next();
      return;
    }
    // A missing hashed asset must 404, not return HTML (the browser would try to
    // execute it as JavaScript).
    if (path.extname(request.path) !== '') {
      next();
      return;
    }
    if (!adminIndexAvailable || adminIndex === undefined) {
      response
        .status(503)
        .type('text/plain')
        .send('admin UI assets are missing: run `npm run build:admin` (or use the Docker image)');
      return;
    }
    applyAdminHeaders(response);
    response.sendFile(adminIndex);
  });

  // --- Public tracker API --------------------------------------------------
  app.use(createApiRoutes({ service: options.service, feedToken: config.feedToken }));

  // JSON 404 for anything not matched by a route.
  app.use((_request: Request, response: Response) => {
    response.status(404).json({ error: 'not found' });
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }

    // `AppError` carries a deliberate status/message; body-parser errors carry a
    // numeric 4xx `status` (e.g. malformed JSON) and are reported generically.
    const status = errorStatus(error);
    const message =
      error instanceof AppError
        ? error.message
        : status >= 500
          ? 'internal server error'
          : 'invalid request';

    if (status >= 500) {
      logger.error('request failed', {
        status,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    response.status(status).json({ error: message });
  };

  app.use(errorHandler);

  let server: Server | null = null;
  let closing: Promise<void> | null = null;

  const start = (port: number, host: string): Promise<Server> => {
    if (server !== null) {
      return Promise.reject(new Error('API server is already running'));
    }
    if (closing !== null) {
      return Promise.reject(new Error('API server is shutting down'));
    }

    return new Promise<Server>((resolve, reject) => {
      const created = http.createServer(app);

      const onError = (error: Error): void => {
        created.removeListener('listening', onListening);
        reject(error);
      };

      const onListening = (): void => {
        created.removeListener('error', onError);
        server = created;
        logger.info('API server listening', { host, port });
        resolve(created);
      };

      created.once('error', onError);
      created.once('listening', onListening);

      try {
        created.listen(port, host);
      } catch (error) {
        created.removeListener('error', onError);
        created.removeListener('listening', onListening);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const close = (): Promise<void> => {
    if (closing !== null) return closing;
    const active = server;
    if (active === null) return Promise.resolve();

    server = null;
    closing = new Promise<void>((resolve, reject) => {
      active.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      // Keep-alive sockets held by HTTP clients would otherwise delay `close`
      // until their idle timeout; destroy them now that the listener is down.
      active.closeIdleConnections();
    }).finally(() => {
      closing = null;
    });

    return closing;
  };

  return { app, start, close };
}
