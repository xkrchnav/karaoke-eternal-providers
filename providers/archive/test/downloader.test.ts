import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { loadConfig } from '../src/config.js';
import {
  ArchiveDownloader,
  cleanupStaleJobs,
  DownloadCanceledError,
} from '../src/downloader.js';
import type { SongItem } from '../src/types.js';
import { encodeItemId, fileExists } from '../src/util.js';

const MP3_BYTES = Buffer.alloc(256 * 1024, 7);
const CDG_BYTES = Buffer.alloc(64 * 1024, 3);

function md5(buffer: Buffer): string {
  return createHash('md5').update(buffer).digest('hex');
}

interface RequestRecord {
  path: string;
  range?: string;
}

interface TestServer {
  server: http.Server;
  base: string;
  requests: RequestRecord[];
}

interface ServerOptions {
  files: Record<string, Buffer>;
  /** Return 503 this many times before serving the path. */
  failures?: Record<string, number>;
  /** Abort the first response for this path after half the bytes. */
  truncateFirst?: string;
  /** Stream this path slowly, in chunks. */
  slow?: string;
}

async function startServer(options: ServerOptions): Promise<TestServer> {
  const requests: RequestRecord[] = [];
  const failures = { ...(options.failures ?? {}) };
  let truncated = false;
  const slowTimers = new Set<NodeJS.Timeout>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    requests.push({ path: pathname, ...(req.headers.range === undefined ? {} : { range: req.headers.range }) });

    const body = options.files[pathname];
    if (body === undefined) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    const remaining = failures[pathname] ?? 0;
    if (remaining > 0) {
      failures[pathname] = remaining - 1;
      res.writeHead(503, { 'retry-after': '0' });
      res.end('try again');
      return;
    }

    if (options.truncateFirst === pathname && !truncated) {
      truncated = true;
      res.writeHead(200, { 'content-length': String(body.length) });
      res.end(body.subarray(0, Math.floor(body.length / 2)));
      return;
    }

    if (options.slow === pathname) {
      res.writeHead(200, { 'content-length': String(body.length), 'accept-ranges': 'bytes' });
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= body.length) {
          clearInterval(timer);
          slowTimers.delete(timer);
          res.end();
          return;
        }
        const chunk = body.subarray(offset, Math.min(body.length, offset + 4 * 1024));
        offset += chunk.length;
        res.write(chunk);
      }, 10);
      slowTimers.add(timer);
      res.on('close', () => {
        clearInterval(timer);
        slowTimers.delete(timer);
      });
      return;
    }

    const range = req.headers.range;
    if (range !== undefined) {
      const match = /^bytes=(\d+)-$/.exec(range);
      const start = match?.[1] === undefined ? 0 : Number(match[1]);

      if (Number.isFinite(start) && start < body.length) {
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': String(body.length - start),
          'content-range': `bytes ${start}-${body.length - 1}/${body.length}`,
          'accept-ranges': 'bytes',
        });
        res.end(body.subarray(start));
        return;
      }
    }

    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
      'accept-ranges': 'bytes',
    });
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.on('close', () => {
    for (const timer of slowTimers) clearInterval(timer);
  });

  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}`, requests };
}

async function closeServer(testServer: TestServer): Promise<void> {
  testServer.server.closeAllConnections();
  await new Promise<void>((resolve) => testServer.server.close(() => resolve()));
}

function makeItem(options: {
  mp3Name: string;
  cdgName: string;
  mp3?: Buffer;
  cdg?: Buffer;
}): SongItem {
  const mp3 = options.mp3 ?? MP3_BYTES;
  const cdg = options.cdg ?? CDG_BYTES;
  const baseName = 'Test Artist - Test Song';

  return {
    id: encodeItemId('TestItem', baseName),
    title: 'Test Song',
    artist: 'Test Artist',
    source: 'Archive.org',
    iconUrl: 'https://archive.org/favicon.ico',
    collectionId: 'TestItem',
    collectionTitle: 'Test Item',
    baseName,
    mp3: { name: options.mp3Name, size: mp3.length, md5: md5(mp3) },
    cdg: { name: options.cdgName, size: cdg.length, md5: md5(cdg) },
    webpageUrl: 'https://archive.org/details/TestItem',
  };
}

const mediaRoots: string[] = [];

async function makeMediaRoot(): Promise<string> {
  const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-download-'));
  mediaRoots.push(mediaRoot);
  return mediaRoot;
}

function configFor(mediaRoot: string, env: Record<string, string> = {}) {
  return loadConfig({
    MEDIA_ROOT: mediaRoot,
    TMP_DIR: path.join(mediaRoot, '.tmp'),
    LOG_LEVEL: 'silent',
    DOWNLOAD_RETRIES: '1',
    ...env,
  });
}

afterEach(async () => {
  for (const mediaRoot of mediaRoots.splice(0)) {
    await fs.rm(mediaRoot, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('ArchiveDownloader', () => {
  it('downloads and verifies both halves of the pair', async () => {
    const testServer = await startServer({
      files: { '/media/song.mp3': MP3_BYTES, '/media/song.cdg': CDG_BYTES },
    });

    try {
      const mediaRoot = await makeMediaRoot();
      const downloader = new ArchiveDownloader(configFor(mediaRoot), undefined, {
        downloadUrl: (_identifier, name) => `${testServer.base}/${name}`,
      });

      const destinationPath = path.join(mediaRoot, 'Test Artist - Test Song.mp3');
      const progress: number[] = [];
      const phases: string[] = [];

      const result = await downloader.download(
        makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }),
        {
          destinationPath,
          signal: new AbortController().signal,
          onProgress: (value) => progress.push(value),
          onPhase: (phase) => phases.push(phase),
        },
      );

      assert.equal(result.path, destinationPath);
      assert.equal(await fileExists(destinationPath), true);
      assert.equal(await fileExists(destinationPath.replace(/\.mp3$/, '.cdg')), true);
      assert.equal((await fs.stat(destinationPath)).size, MP3_BYTES.length);
      assert.equal((await fs.stat(destinationPath.replace(/\.mp3$/, '.cdg'))).size, CDG_BYTES.length);

      assert.deepEqual(phases, ['processing']);
      assert.ok(progress.length > 0);
      assert.equal(progress.at(-1), 1);
      for (let i = 1; i < progress.length; i += 1) {
        assert.ok((progress[i] ?? 0) >= (progress[i - 1] ?? 0), 'progress must not decrease');
      }

      assert.equal(testServer.requests.filter((request) => request.path.endsWith('.cdg')).length, 1);
    } finally {
      await closeServer(testServer);
    }
  });

  it('retries a transient failure and resumes a truncated transfer', async () => {
    const testServer = await startServer({
      files: { '/media/song.mp3': MP3_BYTES, '/media/song.cdg': CDG_BYTES },
      failures: { '/media/song.mp3': 1 },
    });

    try {
      const mediaRoot = await makeMediaRoot();
      const downloader = new ArchiveDownloader(configFor(mediaRoot), undefined, {
        downloadUrl: (_identifier, name) => `${testServer.base}/${name}`,
      });

      const destinationPath = path.join(mediaRoot, 'Test Artist - Test Song.mp3');
      await downloader.download(makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }), {
        destinationPath,
        signal: new AbortController().signal,
        onProgress: () => undefined,
        onPhase: () => undefined,
      });

      const mp3Requests = testServer.requests.filter((request) => request.path === '/media/song.mp3');
      assert.equal(mp3Requests.length, 2);
      assert.equal((await fs.stat(destinationPath)).size, MP3_BYTES.length);
    } finally {
      await closeServer(testServer);
    }
  });

  it('resumes a partially received file with a Range request', async () => {
    const testServer = await startServer({
      files: { '/media/song.mp3': MP3_BYTES, '/media/song.cdg': CDG_BYTES },
      truncateFirst: '/media/song.mp3',
    });

    try {
      const mediaRoot = await makeMediaRoot();
      const downloader = new ArchiveDownloader(configFor(mediaRoot, { DOWNLOAD_RETRIES: '2' }), undefined, {
        downloadUrl: (_identifier, name) => `${testServer.base}/${name}`,
      });

      const destinationPath = path.join(mediaRoot, 'Test Artist - Test Song.mp3');
      await downloader.download(makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }), {
        destinationPath,
        signal: new AbortController().signal,
        onProgress: () => undefined,
        onPhase: () => undefined,
      });

      const mp3Requests = testServer.requests.filter((request) => request.path === '/media/song.mp3');
      assert.equal(mp3Requests.length, 2);
      assert.equal(mp3Requests[1]?.range, `bytes=${Math.floor(MP3_BYTES.length / 2)}-`);
      assert.equal((await fs.stat(destinationPath)).size, MP3_BYTES.length);
    } finally {
      await closeServer(testServer);
    }
  });

  it('rejects a checksum mismatch without publishing files', async () => {
    const testServer = await startServer({
      files: { '/media/song.mp3': MP3_BYTES, '/media/song.cdg': CDG_BYTES },
    });

    try {
      const mediaRoot = await makeMediaRoot();
      const downloader = new ArchiveDownloader(configFor(mediaRoot, { DOWNLOAD_RETRIES: '0' }), undefined, {
        downloadUrl: (_identifier, name) => `${testServer.base}/${name}`,
      });

      const item = makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' });
      item.mp3.md5 = '0'.repeat(32);

      const destinationPath = path.join(mediaRoot, 'Test Artist - Test Song.mp3');

      await assert.rejects(
        downloader.download(item, {
          destinationPath,
          signal: new AbortController().signal,
          onProgress: () => undefined,
          onPhase: () => undefined,
        }),
        /checksum|MD5/i,
      );

      assert.equal(await fileExists(destinationPath), false);
      assert.equal(await fileExists(destinationPath.replace(/\.mp3$/, '.cdg')), false);
    } finally {
      await closeServer(testServer);
    }
  });

  it('cancels a slow transfer and leaves the library untouched', async () => {
    const testServer = await startServer({
      files: { '/media/song.mp3': MP3_BYTES, '/media/song.cdg': CDG_BYTES },
      slow: '/media/song.mp3',
    });

    try {
      const mediaRoot = await makeMediaRoot();
      const downloader = new ArchiveDownloader(configFor(mediaRoot), undefined, {
        downloadUrl: (_identifier, name) => `${testServer.base}/${name}`,
      });

      const controller = new AbortController();
      const destinationPath = path.join(mediaRoot, 'Test Artist - Test Song.mp3');

      await assert.rejects(
        downloader.download(makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }), {
          destinationPath,
          signal: controller.signal,
          onProgress: (progress) => {
            if (progress > 0.05) controller.abort();
          },
          onPhase: () => undefined,
        }),
        DownloadCanceledError,
      );

      assert.equal(await fileExists(destinationPath), false);
      assert.equal(await fileExists(destinationPath.replace(/\.mp3$/, '.cdg')), false);
    } finally {
      await closeServer(testServer);
    }
  });
});

describe('cleanupStaleJobs', () => {
  it('removes only old job directories', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-jobs-'));

    try {
      const old = path.join(tempDir, 'job-old');
      const fresh = path.join(tempDir, 'job-fresh');
      await fs.mkdir(old);
      await fs.mkdir(fresh);
      await fs.writeFile(path.join(old, 'audio.mp3'), 'x');

      const oldTime = new Date(Date.now() - 2 * 3_600_000);
      await fs.utimes(old, oldTime, oldTime);

      assert.equal(await cleanupStaleJobs(tempDir, 3_600_000), 1);
      assert.equal(await fileExists(path.join(old, 'audio.mp3')), false);
      assert.equal((await fs.stat(fresh)).isDirectory(), true);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
