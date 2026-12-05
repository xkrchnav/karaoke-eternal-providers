import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express, { type ErrorRequestHandler, type Express, type Request, type Response } from 'express';

import { createLogger } from './logger.js';
import { SongProvider, type ProviderOptions } from './provider.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export interface AppOptions extends ProviderOptions {}

export interface AppInstance {
  app: Express;
  provider: SongProvider;
}

export function createApp(options: AppOptions): AppInstance {
  const logger = options.logger ?? createLogger(options.config.logLevel);
  const provider = new SongProvider({ ...options, logger });

  const app = express();
  app.disable('x-powered-by');

  app.use(express.json({ limit: '32kb' }));

  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      logger.debug('request', {
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
      });
    });
    next();
  });

  // Health check for Docker/compose; no auth, no upstream calls.
  app.get('/health', (_req: Request, res: Response) => {
    const stats = provider.catalogStats();
    res.status(200).json({
      status: 'ok',
      provider: options.config.name,
      collections: stats.collections,
      songs: stats.songs,
    });
  });

  app.get('/', (_req: Request, res: Response) => {
    res
      .status(200)
      .type('text/plain')
      .send(
        [
          `${options.config.name} - Karaoke Eternal song provider`,
          '',
          'Serves MP3+G pairs (MP3 + CDG) from archive.org collections.',
          '',
          'Discovery:  GET  /api',
          'Search:     POST /api/song/v0/search   {"query":"..."}',
          'Fetch:      POST /api/song/v0/items/:id/fetch   {"timestamp":1700000000}',
          'Cancel:     POST /api/song/v0/items/:id/cancel',
          'Status:     GET  /api/song/v0/status   (SSE)',
          '',
          'Convenience: GET /search?q=, POST /fetch, POST /fetch/cancel, GET /status',
          '',
        ].join('\n'),
      );
  });

  app.use('/public', express.static(PUBLIC_DIR, { maxAge: '1d', fallthrough: true, index: false }));
  app.use(provider.router);

  app.use((_req: Request, res: Response) => {
    res.status(404).type('text/plain').send('Not Found');
  });

  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }

    const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500;
    const message = status >= 500 ? 'Internal Server Error' : (error as Error).message;

    logger.error('request failed', { status, error: message });
    res.status(status).type('text/plain').send(message);
  };

  app.use(errorHandler);

  return { app, provider };
}
