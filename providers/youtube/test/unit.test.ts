import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { loadConfig } from '../src/config.js';
import { isBotChallenge, parseProgressLine, stripAnsi } from '../src/downloader.js';
import { Download, DownloadStore } from '../src/status.js';
import type { SongItem } from '../src/types.js';
import {
  buildFilename,
  cleanTitle,
  deriveArtist,
  extractVideoId,
  hashApiKey,
  isInside,
  parseRequestedFilename,
  sanitizeFilenamePart,
} from '../src/util.js';

const ITEM: SongItem = {
  id: 'dQw4w9WgXcQ',
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  source: 'YouTube',
  iconUrl: 'https://www.youtube.com/favicon.ico',
  duration: 213,
  webpageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
};

describe('extractVideoId', () => {
  it('accepts a bare id', () => {
    assert.equal(extractVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractVideoId('  dQw4w9WgXcQ  '), 'dQw4w9WgXcQ');
  });

  it('accepts the common URL shapes', () => {
    const expected = 'dQw4w9WgXcQ';
    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ?t=42',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    ]) {
      assert.equal(extractVideoId(url), expected, url);
    }
  });

  it('rejects everything else', () => {
    for (const value of [
      '',
      'not-an-id',
      'dQw4w9WgXc', // 10 chars
      'dQw4w9WgXcQQ', // 12 chars
      'https://vimeo.com/12345',
      'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ',
      'https://evil.example/youtube.com/watch?v=dQw4w9WgXcQ',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://www.youtube.com/watch?v=bad',
      'ftp://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]) {
      assert.equal(extractVideoId(value), null, value);
    }
  });
});

describe('filenames', () => {
  it('builds the "Artist - Title" format Karaoke Eternal parses', () => {
    assert.equal(buildFilename(ITEM), 'Rick Astley - Never Gonna Give You Up.mp4');
  });

  it('removes path separators and Windows-reserved characters', () => {
    const value = sanitizeFilenamePart('AC/DC: Back? in "Black" <live> | 1');
    assert.equal(value, 'AC DC Back in Black live 1');
    assert.ok(!/[<>:"/\\|?*]/.test(value));
  });

  it('never produces an empty or reserved name', () => {
    assert.equal(sanitizeFilenamePart('   '), 'Unknown');
    assert.equal(sanitizeFilenamePart('...'), 'Unknown');
    assert.equal(sanitizeFilenamePart('CON'), '_CON');
  });

  it('strips trailing dots and spaces (invalid on Windows)', () => {
    assert.equal(sanitizeFilenamePart('Song title. . '), 'Song title');
  });

  it('turns a client-chosen filename into a sanitized MP4 name', () => {
    assert.deepEqual(parseRequestedFilename('The Killers - Mr. Brightside'), {
      filename: 'The Killers - Mr. Brightside.mp4',
    });
    assert.deepEqual(parseRequestedFilename('Song 2.0'), { filename: 'Song 2.0.mp4' });
    assert.deepEqual(parseRequestedFilename('AC.DC.mp4'), { filename: 'AC.DC.mp4' });
    assert.deepEqual(parseRequestedFilename('.hidden.MP4'), { filename: 'hidden.mp4' });
  });

  it('rejects filenames that are empty, relative or carry another extension', () => {
    for (const value of [undefined, 42, '', '   ', '.', '..', '.mp4', 'a/b', 'a\\b', 'AC.DC', 'x.webm']) {
      assert.ok('error' in parseRequestedFilename(value), String(value));
    }
  });
});

describe('metadata cleanup', () => {
  it('strips marketing decoration from titles', () => {
    assert.equal(cleanTitle('Bohemian Rhapsody (Official Video) [HD]'), 'Bohemian Rhapsody');
    assert.equal(cleanTitle('Blinding Lights (Official Audio)'), 'Blinding Lights');
    assert.equal(cleanTitle('Someone Like You (Lyrics)'), 'Someone Like You');
  });

  it('keeps meaningful parentheses', () => {
    assert.equal(cleanTitle('Hurt (Live in Berlin)'), 'Hurt (Live in Berlin)');
    assert.equal(cleanTitle('Song (Karaoke Version)'), 'Song (Karaoke Version)');
  });

  it('cleans the artist', () => {
    assert.equal(deriveArtist({ uploader: 'Rick Astley - Topic' }), 'Rick Astley');
    assert.equal(deriveArtist({ channel: 'AdeleVEVO' }), 'Adele');
    assert.equal(deriveArtist({}), 'YouTube');
    assert.equal(deriveArtist({ artist: 'AC/DC' }), 'AC/DC');
  });
});

describe('path safety', () => {
  it('accepts paths inside the media root', () => {
    const root = path.resolve('/media');
    assert.equal(isInside(root, path.join(root, 'a.mp4')), true);
    assert.equal(isInside(root, path.join(root, 'nested', 'a.mp4')), true);
    assert.equal(isInside(root, root), true);
  });

  it('rejects traversal and absolute escapes', () => {
    const root = path.resolve('/media');
    assert.equal(isInside(root, path.resolve('/etc/passwd')), false);
    assert.equal(isInside(root, path.join(root, '..', 'evil.mp4')), false);
  });
});

describe('configuration', () => {
  it('uses documented defaults', () => {
    const config = loadConfig({});
    assert.equal(config.port, 3030);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.apiKeys.length, 0);
    assert.equal(config.searchSuffix, 'karaoke');
    assert.equal(config.maxConcurrentDownloads, 2);
    assert.equal(config.proxy, undefined);
    assert.equal(config.cookiesFile, undefined);
    assert.equal(config.mediaTrackerUrl, undefined);
    assert.equal(config.mediaTrackerTimeoutMs, 1_500);
    assert.equal(config.mediaTrackerCacheTtlMs, 60_000);
  });

  it('reads the optional media tracker settings', () => {
    const config = loadConfig({
      MEDIA_TRACKER_URL: 'http://media-tracker:4300',
      MEDIA_TRACKER_TIMEOUT_MS: '2500',
      MEDIA_TRACKER_CACHE_TTL_MS: '1000',
    });
    assert.equal(config.mediaTrackerUrl, 'http://media-tracker:4300');
    assert.equal(config.mediaTrackerTimeoutMs, 2_500);
    assert.equal(config.mediaTrackerCacheTtlMs, 1_000);

    // An empty value keeps the feature disabled, exactly like it being unset.
    assert.equal(loadConfig({ MEDIA_TRACKER_URL: '' }).mediaTrackerUrl, undefined);
  });

  it('rejects an invalid media tracker configuration', () => {
    assert.throws(() => loadConfig({ MEDIA_TRACKER_URL: 'not-a-url' }), /MEDIA_TRACKER_URL/);
    assert.throws(() => loadConfig({ MEDIA_TRACKER_URL: 'ftp://tracker:4300' }), /MEDIA_TRACKER_URL/);
    assert.throws(() => loadConfig({ MEDIA_TRACKER_TIMEOUT_MS: '10' }), /MEDIA_TRACKER_TIMEOUT_MS/);
    assert.throws(() => loadConfig({ MEDIA_TRACKER_CACHE_TTL_MS: '0' }), /MEDIA_TRACKER_CACHE_TTL_MS/);
    assert.throws(() => loadConfig({ MEDIA_TRACKER_TOKEN: 'has space' }), /MEDIA_TRACKER_TOKEN/);
  });

  it('reads the optional media tracker token', () => {
    assert.equal(loadConfig({}).mediaTrackerToken, undefined);
    assert.equal(loadConfig({ MEDIA_TRACKER_TOKEN: ' feed-token ' }).mediaTrackerToken, 'feed-token');
  });

  it('reads API keys from both variables and de-duplicates them', () => {
    const config = loadConfig({ API_KEY: 'one', API_KEYS: 'two, one' });
    assert.deepEqual(config.apiKeys, ['one', 'two']);
  });

  it('rejects keys with whitespace', () => {
    assert.throws(() => loadConfig({ API_KEY: 'has space' }), /whitespace/);
  });

  it('rejects invalid numbers', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
    assert.throws(() => loadConfig({ MAX_CONCURRENT_DOWNLOADS: '0' }), /MAX_CONCURRENT_DOWNLOADS/);
  });

  it('allows disabling the search suffix explicitly', () => {
    assert.equal(loadConfig({ SEARCH_SUFFIX: '' }).searchSuffix, '');
    assert.equal(loadConfig({ SEARCH_SUFFIX: 'lyrics' }).searchSuffix, 'lyrics');
  });

  it('resolves MEDIA_ROOT to an absolute path', () => {
    const config = loadConfig({ MEDIA_ROOT: 'relative/media' });
    assert.equal(path.isAbsolute(config.mediaRoot), true);
  });
});

describe('progress parsing', () => {
  it('parses a yt-dlp progress line', () => {
    const line = '@@PROGRESS@@downloaded=1000\ttotal=4000\testimate=NA\tpercent= 25.0%\teta=12';
    assert.deepEqual(parseProgressLine(line), { progress: 0.25, eta: 12 });
  });

  it('falls back to the percentage when totals are unknown', () => {
    const parsed = parseProgressLine('@@PROGRESS@@downloaded=NA\ttotal=NA\testimate=NA\tpercent= 50.0%\teta=NA');
    assert.deepEqual(parsed, { progress: 0.5 });
  });

  it('ignores unrelated output', () => {
    assert.equal(parseProgressLine('[youtube] Extracting URL'), null);
    assert.equal(parseProgressLine('/media/out.mp4'), null);
  });

  it('strips ANSI colour codes', () => {
    assert.equal(stripAnsi('\u001b[0;32mOK\u001b[0m'), 'OK');
  });
});

describe('bot detection', () => {
  it('recognises the sign-in wall', () => {
    assert.equal(
      isBotChallenge("ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser"),
      true,
    );
    assert.equal(isBotChallenge('ERROR: unable to download video data: HTTP Error 403: Forbidden'), true);
  });

  it('does not flag ordinary errors', () => {
    assert.equal(isBotChallenge('ERROR: Video unavailable'), false);
    assert.equal(isBotChallenge('ERROR: ffmpeg not found. Please install or provide the path'), false);
  });
});

describe('download state machine', () => {
  const create = (): Download =>
    new Download({ id: ITEM.id, consumerId: 'c1', item: ITEM, timestamp: 100 });

  it('walks queued -> downloading -> processing -> done', () => {
    const download = create();
    assert.equal(download.toWire().status, 'pending');

    download.transition('downloading');
    assert.equal(download.toWire().status, 'downloading');

    download.setProgress(0.4, 30);
    assert.equal(download.progress, 0.4);
    assert.equal(download.toWire().eta, 30);

    download.transition('processing');
    assert.equal(download.toWire().status, 'downloading');
    assert.equal(download.toWire().progress, 0.4);

    download.transition('done', { path: '/media/song.mp4' });
    assert.equal(download.toWire().status, 'complete');
    assert.equal(download.toWire().progress, 1);
    assert.equal(download.path, '/media/song.mp4');
  });

  it('rejects illegal transitions', () => {
    const download = create();
    assert.throws(() => download.transition('done'), /Invalid download transition/);
  });

  it('never lets progress go backwards', () => {
    const download = create();
    download.transition('downloading');
    download.setProgress(0.8);
    download.setProgress(0.2);
    assert.equal(download.progress, 0.8);
  });

  it('caps progress below 1 until done', () => {
    const download = create();
    download.transition('downloading');
    download.setProgress(1);
    assert.ok(download.progress < 1);
  });

  it('treats terminal states as immutable', () => {
    const download = create();
    download.transition('canceled');
    assert.throws(() => download.transition('downloading'), /Invalid download transition/);
  });

  it('reports an error message on the wire', () => {
    const download = create();
    download.transition('downloading');
    download.transition('error', { error: 'boom' });
    assert.equal(download.toWire().status, 'error');
    assert.equal(download.toWire().error, 'boom');
    assert.equal(download.toWire().eta, undefined);
  });
});

describe('download store', () => {
  it('scopes downloads per consumer', () => {
    const store = new DownloadStore();
    store.create({ id: ITEM.id, consumerId: 'alice', item: ITEM, timestamp: 1 });
    store.create({ id: ITEM.id, consumerId: 'bob', item: ITEM, timestamp: 2 });

    assert.equal(store.list('alice').length, 1);
    assert.equal(store.list('bob').length, 1);
    assert.equal(store.get('alice', ITEM.id)?.timestamp, 1);
    assert.equal(store.get('carol', ITEM.id), undefined);
  });

  it('publishes state changes to subscribers only for their consumer', () => {
    const store = new DownloadStore();
    const alice: string[] = [];
    const bob: string[] = [];

    const offAlice = store.subscribe('alice', (state) => alice.push(state.status));
    store.subscribe('bob', (state) => bob.push(state.status));

    const download = store.create({ id: ITEM.id, consumerId: 'alice', item: ITEM, timestamp: 1 });
    download.transition('downloading');
    download.transition('done', { path: '/media/x.mp4' });

    offAlice();
    download.reemit();

    assert.deepEqual(alice, ['pending', 'downloading', 'complete']);
    assert.deepEqual(bob, []);
  });

  it('derives a stable consumer id from the api key without storing it', () => {
    assert.equal(hashApiKey('secret'), hashApiKey('secret'));
    assert.notEqual(hashApiKey('secret'), hashApiKey('secret2'));
    assert.equal(hashApiKey('secret').length, 16);
  });
});
