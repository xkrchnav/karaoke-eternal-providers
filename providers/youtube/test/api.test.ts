import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { Express } from 'express';

import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { DownloadCanceledError, type DownloadHooks, type Downloader } from '../src/downloader.js';
import type { SongItem, DownloadState } from '../src/types.js';
import { fileExists } from '../src/util.js';

const VIDEO_ID = 'dQw4w9WgXcQ';

const ITEM: SongItem = {
  id: VIDEO_ID,
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  source: 'YouTube',
  iconUrl: 'https://www.youtube.com/favicon.ico',
  duration: 213,
  webpageUrl: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
};

class FakeDownloader implements Downloader {
  readonly queries: string[] = [];
  /** Where the provider asked each download to be published. */
  readonly targets: Array<{ directory: string; filename: string }> = [];

  async search(query: string): Promise<SongItem[]> {
    this.queries.push(query);
    return [ITEM, { ...ITEM, id: 'abcdefghijk', title: 'Together Forever' }];
  }

  async probe(id: string): Promise<SongItem> {
    if (id !== VIDEO_ID) throw new Error(`unknown video ${id}`);
    return ITEM;
  }

  async download(_item: SongItem, hooks: DownloadHooks): Promise<{ path: string }> {
    this.targets.push({ directory: hooks.directory, filename: hooks.filename });
    hooks.onProgress(0.5, 12);
    const target = path.join(hooks.directory, hooks.filename);
    await fs.writeFile(target, 'fake media');
    return { path: target };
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
    return { path: path.join(hooks.directory, hooks.filename) };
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

async function streamedSearch(base: string, query: string): Promise<Array<Record<string, unknown>>> {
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

describe('Song Provider API', () => {
  let mediaDir: string;
  let config: Config;
  let downloader: FakeDownloader;
  let server: Server;
  let base: string;

  before(async () => {
    mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-api-'));
    config = loadConfig({
      MEDIA_ROOT: mediaDir,
      TMP_DIR: path.join(mediaDir, '.tmp'),
      LOG_LEVEL: 'silent',
    });

    downloader = new FakeDownloader();
    const { app } = createApp({ config, downloader });
    ({ server, base } = await listen(app));
  });

  after(async () => {
    server.close();
    await fs.rm(mediaDir, { recursive: true, force: true });
  });

  it('describes itself at GET /api without authentication', async () => {
    const response = await fetch(`${base}/api`);
    assert.equal(response.status, 200);

    const body = (await response.json()) as {
      name: string;
      auth: { versions: number[] };
      types: Record<string, { versions: number[] }>;
    };

    assert.equal(body.auth.versions.includes(0), true);
    assert.equal(body.types.song?.versions.includes(0), true);
  });

  it('streams search results as NDJSON', async () => {
    const response = await fetch(`${base}/api/song/v0/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'never gonna give you up' }),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/x-ndjson/);

    const text = await response.text();
    const results = text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .flatMap((line) => JSON.parse(line) as unknown[]);

    assert.ok(results.length >= 1, 'expected at least one result');
    const first = results[0] as Record<string, unknown>;
    assert.equal(first.id, VIDEO_ID);
    assert.equal(first.title, ITEM.title);
    assert.equal(typeof first.iconUrl, 'string');
    assert.equal('webpageUrl' in first, false, 'internal fields stay off the wire');
  });

  it('rejects a blank search query', async () => {
    const response = await fetch(`${base}/api/song/v0/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '   ' }),
    });

    assert.equal(response.status, 400);
  });

  it('downloads an item on fetch and reports completion over SSE', async () => {
    const sse = fetch(`${base}/api/song/v0/status`, {
      headers: { accept: 'text/event-stream' },
      signal: AbortSignal.timeout(10_000),
    });

    const response = await fetch(`${base}/api/song/v0/items/${VIDEO_ID}/fetch`, {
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
    assert.equal(path.dirname(last.path), mediaDir);
    assert.equal(await fileExists(last.path), true);
    assert.deepEqual(downloader.targets.at(-1), {
      directory: mediaDir,
      filename: 'Rick Astley - Never Gonna Give You Up.mp4',
    });
  });

  it('returns 404 for an item it never saw', async () => {
    const response = await fetch(`${base}/api/song/v0/items/AAAAAAAAAAA/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: 1 }),
    });

    assert.equal(response.status, 404);
  });

  it('validates the fetch body', async () => {
    for (const body of [{}, { timestamp: -1 }, { timestamp: 'now' }, { timestamp: 1, meta: 'nope' }]) {
      const response = await fetch(`${base}/api/song/v0/items/${VIDEO_ID}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
  });

  it('re-emits the completed state on a repeat fetch', async () => {
    const response = await fetch(`${base}/api/song/v0/items/${VIDEO_ID}/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: 2 }),
    });
    assert.equal(response.status, 202);

    const state = await readFirstEvent(
      await fetch(`${base}/api/song/v0/status`, {
        headers: { accept: 'text/event-stream' },
        signal: AbortSignal.timeout(5_000),
      }),
    );

    assert.equal(state.status, 'complete');
    assert.equal(state.timestamp, 2);
  });

  it('exposes the convenience JSON API', async () => {
    const search = await fetch(`${base}/search?q=rick+astley`);
    assert.equal(search.status, 200);
    const body = (await search.json()) as { results: { id: string }[] };
    assert.equal(body.results[0]?.id, VIDEO_ID);

    const status = await fetch(`${base}/status`);
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { downloads: DownloadState[] };
    assert.ok(statusBody.downloads.length >= 1);
  });
});

describe('convenience fetch', () => {
  let mediaDir: string;
  let downloader: FakeDownloader;
  let server: Server;
  let base: string;

  before(async () => {
    mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-legacy-fetch-'));
    const config = loadConfig({ MEDIA_ROOT: mediaDir, TMP_DIR: path.join(mediaDir, '.tmp'), LOG_LEVEL: 'silent' });
    downloader = new FakeDownloader();
    ({ server, base } = await listen(createApp({ config, downloader }).app));
  });

  after(async () => {
    await closeServer(server);
    await fs.rm(mediaDir, { recursive: true, force: true });
  });

  const postFetch = (body: Record<string, unknown>): Promise<Response> =>
    fetch(`${base}/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('rejects destinationPath, which could name an existing library file', async () => {
    for (const destinationPath of ['Rick Astley - Never Gonna Give You Up.mp4', '../outside.mp4', '']) {
      const response = await postFetch({ id: VIDEO_ID, destinationPath });
      assert.equal(response.status, 400, destinationPath);
      assert.match(response.headers.get('content-type') ?? '', /text\/plain/);
      assert.match(await response.text(), /destinationPath is no longer supported/);
    }
    assert.equal(downloader.targets.length, 0);
  });

  it('rejects a filename with folders or a non-MP4 extension', async () => {
    for (const filename of ['nested/song.mp4', '..\\song.mp4', 'x.mkv', 'x.cdg']) {
      const response = await postFetch({ id: VIDEO_ID, filename });
      assert.equal(response.status, 400, filename);
      assert.match(response.headers.get('content-type') ?? '', /text\/plain/);
      assert.match(await response.text(), /filename/);
    }
    assert.equal(downloader.targets.length, 0);
  });

  it('publishes a plain, sanitized filename inside MEDIA_ROOT', async () => {
    const response = await postFetch({ id: VIDEO_ID, filename: 'My: Song?.MP4' });
    assert.equal(response.status, 202);

    const state = await waitFor(async () => {
      const status = await fetch(`${base}/status?id=${VIDEO_ID}`);
      const body = (await status.json()) as { downloads: DownloadState[] };
      return body.downloads.find((download) => download.status === 'complete');
    });

    assert.deepEqual(downloader.targets, [{ directory: mediaDir, filename: 'My Song.mp4' }]);
    assert.equal(state.path, path.join(mediaDir, 'My Song.mp4'));
  });
});

describe('cancellation', () => {
  it('moves a running download to canceled', async () => {
    const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-cancel-'));
    const config = loadConfig({
      MEDIA_ROOT: mediaDir,
      TMP_DIR: path.join(mediaDir, '.tmp'),
      LOG_LEVEL: 'silent',
    });

    const { app } = createApp({ config, downloader: new SlowDownloader() });
    const { server, base } = await listen(app);

    try {
      const started = await fetch(`${base}/api/song/v0/items/${VIDEO_ID}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timestamp: 1 }),
      });
      assert.equal(started.status, 202);

      await waitFor(async () => {
        const response = await fetch(`${base}/status`);
        const body = (await response.json()) as { downloads: DownloadState[] };
        return body.downloads.find((download) => download.status === 'downloading');
      });

      const canceled = await fetch(`${base}/api/song/v0/items/${VIDEO_ID}/cancel`, { method: 'POST' });
      assert.equal(canceled.status, 202);

      const state = await waitFor(async () => {
        const response = await fetch(`${base}/status`);
        const body = (await response.json()) as { downloads: DownloadState[] };
        return body.downloads.find((download) => download.status === 'canceled');
      });

      assert.equal(state.status, 'canceled');
    } finally {
      server.close();
      await fs.rm(mediaDir, { recursive: true, force: true });
    }
  });

  it('returns 404 when there is nothing to cancel', async () => {
    const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-cancel404-'));
    const config = loadConfig({ MEDIA_ROOT: mediaDir, LOG_LEVEL: 'silent' });
    const { app } = createApp({ config, downloader: new FakeDownloader() });
    const { server, base } = await listen(app);

    try {
      const response = await fetch(`${base}/api/song/v0/items/${VIDEO_ID}/cancel`, { method: 'POST' });
      assert.equal(response.status, 404);
    } finally {
      server.close();
      await fs.rm(mediaDir, { recursive: true, force: true });
    }
  });
});

describe('authentication', () => {
  let server: Server;
  let base: string;
  let mediaDir: string;

  before(async () => {
    mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-auth-'));
    const config = loadConfig({ MEDIA_ROOT: mediaDir, API_KEY: 'top-secret', LOG_LEVEL: 'silent' });
    const { app } = createApp({ config, downloader: new FakeDownloader() });
    ({ server, base } = await listen(app));
  });

  after(async () => {
    server.close();
    await fs.rm(mediaDir, { recursive: true, force: true });
  });

  it('still exposes discovery without a token', async () => {
    const response = await fetch(`${base}/api`);
    assert.equal(response.status, 200);
  });

  it('rejects a missing or wrong token with 401 and WWW-Authenticate', async () => {
    const variants: Array<Record<string, string>> = [
      {},
      { authorization: 'Bearer wrong' },
      { authorization: 'top-secret' },
    ];

    for (const headers of variants) {
      const response = await fetch(`${base}/api/song/v0/search`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'test' }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    }
  });

  it('accepts the configured token and answers the auth check', async () => {
    const response = await fetch(`${base}/api/auth/v0`, {
      headers: { authorization: 'Bearer top-secret' },
    });
    assert.equal(response.status, 204);
  });

  it('serves search with a valid token', async () => {
    const response = await fetch(`${base}/api/song/v0/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer top-secret' },
      body: JSON.stringify({ query: 'test' }),
    });
    assert.equal(response.status, 200);
  });
});

describe('media tracker filtering', () => {
  const trackedUnit = {
    trackedMediaId: 1,
    mediaKind: 'single',
    status: 'active',
    originalFilename: 'Rick Astley - Never Gonna Give You Up.mp4',
    currentFilename: 'Rick Astley - Never Gonna Give You Up.mp4',
    originalSidecarFilename: null,
    currentSidecarFilename: null,
    originalArtist: 'Rick Astley',
    originalTitle: 'Never Gonna Give You Up',
    currentArtist: 'Rick Astley',
    currentTitle: 'Never Gonna Give You Up',
    artistTitleKeys: ['rick astley\nnever gonna give you up'],
    filenameKeys: ['rick astley never gonna give you up mp4', 'rick astley never gonna give you up'],
  };

  async function searchWithTracker(mediaTrackerUrl: string): Promise<Array<Record<string, unknown>>> {
    const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-tracker-'));
    const config = loadConfig({
      MEDIA_ROOT: mediaDir,
      TMP_DIR: path.join(mediaDir, '.tmp'),
      LOG_LEVEL: 'silent',
      MEDIA_TRACKER_URL: mediaTrackerUrl,
    });
    const { app } = createApp({ config, downloader: new FakeDownloader() });
    const { server, base } = await listen(app);

    try {
      return await streamedSearch(base, 'rick astley');
    } finally {
      await closeServer(server);
      await fs.rm(mediaDir, { recursive: true, force: true });
    }
  }

  it('hides search results the tracker already has on disk', async () => {
    const tracker = await listenTracker((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ generatedAt: new Date().toISOString(), units: [trackedUnit] }));
    });

    try {
      const results = await searchWithTracker(tracker.base);
      assert.deepEqual(
        results.map((result) => result.title),
        ['Together Forever'],
      );
    } finally {
      await closeServer(tracker.server);
    }
  });

  it('keeps searching, unfiltered, when the tracker is unavailable', async () => {
    const tracker = await listenTracker((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"starting up"}');
    });

    try {
      const results = await searchWithTracker(tracker.base);
      assert.equal(results.length, 2);
    } finally {
      await closeServer(tracker.server);
    }
  });
});
