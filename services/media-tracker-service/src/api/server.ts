/**
 * HTTP server factory for the media tracker API.
 *
 * `createApiServer` builds the Express app, owns the underlying `http.Server`
 * lifecycle (`start`/`close`) and keeps the response contract in one place:
 * JSON errors (`{ "error": "..." }`), 404 fallback, request logging at debug
 * level. The injected `MediaTrackerService` is owned by the caller (index.ts
 * closes it separately), so `close()` only stops the HTTP server.
 */

import http from 'node:http';
import type { Server } from 'node:http';

import express from 'express';
import type { ErrorRequestHandler, Express, Request, Response } from 'express';

import { createLogger } from '../logger.js';
import type { Logger } from '../logger.js';
import type { Config, MediaTrackerService } from '../types.js';
import { ApiError, createApiRoutes } from './routes.js';

export interface ApiServerOptions {
  service: MediaTrackerService;
  config: Config;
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
 * `ApiError` is ours and carries a deliberate status; errors from `express.json`
 * (malformed request body) carry a numeric 4xx `status` property; anything else
 * is a server-side failure.
 */
function errorStatus(error: unknown): number {
  if (error instanceof ApiError) return error.status;
  if (error !== null && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
      return status;
    }
  }
  return 500;
}

/** Creates the API server wrapper. Nothing is bound until `start()` is called. */
export function createApiServer(options: ApiServerOptions): ApiServer {  const logger = options.logger ?? createLogger(options.config.logLevel);

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));

  // Request logging at debug level: one line per request on completion, including
  // the duration, so slow lookups (the providers' hot path) are visible.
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

  app.use(createApiRoutes({ service: options.service }));

  // JSON 404 for anything not matched by a route.
  app.use((_request: Request, response: Response) => {
    response.status(404).json({ error: 'not found' });
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }

    // `ApiError` carries a deliberate status/message; body-parser errors carry a
    // numeric 4xx `status` (e.g. malformed JSON) and are reported generically.
    const status = errorStatus(error);
    const message =
      error instanceof ApiError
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
