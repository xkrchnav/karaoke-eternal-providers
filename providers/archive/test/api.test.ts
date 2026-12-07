import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { Express } from 'express';

import { createApp } from '../src/app.js';
import type { ArchiveCatalog } from '../src/catalog.js';
import { loadConfig, type Config } from '../src/config.js';
import { DownloadCanceledError, type DownloadHooks, type Downloader } from '../src/downloader.js';
import type { SongProvider } from '../src/provider.js';
import type { DownloadState, SongItem } from '../src/types.js';
import { encodeItemId, fileExists } from '../src/util.js';
import { FIXTURE_IDENTIFIER, fixtureCatalog } from './fixtures.js';

class FakeDownloader implements Downloader {
  readonly downloaded: string[] = [];

  async download(item: SongItem, hooks: DownloadHooks): Promise<{ path: string }> {
    this.downloaded.push(item.id);
    hooks.onProgress(0.5, 12);
    const mp3Path = path.join(hooks.directory, `${hooks.baseName}.mp3`);
    await fs.mkdir(hooks.directory, { recursive: true });
    await fs.writeFile(mp3Path, Buffer.alloc(item.mp3.size ?? 16, 1));
    await fs.writeFile(path.join(hooks.directory, `${hooks.baseName}.cdg`), Buffer.alloc(item.cdg.size ?? 8, 2));
    hooks.onPhase('processing');
    return { path: mp3Path };
  }
}

class SlowDownloader extends FakeDownloader {
  override async download(_item: SongItem, hooks: DownloadHooks): Promise<{ path: string }> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 10_000);
      hooks.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DownloadCanceledError());
        },
        { once: true },
      );
    });
    return { path: path.join(hooks.directory, `${hooks.baseName}.mp3`) };
  }
}

async function listen(app: Express): Promise<{ server: Server; base: string }> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server has no port');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

/** A loopback stand-in for the media-tracker service; no test ever leaves the machine. */
async function listenTracker(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; base: string }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('tracker server has no port');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function collectStates(
  response: Response,
  isDone: (state: DownloadState) => boolean,
): Promise<DownloadState[]> {
  const body = response.body;
  if (body === null) return [];

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const states: DownloadState[] = [];
  let buffer = '';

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
          const state = JSON.parse(line.slice('data:'.length).trim()) as DownloadState;
          states.push(state);
          if (isDone(state)) {
            await reader.cancel();
            return states;
          }
        }

        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch {
    // The stream was aborted by the timeout or by reader.cancel(); return what we have.
  }

  return states;
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for state');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Reads exactly one SSE event and closes the stream; `response.text()` would never end. */
async function readFirstEvent(response: Response): Promise<DownloadState> {
  const body = response.body;
  if (body === null) throw new Error('no response body');

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done === true) break;

      buffer += decoder.decode(value, { stream: true });
      const boundary = buffer.indexOf('\n\n');
      if (boundary === -1) continue;

      const chunk = buffer.slice(0, boundary);
      const line = chunk.split('\n').find((candidate) => candidate.startsWith('data:'));
      if (line !== undefined) return JSON.parse(line.slice('data:'.length).trim()) as DownloadState;
    }
  } finally {
    await reader.cancel();
  }

  throw new Error('no SSE event received');
}

interface Harness {
  mediaDir: string;
  config: Config;
  catalog: ArchiveCatalog;
  downloader: Downloader;
  provider: SongProvider;
  server: Server;
  base: string;
}

async function startHarness(
  downloader: Downloader = new FakeDownloader(),
  env: Record<string, string> = {},
): Promise<Harness> {
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-api-'));
  const config = loadConfig({
    MEDIA_ROOT: mediaDir,
    TMP_DIR: path.join(mediaDir, '.tmp'),
    ARCHIVE_URLS: FIXTURE_IDENTIFIER,
    LOG_LEVEL: 'silent',
    ...env,
  });

  const catalog = fixtureCatalog(config);
  const { app, provider } = createApp({ config, catalog, downloader });
  const { server, base } = await listen(app);

  return { mediaDir, config, catalog, downloader, provider, server, base };
}

async function stopHarness(harness: Harness): Promise<void> {
  harness.provider.shutdown();
  harness.server.closeAllConnections();
  await new Promise<void>((resolve) => harness.server.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fs.rm(harness.mediaDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function search(base: string, query: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${base}/api/song/v0/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  });

  assert.equal(response.status, 200);
  const text = await response.text();

  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => JSON.parse(line) as Array<Record<string, unknown>>);
}

describe('Song Provider API', () => {
  let harness: Harness;
  let itemId: string;

  before(async () => {
    harness = await startHarness();
  });

  after(async () => {
    await stopHarness(harness);
  });

  it('describes itself at GET /api without authentication', async () => {
    const response = await fetch(`${harness.base}/api`);
    assert.equal(response.status, 200);

    const body = (await response.json()) as {
      name: string;
      auth: { versions: number[] };
      types: Record<string, { versions: number[] }>;
    };

    assert.equal(body.name, 'Archive.org Karaoke');
    assert.equal(body.auth.versions.includes(0), true);
    assert.equal(body.types.song?.versions.includes(0), true);
  });

  it('reports health and catalog size', async () => {
    const response = await fetch(`${harness.base}/health`);
    assert.equal(response.status, 200);

    const body = (await response.json()) as { status: string; songs: number };
    assert.equal(body.status, 'ok');
    assert.equal(body.songs, 0); // warmed lazily by the first search
  });

  it('streams only MP3+G pairs as NDJSON', async () => {
    const results = await search(harness.base, 'rick astley');

    assert.equal(results.length, 2);
    const first = results[0] as Record<string, unknown>;

    assert.equal(first.artist, 'Rick Astley');
    assert.equal(first.source, 'Archive.org');
    assert.equal(typeof first.iconUrl, 'string');
    assert.equal('mp3' in first, false, 'internal fields stay off the wire');
    assert.equal('cdg' in first, false);
    assert.equal('baseName' in first, false);
    assert.equal('webpageUrl' in first, false);
    assert.equal('collectionId' in first, false);

    itemId = String(results.find((result) => result.title === 'Never Gonna Give You Up')?.id);
    assert.ok(itemId.length > 0);
  });

  it('cleans karaoke decoration from search results', async () => {
    const results = await search(harness.base, 'back in black');
    const first = results[0] as Record<string, unknown>;

    assert.equal(first.artist, 'AC DC');
    assert.equal(first.title, 'Back in Black');
  });

  it('rejects a blank search query', async () => {
    const response = await fetch(`${harness.base}/api/song/v0/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '   ' }),
    });

    assert.equal(response.status, 400);
  });

  it('downloads both files on fetch and reports completion over SSE', async () => {
    const sse = fetch(`${harness.base}/api/song/v0/status`, {
      headers: { accept: 'text/event-stream' },
      signal: AbortSignal.timeout(10_000),
    });

    const response = await fetch(`${harness.base}/api/song/v0/items/${encodeURIComponent(itemId)}/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: 1, meta: { userId: 42 } }),
    });

    assert.equal(response.status, 202);

    const states = await collectStates(await sse, (state) => state.status === 'complete' || state.status === 'error');
    const last = states.at(-1);

    assert.equal(last?.status, 'complete');
    assert.equal(last?.progress, 1);
    assert.equal(last?.meta?.userId, 42);
    assert.ok(last?.path !== undefined);
    assert.equal(path.dirname(last.path), harness.mediaDir);
    assert.equal(path.basename(last.path), 'Rick Astley - Never Gonna Give You Up.mp3');

    const cdgPath = last.path.replace(/\.mp3$/, '.cdg');
    assert.equal(await fileExists(last.path), true);
    assert.equal(await fileExists(cdgPath), true);

    const mp3Stat = await fs.stat(last.path);
    const cdgStat = await fs.stat(cdgPath);
    assert.equal(mp3Stat.size, 300);
    assert.equal(cdgStat.size, 100);
  });

  it('returns 404 for an item it never saw', async () => {
    for (const id of ['garbage', encodeItemId('UnknownCollection', 'Artist - Song')]) {
      const response = await fetch(`${harness.base}/api/song/v0/items/${encodeURIComponent(id)}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestamp: 1 }),
      });

      assert.equal(response.status, 404, id);
    }
  });

  it('validates the fetch body', async () => {
    for (const body of [{}, { timestamp: -1 }, { timestamp: 'now' }, { timestamp: 1, meta: 'nope' }]) {
      const response = await fetch(`${harness.base}/api/song/v0/items/${encodeURIComponent(itemId)}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
  });

  it('re-emits the completed state on a repeat fetch', async () => {
    const response = await fetch(`${harness.base}/api/song/v0/items/${encodeURIComponent(itemId)}/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: 2 }),
    });
    assert.equal(response.status, 202);

    const state = await readFirstEvent(
      await fetch(`${harness.base}/api/song/v0/status`, {
        headers: { accept: 'text/event-stream' },
        signal: AbortSignal.timeout(5_000),
      }),
    );

    assert.equal(state.status, 'complete');
    assert.equal(state.timestamp, 2);
    assert.equal((harness.downloader as FakeDownloader).downloaded.length, 1, 'no second transfer');
  });

  it('exposes the convenience JSON API', async () => {
    const searchResponse = await fetch(`${harness.base}/search?q=bjork+joga`);
    assert.equal(searchResponse.status, 200);

    const searchBody = (await searchResponse.json()) as { results: Array<{ id: string; artist: string }> };
    assert.equal(searchBody.results[0]?.artist, 'Björk');

    const statusResponse = await fetch(`${harness.base}/status`);
    assert.equal(statusResponse.status, 200);

    const statusBody = (await statusResponse.json()) as { downloads: DownloadState[] };
    assert.ok(statusBody.downloads.length >= 1);

    const fetchResponse = await fetch(`${harness.base}/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: searchBody.results[0]?.id }),
    });
    assert.equal(fetchResponse.status, 202);

    await waitFor(async () => {
      const response = await fetch(`${harness.base}/status`);
      const body = (await response.json()) as { downloads: DownloadState[] };
      const settled = body.downloads.every(
        (download) => download.status === 'complete' || download.status === 'error' || download.status === 'canceled',
      );
      return settled ? true : undefined;
    });
  });
});

describe('cancellation', () => {
  it('moves a running download to canceled', async () => {
    const harness = await startHarness(new SlowDownloader());

    try {
      const [first] = await search(harness.base, 'never gonna give you up');
      const itemId = String(first?.id);

      const started = await fetch(`${harness.base}/api/song/v0/items/${encodeURIComponent(itemId)}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestamp: 1 }),
      });
      assert.equal(started.status, 202);

      await waitFor(async () => {
        const response = await fetch(`${harness.base}/status`);
        const body = (await response.json()) as { downloads: DownloadState[] };
        return body.downloads.find((download) => download.status === 'downloading');
      });

      const canceled = await fetch(`${harness.base}/api/song/v0/items/${encodeURIComponent(itemId)}/cancel`, {
        method: 'POST',
      });
      assert.equal(canceled.status, 202);

      const state = await waitFor(async () => {
        const response = await fetch(`${harness.base}/status`);
        const body = (await response.json()) as { downloads: DownloadState[] };
        return body.downloads.find((download) => download.status === 'canceled');
      });

      assert.equal(state.status, 'canceled');
    } finally {
      await stopHarness(harness);
    }
  });

  it('returns 404 when there is nothing to cancel', async () => {
    const harness = await startHarness();

    try {
      const response = await fetch(`${harness.base}/api/song/v0/items/garbage/cancel`, { method: 'POST' });
      assert.equal(response.status, 404);
    } finally {
      await stopHarness(harness);
    }
  });
});

describe('authentication', () => {
  let harness: Harness;

  before(async () => {
    harness = await startHarness(new FakeDownloader(), { API_KEY: 'top-secret' });
  });

  after(async () => {
    await stopHarness(harness);
  });

  it('still exposes discovery without a token', async () => {
    const response = await fetch(`${harness.base}/api`);
    assert.equal(response.status, 200);
  });

  it('rejects a missing or wrong token with 401 and WWW-Authenticate', async () => {
    const variants: Array<Record<string, string>> = [
      {},
      { authorization: 'Bearer wrong' },
      { authorization: 'top-secret' },
    ];

    for (const headers of variants) {
      const response = await fetch(`${harness.base}/api/song/v0/search`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'test' }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    }
  });

  it('accepts the configured token', async () => {
    const auth = await fetch(`${harness.base}/api/auth/v0`, {
      headers: { authorization: 'Bearer top-secret' },
    });
    assert.equal(auth.status, 204);

    const searchResponse = await fetch(`${harness.base}/api/song/v0/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer top-secret' },
      body: JSON.stringify({ query: 'rick astley' }),
    });
    assert.equal(searchResponse.status, 200);
  });
});

describe('media tracker filtering', () => {
  const trackedUnit = {
    trackedMediaId: 1,
    mediaKind: 'pair',
    status: 'active',
    originalFilename: 'Rick Astley - Never Gonna Give You Up.mp3',
    currentFilename: 'Rick Astley - Never Gonna Give You Up.mp3',
    originalSidecarFilename: 'Rick Astley - Never Gonna Give You Up.cdg',
    currentSidecarFilename: 'Rick Astley - Never Gonna Give You Up.cdg',
    originalArtist: 'Rick Astley',
    originalTitle: 'Never Gonna Give You Up',
    currentArtist: 'Rick Astley',
    currentTitle: 'Never Gonna Give You Up',
    artistTitleKeys: ['rick astley\nnever gonna give you up'],
    filenameKeys: [
      'rick astley never gonna give you up mp3',
      'rick astley never gonna give you up',
      'rick astley never gonna give you up cdg',
    ],
  };

  it('hides search results the tracker already has on disk', async () => {
    const tracker = await listenTracker((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ generatedAt: new Date().toISOString(), units: [trackedUnit] }));
    });

    const harness = await startHarness(new FakeDownloader(), { MEDIA_TRACKER_URL: tracker.base });
    try {
      const results = await search(harness.base, 'rick astley');
      assert.deepEqual(
        results.map((result) => result.title),
        ['Together Forever'],
      );
    } finally {
      await stopHarness(harness);
      await closeServer(tracker.server);
    }
  });

  it('keeps searching, unfiltered, when the tracker is unavailable', async () => {
    const tracker = await listenTracker((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"starting up"}');
    });

    const harness = await startHarness(new FakeDownloader(), { MEDIA_TRACKER_URL: tracker.base });
    try {
      const results = await search(harness.base, 'rick astley');
      assert.equal(results.length, 2);
    } finally {
      await stopHarness(harness);
      await closeServer(tracker.server);
    }
  });
});
