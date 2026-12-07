import fs from 'node:fs/promises';

import { createApp } from './app.js';
import { ArchiveCatalog } from './catalog.js';
import { loadConfig } from './config.js';
import { ArchiveDownloader, cleanupStaleJobs } from './downloader.js';
import { createLogger } from './logger.js';
import { cleanupStaleStaging } from './publish.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  await fs.mkdir(config.mediaRoot, { recursive: true });
  await fs.mkdir(config.tempDir, { recursive: true });

  const removed = await cleanupStaleJobs(config.tempDir);
  if (removed > 0) logger.info('removed stale download directories', { count: removed });

  const staleStaging = await cleanupStaleStaging(config.mediaRoot);
  if (staleStaging > 0) logger.info('removed stale staging files', { count: staleStaging });

  const catalog = new ArchiveCatalog(config, { logger });
  const downloader = new ArchiveDownloader(config, logger);
  const { app, provider } = createApp({ config, catalog, downloader, logger });

  const server = app.listen(config.port, config.host, () => {
    logger.info('provider listening', {
      url: `http://${config.host}:${config.port}`,
      mediaRoot: config.mediaRoot,
      collections: config.archiveIdentifiers,
      authenticated: config.apiKeys.length > 0,
    });
    if (config.apiKeys.length === 0) {
      logger.warn(
        'API_KEY is not set: every client that can reach this port is accepted as one shared consumer ' +
          'and can start, watch and cancel downloads. Keep the port on a trusted network or set API_KEY.',
      );
    }
  });

  server.on('error', (error) => {
    logger.error('server error', { error: error.message });
    process.exitCode = 1;
  });

  // Warm the catalog in the background: /health and /api must answer immediately even when
  // archive.org is slow or unreachable, and searches trigger a refresh anyway.
  void catalog.warmUp().catch((error: unknown) => {
    logger.warn('archive catalog warm-up failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info('shutting down', { signal });
    provider.shutdown();

    server.close(() => {
      process.exit(0);
    });

    // Do not hang on a stuck transfer.
    setTimeout(() => process.exit(0), 5_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  process.stderr.write(`Fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
