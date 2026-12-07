/**
 * End-to-end tests against the real YouTube. They are skipped unless they are run
 * through `npm run test:e2e` (or `E2E=1`), because they need network access, yt-dlp
 * and ffmpeg, and YouTube may throttle an IP at any moment.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { YtDlpDownloader } from '../src/downloader.js';
import type { DownloadState, SongItem } from '../src/types.js';
import { fileExists } from '../src/util.js';

const enabled = process.env.E2E === '1' || process.env.npm_lifecycle_event === 'test:e2e';
const hasYtDlp = spawnSync('yt-dlp', ['--version'], { encoding: 'utf8' }).status === 0;
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const ready = enabled && hasYtDlp && hasFfmpeg;

const skip = ready
  ? false
  : !enabled
    ? 'set E2E=1 (or run `npm run test:e2e`) to run network tests'
    : !hasYtDlp
      ? 'yt-dlp is not installed'
      : 'ffmpeg is not installed';

const QUERY = 'Rick Astley Never Gonna Give You Up';

describe('end-to-end with real YouTube', () => {
  let mediaDir: string;
  let downloader: YtDlpDownloader;

  before(async () => {
    mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-e2e-'));
    const config = loadConfig({
      MEDIA_ROOT: mediaDir,
      TMP_DIR: path.join(mediaDir, '.tmp'),
      LOG_LEVEL: 'debug',
      DOWNLOAD_TIMEOUT_MS: String(10 * 60_000),
    });
    downloader = new YtDlpDownloader(config);
  });

  after(async () => {
    if (mediaDir !== undefined) await fs.rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('returns at least one search result', { skip, timeout: 120_000 }, async () => {
    const results = await downloader.search(QUERY, { limit: 5 });

    assert.ok(results.length >= 1, 'expected at least one YouTube result');
    for (const result of results) {
      assert.match(result.id, /^[A-Za-z0-9_-]{11}$/);
      assert.ok(result.title.length > 0);
      assert.ok(result.artist.length > 0);
      assert.equal(result.source, 'YouTube');
    }
  });

  it('downloads the first result into MEDIA_ROOT', { skip, timeout: 600_000 }, async () => {
    const [first] = await downloader.search(QUERY, { limit: 1 });
    assert.ok(first !== undefined, 'search returned nothing');

    const filename = `${first.id}.mp4`;
    const phases: string[] = [];

    const result = await downloader.download(first, {
      directory: mediaDir,
      filename,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      onPhase: (phase) => phases.push(phase),
    });

    assert.equal(result.path, path.join(mediaDir, filename));
    assert.equal(await fileExists(result.path), true);

    const stat = await fs.stat(result.path);
    assert.ok(stat.size > 100_000, `expected a real video, got ${stat.size} bytes`);

    const leftovers = (await fs.readdir(mediaDir)).filter((name) => name.startsWith('.karaoke-youtube-'));
    assert.deepEqual(leftovers, [], 'no staging files are left in MEDIA_ROOT');
  });

  it('serves a full fetch through the HTTP API', { skip, timeout: 600_000 }, async () => {
    const config = loadConfig({
      MEDIA_ROOT: mediaDir,
      TMP_DIR: path.join(mediaDir, '.tmp'),
      LOG_LEVEL: 'silent',
    });
    const { app } = createApp({ config, downloader });

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server has no port');
    const base = `http://127.0.0.1:${address.port}`;

    const controller = new AbortController();

    try {
      const search = await fetch(`${base}/api/song/v0/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: QUERY }),
      });
      const lines = (await search.text()).split('\n').filter((line) => line.trim() !== '');
      const results = lines.flatMap((line) => JSON.parse(line) as SongItem[]);
      assert.ok(results.length >= 1);
      const item = results[0] as SongItem;

      const sse = fetch(`${base}/api/song/v0/status`, { signal: controller.signal });
      const started = await fetch(`${base}/api/song/v0/items/${encodeURIComponent(item.id)}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestamp: 1 }),
      });
      assert.equal(started.status, 202);

      const state = await readUntilTerminal(await sse, controller.signal);
      assert.equal(state.status, 'complete', state.error);
      assert.equal(await fileExists(state.path as string), true);
    } finally {
      controller.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

async function readUntilTerminal(response: Response, signal: AbortSignal): Promise<DownloadState> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('no response body');

  const decoder = new TextDecoder();
  let buffer = '';
  let latest: DownloadState | undefined;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done === true) break;

      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const state = JSON.parse(line.slice(5).trim()) as DownloadState;
          latest = state;
          if (state.status === 'complete' || state.status === 'error' || state.status === 'canceled') {
            await reader.cancel();
            return state;
          }
        }

        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }

  if (latest === undefined) throw new Error('no state received');
  return latest;
}
