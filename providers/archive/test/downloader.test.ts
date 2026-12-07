import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { loadConfig } from '../src/config.js';
import {
  ArchiveDownloader,
  cleanupStaleJobs,
  DownloadCanceledError,
  type DownloadHooks,
} from '../src/downloader.js';
import type { PublishOverrides } from '../src/publish.js';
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

const BASE = 'Test Artist - Test Song';
const OTHER_MP3_BYTES = Buffer.alloc(200 * 1024, 9);
const OTHER_CDG_BYTES = Buffer.alloc(32 * 1024, 5);

const PAIR_FILES: Record<string, Buffer> = {
  '/media/song.mp3': MP3_BYTES,
  '/media/song.cdg': CDG_BYTES,
  '/other/song.mp3': OTHER_MP3_BYTES,
  '/other/song.cdg': OTHER_CDG_BYTES,
};

function firstItem(): SongItem {
  return makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' });
}

/** Another upload of the same song: same artist and title, different files. */
function secondItem(): SongItem {
  return makeItem({ mp3Name: 'other/song.mp3', cdgName: 'other/song.cdg', mp3: OTHER_MP3_BYTES, cdg: OTHER_CDG_BYTES });
}

function downloaderFor(
  mediaRoot: string,
  testServer: TestServer,
  options: { env?: Record<string, string>; publish?: PublishOverrides } = {},
): ArchiveDownloader {
  return new ArchiveDownloader(configFor(mediaRoot, options.env), undefined, {
    downloadUrl: (_identifier, name) => `${testServer.base}/${name}`,
    publish: options.publish,
  });
}

function hooksFor(mediaRoot: string, overrides: Partial<DownloadHooks> = {}): DownloadHooks {
  return {
    directory: mediaRoot,
    baseName: BASE,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    onPhase: () => undefined,
    ...overrides,
  };
}

/** Everything in the library except TMP_DIR, sorted; leftover staging files would show up here. */
async function libraryEntries(mediaRoot: string): Promise<string[]> {
  return (await fs.readdir(mediaRoot)).filter((name) => name !== '.tmp').sort();
}

type LinkFn = (from: string, to: string) => Promise<void>;

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated failure`), { code });
}

/**
 * Every publication test runs with real hard links, on a filesystem that cannot create them, and on
 * one that reports a different inode for each link (CIFS with `noserverino`), simulated by a copy.
 */
const PUBLISH_MODES: Array<{ name: string; link: LinkFn }> = [
  { name: 'hard links', link: (from, to) => fs.link(from, to) },
  {
    name: 'no hard links',
    link: async () => {
      throw errno('EPERM');
    },
  },
  {
    name: 'a different inode per link',
    link: (from, to) => fs.copyFile(from, to, fs.constants.COPYFILE_EXCL),
  },
];

/** Holds the first `parties` link calls until all of them have arrived, so those jobs race for one name. */
function racingLink(parties: number, link: LinkFn): LinkFn {
  let arrived = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return async (from, to) => {
    if (arrived < parties) {
      arrived += 1;
      if (arrived === parties) release();
      await gate;
    }
    await link(from, to);
  };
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
      const downloader = downloaderFor(mediaRoot, testServer);

      const progress: number[] = [];
      const phases: string[] = [];

      const result = await downloader.download(
        makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }),
        hooksFor(mediaRoot, {
          onProgress: (value) => progress.push(value),
          onPhase: (phase) => phases.push(phase),
        }),
      );

      assert.equal(result.path, path.join(mediaRoot, `${BASE}.mp3`));
      assert.deepEqual(await fs.readFile(result.path), MP3_BYTES);
      assert.deepEqual(await fs.readFile(path.join(mediaRoot, `${BASE}.cdg`)), CDG_BYTES);
      // Exactly the pair: no staging file is left in the library and the job directory is gone.
      assert.deepEqual(await libraryEntries(mediaRoot), [`${BASE}.cdg`, `${BASE}.mp3`]);
      assert.deepEqual(await fs.readdir(path.join(mediaRoot, '.tmp')), []);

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
      const result = await downloaderFor(mediaRoot, testServer).download(
        makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }),
        hooksFor(mediaRoot),
      );

      const mp3Requests = testServer.requests.filter((request) => request.path === '/media/song.mp3');
      assert.equal(mp3Requests.length, 2);
      assert.equal((await fs.stat(result.path)).size, MP3_BYTES.length);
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
      const result = await downloaderFor(mediaRoot, testServer, { env: { DOWNLOAD_RETRIES: '2' } }).download(
        makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }),
        hooksFor(mediaRoot),
      );

      const mp3Requests = testServer.requests.filter((request) => request.path === '/media/song.mp3');
      assert.equal(mp3Requests.length, 2);
      assert.equal(mp3Requests[1]?.range, `bytes=${Math.floor(MP3_BYTES.length / 2)}-`);
      assert.equal((await fs.stat(result.path)).size, MP3_BYTES.length);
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
      const downloader = downloaderFor(mediaRoot, testServer, { env: { DOWNLOAD_RETRIES: '0' } });

      const item = makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' });
      item.mp3.md5 = '0'.repeat(32);

      await assert.rejects(downloader.download(item, hooksFor(mediaRoot)), /checksum|MD5/i);

      assert.deepEqual(await libraryEntries(mediaRoot), []);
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
      const controller = new AbortController();

      await assert.rejects(
        downloaderFor(mediaRoot, testServer).download(
          makeItem({ mp3Name: 'media/song.mp3', cdgName: 'media/song.cdg' }),
          hooksFor(mediaRoot, {
            signal: controller.signal,
            onProgress: (progress) => {
              if (progress > 0.05) controller.abort();
            },
          }),
        ),
        DownloadCanceledError,
      );

      assert.deepEqual(await libraryEntries(mediaRoot), []);
    } finally {
      await closeServer(testServer);
    }
  });
});

for (const mode of PUBLISH_MODES) {
  describe(`publication with ${mode.name}`, () => {
    let testServer: TestServer;

    before(async () => {
      testServer = await startServer({ files: PAIR_FILES });
    });

    after(async () => {
      await closeServer(testServer);
    });

    it('publishes as " (2)" next to a lone .mp3 or .cdg and leaves that file untouched', async () => {
      for (const extension of ['.mp3', '.cdg']) {
        const mediaRoot = await makeMediaRoot();
        const existing = path.join(mediaRoot, `${BASE}${extension}`);
        await fs.writeFile(existing, 'somebody else');

        const result = await downloaderFor(mediaRoot, testServer, { publish: { link: mode.link } }).download(
          firstItem(),
          hooksFor(mediaRoot),
        );

        assert.equal(result.path, path.join(mediaRoot, `${BASE} (2).mp3`));
        assert.deepEqual(await fs.readFile(result.path), MP3_BYTES);
        assert.deepEqual(await fs.readFile(path.join(mediaRoot, `${BASE} (2).cdg`)), CDG_BYTES);
        assert.equal(await fs.readFile(existing, 'utf8'), 'somebody else', extension);
        assert.deepEqual(
          await libraryEntries(mediaRoot),
          [`${BASE} (2).cdg`, `${BASE} (2).mp3`, `${BASE}${extension}`].sort(),
        );
      }
    });

    it('publishes two concurrent downloads of the same song under distinct names', { timeout: 30_000 }, async () => {
      const mediaRoot = await makeMediaRoot();
      const downloader = downloaderFor(mediaRoot, testServer, { publish: { link: racingLink(2, mode.link) } });
      const items = [firstItem(), secondItem()];

      const results = await Promise.all(items.map((item) => downloader.download(item, hooksFor(mediaRoot))));

      assert.deepEqual(
        results.map((result) => path.basename(result.path)).sort(),
        [`${BASE} (2).mp3`, `${BASE}.mp3`].sort(),
      );

      // Each MP3 sits next to the CDG of the same upload: the pairs were not mixed or replaced.
      const expected = [
        [MP3_BYTES, CDG_BYTES],
        [OTHER_MP3_BYTES, OTHER_CDG_BYTES],
      ];
      for (const [index, result] of results.entries()) {
        assert.deepEqual(await fs.readFile(result.path), expected[index]?.[0]);
        assert.deepEqual(await fs.readFile(result.path.replace(/\.mp3$/, '.cdg')), expected[index]?.[1]);
      }
      assert.equal((await libraryEntries(mediaRoot)).length, 4);
    });

    it('takes its CDG back when the MP3 name is claimed after the check', async () => {
      const mediaRoot = await makeMediaRoot();
      const claimedMp3 = path.join(mediaRoot, `${BASE}.mp3`);

      let claimed = false;
      const link: LinkFn = async (from, to) => {
        if (!claimed && to === claimedMp3) {
          claimed = true;
          await fs.writeFile(claimedMp3, 'another writer');
        }
        await mode.link(from, to);
      };

      const result = await downloaderFor(mediaRoot, testServer, { publish: { link } }).download(
        firstItem(),
        hooksFor(mediaRoot),
      );

      assert.equal(result.path, path.join(mediaRoot, `${BASE} (2).mp3`));
      assert.equal(await fs.readFile(claimedMp3, 'utf8'), 'another writer');
      assert.deepEqual(await fs.readFile(path.join(mediaRoot, `${BASE} (2).cdg`)), CDG_BYTES);
      assert.deepEqual(
        await libraryEntries(mediaRoot),
        [`${BASE} (2).cdg`, `${BASE} (2).mp3`, `${BASE}.mp3`].sort(),
      );
    });

    it('never follows or replaces a symlink planted at a candidate name', async (t) => {
      const mediaRoot = await makeMediaRoot();
      const outside = await makeMediaRoot();
      const victim = path.join(outside, 'victim.mp3');
      const missing = path.join(outside, 'written-through-a-symlink.cdg');
      await fs.writeFile(victim, 'victim');

      const danglingLink = path.join(mediaRoot, `${BASE}.cdg`);
      const victimLink = path.join(mediaRoot, `${BASE} (2).mp3`);
      try {
        await fs.symlink(missing, danglingLink, 'file');
        await fs.symlink(victim, victimLink, 'file');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        t.skip('creating symlinks needs extra privileges on this Windows host');
        return;
      }

      const result = await downloaderFor(mediaRoot, testServer, { publish: { link: mode.link } }).download(
        firstItem(),
        hooksFor(mediaRoot),
      );

      assert.equal(result.path, path.join(mediaRoot, `${BASE} (3).mp3`));
      assert.deepEqual(await fs.readFile(result.path), MP3_BYTES);
      assert.deepEqual(await fs.readFile(path.join(mediaRoot, `${BASE} (3).cdg`)), CDG_BYTES);

      await assert.rejects(fs.lstat(missing), { code: 'ENOENT' });
      assert.equal(await fs.readFile(victim, 'utf8'), 'victim');
      assert.equal(await fs.readlink(danglingLink), missing);
      assert.equal(await fs.readlink(victimLink), victim);
      assert.deepEqual(
        await libraryEntries(mediaRoot),
        [`${BASE} (2).mp3`, `${BASE} (3).cdg`, `${BASE} (3).mp3`, `${BASE}.cdg`].sort(),
      );
    });

    it('a failed MP3 placement takes back only its own CDG', async () => {
      const mediaRoot = await makeMediaRoot();
      const unrelatedCdg = path.join(mediaRoot, `${BASE}.cdg`);
      const unrelatedStaging = path.join(mediaRoot, `.karaoke-archive-${randomUUID()}.part`);
      await fs.writeFile(unrelatedCdg, 'unrelated song');
      await fs.writeFile(unrelatedStaging, 'another transfer');

      const link: LinkFn = async (from, to) => {
        if (to.endsWith('.mp3')) throw errno('EIO');
        await mode.link(from, to);
      };

      await assert.rejects(
        downloaderFor(mediaRoot, testServer, { publish: { link } }).download(firstItem(), hooksFor(mediaRoot)),
        /EIO/,
      );

      // The job had placed `(2).cdg`; only that name is gone again.
      assert.equal(await fs.readFile(unrelatedCdg, 'utf8'), 'unrelated song');
      assert.equal(await fs.readFile(unrelatedStaging, 'utf8'), 'another transfer');
      assert.deepEqual(await libraryEntries(mediaRoot), [path.basename(unrelatedStaging), `${BASE}.cdg`].sort());
      assert.deepEqual(await fs.readdir(path.join(mediaRoot, '.tmp')), []);
    });

    it('a failed transfer never deletes a file that replaced its CDG', async () => {
      const mediaRoot = await makeMediaRoot();
      const cdgPath = path.join(mediaRoot, `${BASE}.cdg`);

      const link: LinkFn = async (from, to) => {
        if (to.endsWith('.mp3')) {
          // Another writer replaces the CDG this job has just published, then the MP3 placement fails.
          const replacement = path.join(mediaRoot, 'replacement.tmp');
          await fs.writeFile(replacement, 'another transfer');
          await fs.rename(replacement, cdgPath);
          throw errno('EIO');
        }
        await mode.link(from, to);
      };

      await assert.rejects(
        downloaderFor(mediaRoot, testServer, { publish: { link } }).download(firstItem(), hooksFor(mediaRoot)),
        /EIO/,
      );

      assert.equal(await fs.readFile(cdgPath, 'utf8'), 'another transfer');
      assert.deepEqual(await libraryEntries(mediaRoot), [`${BASE}.cdg`]);
    });

    it('cancellation during publication takes back everything it placed', async () => {
      const mediaRoot = await makeMediaRoot();
      const controller = new AbortController();

      const link: LinkFn = async (from, to) => {
        if (to.endsWith('.mp3')) controller.abort();
        await mode.link(from, to);
      };

      await assert.rejects(
        downloaderFor(mediaRoot, testServer, { publish: { link } }).download(
          firstItem(),
          hooksFor(mediaRoot, { signal: controller.signal }),
        ),
        DownloadCanceledError,
      );

      assert.deepEqual(await libraryEntries(mediaRoot), []);
    });
  });
}

describe('download hooks', () => {
  it('refuses a base name that is not a single file name before writing anything', async () => {
    const testServer = await startServer({ files: PAIR_FILES });

    try {
      const mediaRoot = await makeMediaRoot();

      for (const baseName of ['', '..', path.join('..', 'Escaped Song'), path.join('nested', 'Song')]) {
        await assert.rejects(
          downloaderFor(mediaRoot, testServer).download(firstItem(), hooksFor(mediaRoot, { baseName })),
          /Invalid song file name/,
        );
      }

      assert.deepEqual(await fs.readdir(mediaRoot), []);
      assert.equal(testServer.requests.length, 0);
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
