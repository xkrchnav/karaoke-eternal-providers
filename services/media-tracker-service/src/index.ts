import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createApiServer } from './api/server.js';
import { AuthService } from './auth/authService.js';
import { curationEnabled, loadConfig } from './config.js';
import { CurationService } from './curation/curationService.js';
import { openTrackerRepository } from './db/trackerDb.js';
import { createLogger } from './logger.js';
import { MediaRootScanner } from './scanner/scanner.js';
import { TrackerService } from './service.js';

/**
 * Process entry point: wire configuration, the tracker database, the scanner,
 * the curation workflow and the HTTP API together, then run the periodic scan
 * loop until SIGINT/SIGTERM.
 *
 * There is no Karaoke Eternal database connection at all: the tracker observes
 * and renames files, and Karaoke Eternal discovers them through its own scan.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  logger.info('starting media tracker', {
    mediaRoot: config.mediaRoot,
    trackerDbPath: config.trackerDbPath,
    scanIntervalMs: config.scanIntervalMs,
    apiPort: config.apiPort,
    adminConfigured: curationEnabled(config),
    unsafeAnonymous: config.unsafeAnonymous,
    autoApproveKnownArtists: config.autoApproveKnownArtists && curationEnabled(config),
  });

  try {
    if (!fs.statSync(config.mediaRoot).isDirectory()) {
      logger.warn('MEDIA_ROOT is not a directory; scans will fail until it is mounted', {
        mediaRoot: config.mediaRoot,
      });
    }
  } catch {
    logger.warn('MEDIA_ROOT is not readable; scans will fail until it is mounted', {
      mediaRoot: config.mediaRoot,
    });
  }

  if (config.unsafeAnonymous) {
    logger.warn(
      'UNSAFE_ANONYMOUS is enabled: /admin has no login and anyone who can reach the tracker can ' +
        'rename files. Use it only on a trusted network; credentials and session settings are ignored.',
    );
  } else if (config.adminPasswordHash === null) {
    logger.warn(
      'TRACKER_ADMIN_PASSWORD_HASH is not set; the admin UI is disabled (503) and the tracker never renames ' +
        'files, not even auto-approvals of known artists. Set TRACKER_ADMIN_PASSWORD_HASH and ' +
        'TRACKER_SESSION_SECRET to enable /admin; scanning and the provider feed keep working without them.',
    );
  }

  if (config.feedToken === null) {
    logger.warn(
      'TRACKER_FEED_TOKEN is not set: anyone who can reach this port can read the library from /api/tracked/*. ' +
        'Keep the port on a trusted network, or set TRACKER_FEED_TOKEN here and MEDIA_TRACKER_TOKEN in the providers.',
    );
  }

  const repository = openTrackerRepository({ dbPath: config.trackerDbPath, logger });
  const scanner = new MediaRootScanner(config, logger);
  const curation = new CurationService({ config, repository, logger });
  const service = new TrackerService({ config, repository, scanner, curation, logger });
  const auth = new AuthService(config);

  const adminUiDistPath = fileURLToPath(new URL('../admin-ui/dist/', import.meta.url));
  const api = createApiServer({
    service,
    config,
    auth,
    curation,
    repository,
    adminUiDistPath,
    logger,
  });

  const server = await api.start(config.apiPort, config.apiHost);
  logger.info('media tracker listening', {
    url: `http://${config.apiHost}:${config.apiPort}`,
    adminUrl: `http://${config.apiHost}:${config.apiPort}/admin/`,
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
