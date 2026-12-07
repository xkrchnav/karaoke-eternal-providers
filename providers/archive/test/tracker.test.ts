import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { after, before, describe, it } from 'node:test';

import type { Logger } from '../src/logger.js';
import {
  TrackedSongsFilter,
  artistTitleKey,
  filenameLookupKeys,
  normalizeLookupKey,
} from '../src/tracker.js';

interface SearchResult {
  id: string;
  artist: string;
  title: string;
  filename: string;
}

const RESULTS: SearchResult[] = [
  {
    id: 'tracked',
    artist: 'Rick Astley',
    title: 'Never Gonna Give You Up',
    filename: 'Rick Astley - Never Gonna Give You Up.mp4',
  },
  {
    id: 'visible',
    artist: 'Rick Astley',
    title: 'Together Forever',
    filename: 'Rick Astley - Together Forever.mp4',
  },
];

/** Mirrors `OriginalNamesUnit` from the tracker contract. */
const TRACKED_UNIT = {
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

interface RecordingLogger {
  logger: Logger;
  warnings: Array<{ message: string; meta?: Record<string, unknown> }>;
}

function recordingLogger(): RecordingLogger {
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: Logger = {
    error: () => undefined,
    warn: (message, meta) => warnings.push(meta === undefined ? { message } : { message, meta }),
    info: () => undefined,
    debug: () => undefined,
  };
  return { logger, warnings };
}

function createFilter(
  options: {
    baseUrl?: string;
    token?: string;
    timeoutMs?: number;
    cacheTtlMs?: number;
    logger?: RecordingLogger;
    now?: () => number;
    fetchImpl?: typeof fetch;
  } = {},
): TrackedSongsFilter {
  return new TrackedSongsFilter({
    baseUrl: options.baseUrl,
    token: options.token,
    timeoutMs: options.timeoutMs ?? 1_500,
    cacheTtlMs: options.cacheTtlMs ?? 60_000,
    logger: (options.logger ?? recordingLogger()).logger,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

const identity = (result: SearchResult): SearchResult => result;

interface TrackerServer {
  base: string;
  server: Server;
  requests: () => number;
}

/** A real loopback HTTP server, so the tests exercise `fetch` without touching the network. */
async function startTrackerServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TrackerServer> {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    res.on('error', () => undefined);
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('tracker server has no port');
  return { base: `http://127.0.0.1:${address.port}`, server, requests: () => requests };
}

async function stopTrackerServer(tracker: TrackerServer): Promise<void> {
  tracker.server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    tracker.server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

function feed(units: unknown[]): string {
  return JSON.stringify({ generatedAt: '2024-01-01T00:00:00.000Z', units });
}

function sendJson(res: ServerResponse, body: string, status = 200): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

describe('lookup normalization', () => {
  it('matches the tracker normalization', () => {
    assert.equal(normalizeLookupKey('The Beatles'), 'beatles');
    assert.equal(normalizeLookupKey('Beatles, The'), 'beatles');
    assert.equal(normalizeLookupKey('AC/DC'), 'ac dc');
    assert.equal(normalizeLookupKey('Beyoncé'), 'beyonce');
    assert.equal(normalizeLookupKey('Rock & Roll'), 'rock and roll');
    assert.equal(normalizeLookupKey('  The   A-Team '), 'a team');
    assert.equal(normalizeLookupKey('!!!'), '');
  });

  it('produces filename keys with and without the extension', () => {
    assert.deepEqual(filenameLookupKeys('Rick Astley - Never Gonna Give You Up.mp4'), [
      'rick astley never gonna give you up mp4',
      'rick astley never gonna give you up',
    ]);
    assert.deepEqual(filenameLookupKeys('no-extension'), ['no extension']);
  });

  it('builds the artist/title key', () => {
    assert.equal(artistTitleKey('Rick Astley', 'Never Gonna Give You Up'), 'rick astley\nnever gonna give you up');
    assert.equal(artistTitleKey(undefined, 'Song'), null);
    assert.equal(artistTitleKey('Artist', '   '), null);
  });
});

describe('disabled tracker', () => {
  it('returns every result without making a request', async () => {
    const logger = recordingLogger();
    let calls = 0;
    const filter = createFilter({
      logger,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('must not be called');
      },
    });

    assert.equal(filter.enabled, false);
    filter.prefetch();
    assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
    assert.equal(calls, 0);
    assert.equal(logger.warnings.length, 0);
  });
});

describe('feed token', () => {
  const TOKEN = 'feed-token-0123456789';
  let tracker: TrackerServer;

  before(async () => {
    tracker = await startTrackerServer((req, res) => {
      if (req.headers.authorization === `Bearer ${TOKEN}`) {
        sendJson(res, feed([TRACKED_UNIT]));
        return;
      }
      sendJson(res, JSON.stringify({ error: 'a valid feed token is required' }), 401);
    });
  });

  after(async () => {
    await stopTrackerServer(tracker);
  });

  it('sends MEDIA_TRACKER_TOKEN as a bearer token', async () => {
    const filter = createFilter({ baseUrl: tracker.base, token: TOKEN });
    const results: SearchResult[] = [
      { id: 'tracked', artist: 'Rick Astley', title: 'Never Gonna Give You Up', filename: 'x.mp4' },
    ];
    assert.deepEqual(await filter.filterResults(results, identity), []);
  });

  it('searches unfiltered when the tracker refuses the request', async () => {
    const logger = recordingLogger();
    const filter = createFilter({ baseUrl: tracker.base, logger });
    const results: SearchResult[] = [
      { id: 'tracked', artist: 'Rick Astley', title: 'Never Gonna Give You Up', filename: 'x.mp4' },
    ];
    assert.deepEqual(await filter.filterResults(results, identity), results);
    assert.match(String(logger.warnings[0]?.meta?.error ?? ''), /401/);
  });
});

describe('tracked-songs filtering', () => {
  let tracker: TrackerServer;
  let filter: TrackedSongsFilter;

  before(async () => {
    tracker = await startTrackerServer((_req, res) => sendJson(res, feed([TRACKED_UNIT])));
    filter = createFilter({ baseUrl: tracker.base });
  });

  after(async () => {
    await stopTrackerServer(tracker);
  });

  it('hides a result matched by artist and title', async () => {
    const results: SearchResult[] = [
      { id: 'tracked', artist: 'RICK ASTLEY', title: 'never gonna give you up', filename: 'upload.mp4' },
      { id: 'visible', artist: 'Rick Astley', title: 'Together Forever', filename: 'Rick Astley - Together Forever.mp4' },
    ];

    assert.deepEqual(
      (await filter.filterResults(results, identity)).map((result) => result.id),
      ['visible'],
    );
  });

  it('hides a result matched by filename even when artist/title differ', async () => {
    const keyOnlyUnit = {
      trackedMediaId: 2,
      mediaKind: 'single',
      status: 'active',
      filenameKeys: ['rick astley never gonna give you up'],
    };
    const filenameTracker = await startTrackerServer((_req, res) => sendJson(res, feed([keyOnlyUnit])));
    try {
      const filenameFilter = createFilter({ baseUrl: filenameTracker.base });
      const results: SearchResult[] = [
        {
          id: 'tracked',
          artist: 'Some Karaoke Channel',
          title: 'Never Gonna Give You Up (Karaoke)',
          filename: 'Rick Astley - Never Gonna Give You Up.mp4',
        },
        { id: 'visible', artist: 'Rick Astley', title: 'Together Forever', filename: 'Rick Astley - Together Forever.mp4' },
      ];

      assert.deepEqual(
        (await filenameFilter.filterResults(results, identity)).map((result) => result.id),
        ['visible'],
      );
    } finally {
      await stopTrackerServer(filenameTracker);
    }
  });

  it('normalizes the raw names when the feed has no precomputed keys', async () => {
    const rawUnit = {
      trackedMediaId: 3,
      mediaKind: 'single',
      status: 'active',
      originalFilename: 'Rick Astley - Never Gonna Give You Up (Cleaned).mp4',
      currentFilename: 'Rick Astley - Never Gonna Give You Up (Cleaned).mp4',
      originalArtist: null,
      originalTitle: null,
      currentArtist: null,
      currentTitle: null,
    };
    const rawTracker = await startTrackerServer((_req, res) => sendJson(res, feed([rawUnit])));
    try {
      const rawFilter = createFilter({ baseUrl: rawTracker.base });
      const results: SearchResult[] = [
        { id: 'tracked', artist: 'Channel', title: 'Karaoke', filename: 'Rick Astley - Never Gonna Give You Up (Cleaned).mp4' },
        { id: 'visible', artist: 'Channel', title: 'Karaoke', filename: 'Rick Astley - Together Forever.mp4' },
      ];

      assert.deepEqual(
        (await rawFilter.filterResults(results, identity)).map((result) => result.id),
        ['visible'],
      );
    } finally {
      await stopTrackerServer(rawTracker);
    }
  });

  it('ignores units whose files are missing but keeps every other status', async () => {
    const statusUnits = [
      { trackedMediaId: 1, mediaKind: 'single', status: 'missing', artistTitleKeys: [artistTitleKey('Rick Astley', 'Never Gonna Give You Up')] },
      { trackedMediaId: 2, mediaKind: 'single', status: 'incomplete', artistTitleKeys: [artistTitleKey('Rick Astley', 'Together Forever')] },
      { trackedMediaId: 3, mediaKind: 'single', status: 'conflict', artistTitleKeys: [artistTitleKey('Rick Astley', 'Cry for Help')] },
    ];
    const statusTracker = await startTrackerServer((_req, res) => sendJson(res, feed(statusUnits)));
    try {
      const statusFilter = createFilter({ baseUrl: statusTracker.base });
      const results: SearchResult[] = [
        { id: 'missing', artist: 'Rick Astley', title: 'Never Gonna Give You Up', filename: 'x.mp4' },
        { id: 'incomplete', artist: 'Rick Astley', title: 'Together Forever', filename: 'y.mp4' },
        { id: 'conflict', artist: 'Rick Astley', title: 'Cry for Help', filename: 'z.mp4' },
      ];

      assert.deepEqual(
        (await statusFilter.filterResults(results, identity)).map((result) => result.id),
        ['missing'],
      );
    } finally {
      await stopTrackerServer(statusTracker);
    }
  });
});

describe('caching and fallback', () => {
  it('caches the feed for the configured TTL', async () => {
    const tracker = await startTrackerServer((_req, res) => sendJson(res, feed([TRACKED_UNIT])));
    let clock = 1_000;
    try {
      const filter = createFilter({ baseUrl: tracker.base, cacheTtlMs: 60_000, now: () => clock });

      assert.equal((await filter.filterResults(RESULTS, identity)).length, 1);
      clock += 30_000;
      assert.equal((await filter.filterResults(RESULTS, identity)).length, 1);
      assert.equal(tracker.requests(), 1);

      clock += 31_000;
      assert.equal((await filter.filterResults(RESULTS, identity)).length, 1);
      assert.equal(tracker.requests(), 2);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('coalesces concurrent refreshes into one request', async () => {
    const tracker = await startTrackerServer((_req, res) => {
      setTimeout(() => sendJson(res, feed([TRACKED_UNIT])), 10);
    });
    try {
      const filter = createFilter({ baseUrl: tracker.base });
      await Promise.all([filter.filterResults(RESULTS, identity), filter.filterResults(RESULTS, identity)]);

      assert.equal(tracker.requests(), 1);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('prefetch loads the feed once and filtering reuses it', async () => {
    const tracker = await startTrackerServer((_req, res) => sendJson(res, feed([TRACKED_UNIT])));
    try {
      const filter = createFilter({ baseUrl: tracker.base });

      filter.prefetch();
      assert.equal((await filter.filterResults(RESULTS, identity)).length, 1);
      assert.equal(tracker.requests(), 1);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('falls back and warns once per cache period when the tracker is down', async () => {
    const tracker = await startTrackerServer((_req, res) => sendJson(res, '{"error":"boom"}', 500));
    let clock = 1_000;
    try {
      const logger = recordingLogger();
      const filter = createFilter({ baseUrl: tracker.base, cacheTtlMs: 60_000, now: () => clock, logger });

      assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
      assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
      assert.equal(tracker.requests(), 1);
      assert.equal(logger.warnings.length, 1);
      assert.match(logger.warnings[0]?.message ?? '', /media tracker unavailable/);

      clock += 61_000;
      assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
      assert.equal(tracker.requests(), 2);
      assert.equal(logger.warnings.length, 2);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('falls back when the tracker is slower than the timeout', async () => {
    const tracker = await startTrackerServer((_req, res) => {
      setTimeout(() => sendJson(res, feed([TRACKED_UNIT])), 300);
    });
    try {
      const logger = recordingLogger();
      const filter = createFilter({ baseUrl: tracker.base, timeoutMs: 50, logger });

      assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
      assert.equal(logger.warnings.length, 1);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('falls back when the tracker returns malformed JSON', async () => {
    const tracker = await startTrackerServer((_req, res) => sendJson(res, '<html>not a feed</html>'));
    try {
      const logger = recordingLogger();
      const filter = createFilter({ baseUrl: tracker.base, logger });

      assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
      assert.equal(logger.warnings.length, 1);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('falls back when the feed has no units array', async () => {
    const tracker = await startTrackerServer((_req, res) => sendJson(res, '{"units":"nope"}'));
    try {
      const logger = recordingLogger();
      const filter = createFilter({ baseUrl: tracker.base, logger });

      assert.deepEqual(await filter.filterResults(RESULTS, identity), RESULTS);
      assert.equal(logger.warnings.length, 1);
    } finally {
      await stopTrackerServer(tracker);
    }
  });

  it('tolerates a trailing slash in the configured URL', async () => {
    const tracker = await startTrackerServer((_req, res) => sendJson(res, feed([TRACKED_UNIT])));
    try {
      const filter = createFilter({ baseUrl: `${tracker.base}/` });
      assert.equal((await filter.filterResults(RESULTS, identity)).length, 1);
    } finally {
      await stopTrackerServer(tracker);
    }
  });
});
