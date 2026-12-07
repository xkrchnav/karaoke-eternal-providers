/**
 * End-to-end tests against the real archive.org. They are skipped unless they are run through
 * `npm run test:e2e` (or `E2E=1`), because they need network access and transfer a real song.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../src/app.js';
import { ArchiveCatalog } from '../src/catalog.js';
import { loadConfig, type Config } from '../src/config.js';
import { ArchiveDownloader } from '../src/downloader.js';
import { md5File } from '../src/http.js';
import type { DownloadState, SongItem } from '../src/types.js';
import { fileExists } from '../src/util.js';

const enabled = process.env.E2E === '1' || process.env.npm_lifecycle_event === 'test:e2e';
const skip = enabled ? false : 'set E2E=1 (or run `npm run test:e2e`) to run network tests';

const QUERY = '3 Doors Down Kryptonite';

describe('end-to-end with real archive.org', () => {
  let mediaDir: string;
  let config: Config;
  let catalog: ArchiveCatalog;
  let downloader: ArchiveDownloader;
  let item: SongItem;

  before(async () => {
    mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-e2e-'));
    config = loadConfig({
      MEDIA_ROOT: mediaDir,
      TMP_DIR: path.join(mediaDir, '.tmp'),
      LOG_LEVEL: 'silent',
      SEARCH_TIMEOUT_MS: '60000',
      METADATA_TIMEOUT_MS: '60000',
      DOWNLOAD_TIMEOUT_MS: String(10 * 60_000),
    });
    catalog = new ArchiveCatalog(config);
    downloader = new ArchiveDownloader(config);
  });

  after(async () => {
    if (mediaDir !== undefined) await fs.rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('indexes the default collection as MP3+G pairs', { skip, timeout: 120_000 }, async () => {
    const stats = await catalog.warmUp();

    assert.equal(stats.collections, 1);
    assert.ok(stats.songs >= 1_000, `expected the full collection, got ${stats.songs} songs`);
    assert.equal(stats.failing, 0);
  });

  it('finds a known song and both of its files', { skip, timeout: 60_000 }, async () => {
    const results = await catalog.search(QUERY, { limit: 5 });
    assert.ok(results.length >= 1, 'expected at least one search result');

    item = results[0] as SongItem;

    assert.equal(item.artist, '3 Doors Down');
    assert.equal(item.title, 'Kryptonite');
    assert.match(item.mp3.name, /\.mp3$/);
    assert.match(item.cdg.name, /\.cdg$/);
    assert.equal(item.mp3.name.slice(0, -'.mp3'.length), item.cdg.name.slice(0, -'.cdg'.length));
    assert.ok((item.mp3.size ?? 0) > 100_000);
    assert.ok((item.cdg.size ?? 0) > 100_000);
  });

  it('resolves the item id on a brand-new catalog', { skip, timeout: 120_000 }, async () => {
    assert.ok(item !== undefined, 'the previous test did not find a song');

    const fresh = new ArchiveCatalog(config);
    const resolved = await fresh.resolve(item.id);

    assert.equal(resolved?.title, 'Kryptonite');
    assert.equal(resolved?.mp3.name, item.mp3.name);
  });

  it('downloads both files into MEDIA_ROOT with matching sizes', { skip, timeout: 600_000 }, async () => {
    assert.ok(item !== undefined, 'the previous test did not find a song');

    const destinationPath = path.join(mediaDir, '3 Doors Down - Kryptonite.mp3');
    const result = await downloader.download(item, {
      directory: mediaDir,
      baseName: '3 Doors Down - Kryptonite',
      signal: new AbortController().signal,
      onProgress: () => undefined,
      onPhase: () => undefined,
    });

    assert.equal(result.path, destinationPath);

    const cdgPath = destinationPath.replace(/\.mp3$/, '.cdg');
    assert.equal(await fileExists(destinationPath), true);
    assert.equal(await fileExists(cdgPath), true);

    const mp3Stat = await fs.stat(destinationPath);
    const cdgStat = await fs.stat(cdgPath);

    assert.equal(mp3Stat.size, item.mp3.size);
    assert.equal(cdgStat.size, item.cdg.size);

    if (item.mp3.md5 !== null) assert.equal(await md5File(destinationPath), item.mp3.md5);
    if (item.cdg.md5 !== null) assert.equal(await md5File(cdgPath), item.cdg.md5);
  });

  it('serves a full fetch through the HTTP API', { skip, timeout: 120_000 }, async () => {
    assert.ok(item !== undefined, 'the previous test did not find a song');

    const { app } = createApp({ config, catalog, downloader });
    const server: Server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server has no port');
    const base = `http://127.0.0.1:${address.port}`;
    const controller = new AbortController();

    try {
      const sse = fetch(`${base}/api/song/v0/status`, { signal: controller.signal });

      const started = await fetch(`${base}/api/song/v0/items/${encodeURIComponent(item.id)}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestamp: 1 }),
      });
      assert.equal(started.status, 202);

      const state = await readUntilTerminal(await sse, controller.signal);

      assert.equal(state.status, 'complete', state.error);
      assert.equal(state.path, path.join(mediaDir, '3 Doors Down - Kryptonite.mp3'));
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
