import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { YtDlpDownloader } from './downloader.js';
import { createLogger } from './logger.js';
import { cleanupStaleStaging } from './publish.js';

const execFileAsync = promisify(execFile);

async function reportTool(binary: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binary, args, { timeout: 10_000, windowsHide: true });
    return stdout.trim().split('\n')[0] ?? null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  await fs.mkdir(config.mediaRoot, { recursive: true });

  // Staging files of downloads interrupted by a crash; fresh ones may belong to another instance.
  try {
    const removed = await cleanupStaleStaging(config.mediaRoot);
    if (removed > 0) logger.info('removed stale staging files', { mediaRoot: config.mediaRoot, removed });
  } catch (error) {
    logger.warn('could not clean up stale staging files', {
      mediaRoot: config.mediaRoot,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const downloader = new YtDlpDownloader(config, logger);
  const { app, provider } = createApp({ config, downloader, logger });

  const server = app.listen(config.port, config.host, () => {
    logger.info('provider listening', {
      url: `http://${config.host}:${config.port}`,
      mediaRoot: config.mediaRoot,
      authenticated: config.apiKeys.length > 0,
      proxy: config.proxy !== undefined,
      cookies: config.cookiesFile !== undefined,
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

  void (async () => {
    const [ytDlp, ffmpeg] = await Promise.all([
      reportTool(config.ytDlpPath, ['--version']),
      reportTool(config.ffmpegPath ?? 'ffmpeg', ['-version']),
    ]);

    if (ytDlp === null) {
      logger.error('yt-dlp is not available; searches and downloads will fail', { binary: config.ytDlpPath });
    } else {
      logger.info('yt-dlp available', { version: ytDlp });
    }

    if (ffmpeg === null) {
      logger.error('ffmpeg is not available; video and audio streams cannot be merged', {
        binary: config.ffmpegPath ?? 'ffmpeg',
      });
    } else {
      logger.info('ffmpeg available', { version: ffmpeg });
    }
  })();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info('shutting down', { signal });
    provider.shutdown();

    server.close(() => {
      process.exit(0);
    });

    // Do not hang on a stuck yt-dlp child.
    setTimeout(() => process.exit(0), 5_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  process.stderr.write(`Fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
