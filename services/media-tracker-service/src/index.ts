import fs from 'node:fs';

import { createApiServer } from './api/server.js';
import { loadConfig } from './config.js';
import { openTrackerRepository } from './db/trackerDb.js';
import { openEternalReconciler } from './eternal/eternalDb.js';
import { createLogger } from './logger.js';
import { MediaRootScanner } from './scanner/scanner.js';
import { TrackerService } from './service.js';

/**
 * Process entry point: wire configuration, the tracker DB, the scanner, the
 * Karaoke Eternal reconciler and the HTTP API together, then run the periodic
 * scan loop until SIGINT/SIGTERM.
 *
 * The service is deliberately fail-soft about Karaoke Eternal: a missing or
 * unreadable Eternal DB disables reconciliation but keeps the tracker (and its
 * provider-facing API) running.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  logger.info('starting media tracker', {
    mediaRoot: config.mediaRoot,
    eternalDb: `${config.eternalDbDir}/${config.eternalDbFile}`,
    trackerDbPath: config.trackerDbPath,
    dryRun: config.dryRun,
    eternalWriteEnabled: config.eternalWriteEnabled,
    scanIntervalMs: config.scanIntervalMs,
    apiPort: config.apiPort,
  });

  let mediaRootAvailable = true;
  try {
    if (!fs.statSync(config.mediaRoot).isDirectory()) mediaRootAvailable = false;
  } catch {
    mediaRootAvailable = false;
  }
  if (!mediaRootAvailable) {
    logger.warn('MEDIA_ROOT is not a readable directory; scans will fail until it is mounted', {
      mediaRoot: config.mediaRoot,
    });
  }

  if (config.eternalWriteEnabled && config.dryRun) {
    logger.warn('ETERNAL_WRITE_ENABLED=true is overridden by DRY_RUN=true; Eternal DB stays read-only');
  }

  const repository = openTrackerRepository({ dbPath: config.trackerDbPath, logger });
  const scanner = new MediaRootScanner(config, logger);
  const eternal = openEternalReconciler({
    dbDir: config.eternalDbDir,
    dbFile: config.eternalDbFile,
    // Never open the Eternal DB writable in dry-run mode: a read-only handle
    // makes "zero Eternal writes in dry-run" a structural guarantee.
    writeEnabled: config.eternalWriteEnabled && !config.dryRun,
    logger,
  });
  const service = new TrackerService({ config, repository, scanner, eternal, logger });

  const api = createApiServer({ service, config, logger });
  const server = await api.start(config.apiPort, config.apiHost);
  logger.info('media tracker listening', {
    url: `http://${config.apiHost}:${config.apiPort}`,
    eternalDbAvailable: eternal.available,
    trackedUnits: repository.countUnits(),
  });

  let scanRunning = false;
  const triggerScan = (reason: string): void => {
    if (scanRunning) return;
    scanRunning = true;
    void service
      .runScan()
      .catch((error: unknown) => {
        logger.error('scan failed', {
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        scanRunning = false;
      });
  };

  // Scan once on startup (in the background so /health answers immediately) and
  // then on the configured interval.
  triggerScan('startup');
  const interval = setInterval(() => triggerScan('interval'), config.scanIntervalMs);
  interval.unref();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });

    clearInterval(interval);
    void api
      .close()
      .catch(() => undefined)
      .finally(() => {
        try {
          eternal.close();
        } catch {
          // already closed
        }
        try {
          service.close();
        } catch {
          // already closed
        }
        server.close(() => process.exit(0));
        // Do not hang on a stuck socket.
        setTimeout(() => process.exit(0), 5_000).unref();
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.on('error', (error: Error) => {
    logger.error('server error', { error: error.message });
    process.exitCode = 1;
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`Fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
