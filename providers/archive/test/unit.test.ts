import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseCollectionMetadata, type SongRecord } from '../src/archive.js';
import { ArchiveCatalog, CatalogUnavailableError } from '../src/catalog.js';
import { DEFAULT_ARCHIVE_URL, loadConfig } from '../src/config.js';
import { searchRecords, scoreSong } from '../src/search.js';
import { Download, DownloadStore } from '../src/status.js';
import type { ArchiveFileRef, SongItem } from '../src/types.js';
import {
  archiveDownloadUrl,
  buildSongBase,
  cleanSongText,
  decodeItemId,
  encodeItemId,
  hashApiKey,
  isInside,
  normalizeForSearch,
  parseArchiveIdentifier,
  parseSongName,
  resolveSongDestination,
  sanitizeArchivePath,
  sanitizeFilenamePart,
  SONG_SEPARATOR,
} from '../src/util.js';
import {
  FIXTURE_IDENTIFIER,
  FIXTURE_METADATA,
  FIXTURE_SECOND_IDENTIFIER,
  FIXTURE_SONG_COUNT,
  fixtureCatalog,
  fixtureRecords,
} from './fixtures.js';

const MP3: ArchiveFileRef = { name: 'Artist - Song.mp3', size: 300, md5: null };
const CDG: ArchiveFileRef = { name: 'Artist - Song.cdg', size: 100, md5: null };

const ITEM: SongItem = {
  id: 'v1.aWQ.YXJ0aXN0IC0gc29uZw',
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  source: 'Archive.org',
  iconUrl: 'https://archive.org/favicon.ico',
  collectionId: 'id',
  collectionTitle: 'Fixture',
  baseName: 'Rick Astley - Never Gonna Give You Up',
  mp3: MP3,
  cdg: CDG,
  webpageUrl: 'https://archive.org/details/id',
};

describe('archive.org URLs', () => {
  it('accepts item URLs and bare identifiers', () => {
    const expected = 'ModernRockPopKaraokeCollection1630';

    for (const value of [
      'ModernRockPopKaraokeCollection1630',
      '  ModernRockPopKaraokeCollection1630  ',
      'https://archive.org/download/ModernRockPopKaraokeCollection1630',
      'https://archive.org/download/ModernRockPopKaraokeCollection1630/',
      'https://archive.org/download/ModernRockPopKaraokeCollection1630/Artist%20-%20Song.mp3',
      'https://archive.org/details/ModernRockPopKaraokeCollection1630?start=1',
      'https://archive.org/metadata/ModernRockPopKaraokeCollection1630',
      'http://archive.org/download/ModernRockPopKaraokeCollection1630',
      'https://ia800502.us.archive.org/download/ModernRockPopKaraokeCollection1630/file.mp3',
    ]) {
      assert.equal(parseArchiveIdentifier(value), expected, value);
    }
  });

  it('rejects everything else', () => {
    for (const value of [
      '',
      'not an identifier',
      'https://example.com/download/foo',
      'https://archive.org.evil.example/download/foo',
      'https://youtube.com/watch?v=dQw4w9WgXcQ',
      'javascript:alert(1)',
      'ftp://archive.org/download/foo',
      'https://archive.org/download/',
      'https://archive.org/download/../etc',
      'https://archive.org/download/%2E%2E',
    ]) {
      assert.equal(parseArchiveIdentifier(value), null, value);
    }
  });

  it('validates item-relative file paths', () => {
    assert.equal(sanitizeArchivePath('Artist - Song.mp3'), 'Artist - Song.mp3');
    assert.equal(sanitizeArchivePath('Sub Dir/Artist - Song.cdg'), 'Sub Dir/Artist - Song.cdg');

    for (const value of ['', '../escape.mp3', '/absolute.mp3', 'a\\b.mp3', 'a/../b.mp3', './a.mp3', 'a//b.mp3']) {
      assert.equal(sanitizeArchivePath(value), null, value);
    }
  });

  it('builds encoded download URLs that cannot escape the item', () => {
    assert.equal(
      archiveDownloadUrl('SomeID', 'Sub Dir/Artist & Song #1.mp3'),
      'https://archive.org/download/SomeID/Sub%20Dir/Artist%20%26%20Song%20%231.mp3',
    );
    assert.throws(() => archiveDownloadUrl('SomeID', '../escape.mp3'), /Invalid archive.org file/);
    assert.throws(() => archiveDownloadUrl('../SomeID', 'a.mp3'), /Invalid archive.org identifier/);
  });
});

describe('song names', () => {
  it('strips karaoke decoration but keeps meaningful parentheses', () => {
    assert.equal(cleanSongText('Bohemian Rhapsody (Official Video) [HD]'), 'Bohemian Rhapsody');
    assert.equal(cleanSongText('Song [HM Karaoke]'), 'Song');
    assert.equal(cleanSongText('Song (Karaoke Version)'), 'Song');
    assert.equal(cleanSongText('Song [Karaoke Hits]'), 'Song');
    assert.equal(cleanSongText('Song - Karaoke'), 'Song');
    assert.equal(cleanSongText('Song (Live in Berlin)'), 'Song (Live in Berlin)');
    assert.equal(cleanSongText('Song (Remix) [feat. X]'), 'Song (Remix) [feat. X]');
    assert.equal(cleanSongText('Video Killed the Radio Star'), 'Video Killed the Radio Star');
    assert.equal(cleanSongText('   '), '');
  });

  it('splits on the last delimiter, like Karaoke Eternal', () => {
    assert.deepEqual(parseSongName('Rick Astley - Never Gonna Give You Up [HM Karaoke]'), {
      artist: 'Rick Astley',
      title: 'Never Gonna Give You Up',
    });
    assert.deepEqual(parseSongName('AC/DC - Back in Black (Karaoke Version)'), {
      artist: 'AC/DC',
      title: 'Back in Black',
    });
    assert.deepEqual(parseSongName('Artist - Title - Live'), {
      artist: 'Artist - Title',
      title: 'Live',
    });
    assert.deepEqual(parseSongName('No Delimiter Song [Karaoke]'), {
      artist: 'Unknown',
      title: 'No Delimiter Song',
    });
  });

  it('builds a base name with exactly one separator for Karaoke Eternal', () => {
    assert.equal(buildSongBase('Rick Astley', 'Never Gonna Give You Up'), 'Rick Astley - Never Gonna Give You Up');
    assert.equal(buildSongBase('AC/DC', 'Back in Black'), 'AC DC - Back in Black');
    assert.equal(buildSongBase('CON', 'Title'), '_CON - Title');

    const internal = buildSongBase('Artist - Title', 'Song');
    assert.equal(internal, 'Artist \u2013 Title - Song');
    assert.equal(internal.split(SONG_SEPARATOR).length, 2);
  });

  it('limits each part so the full name stays filesystem-safe', () => {
    const value = buildSongBase('a'.repeat(300), 'b'.repeat(300));
    assert.ok(value.length <= 205, String(value.length));
    assert.equal(sanitizeFilenamePart('Song title. . '), 'Song title');
  });
});

describe('item ids', () => {
  it('round-trips the identifier and the exact base name', () => {
    const baseName = 'Sub Dir/Artist - Tïtle [HM Karaoke]';
    const id = encodeItemId('SomeID', baseName);
    assert.deepEqual(decodeItemId(id), { identifier: 'SomeID', baseName });
    assert.ok(id.length < 1024);
    assert.match(id, /^[A-Za-z0-9._-]+$/);
  });

  it('rejects malformed or hostile ids', () => {
    for (const value of [
      '',
      'nope',
      'v2.aWQ.YQ',
      'v1..YQ',
      'v1.aWQ.',
      'v1.aWQ.bm90IGJhc2U2NA!',
      encodeItemId('bad id', 'Artist - Song'),
    ]) {
      assert.equal(decodeItemId(value), null, value);
    }
  });
});

describe('archive metadata parsing', () => {
  it('indexes exactly the MP3+CDG pairs', () => {
    const records = fixtureRecords();
    assert.equal(records.length, FIXTURE_SONG_COUNT);
    assert.equal(new Set(records.map((record) => record.itemId)).size, records.length);

    const missing = records.find((record) => record.title.includes('Missing'));
    assert.equal(missing, undefined);

    const rick = records.find((record) => record.title === 'Never Gonna Give You Up');
    assert.ok(rick !== undefined);
    assert.equal(rick.artist, 'Rick Astley');
    assert.equal(rick.mp3.name, 'Rick Astley - Never Gonna Give You Up [HM Karaoke].mp3');
    assert.equal(rick.mp3.size, 300);
    assert.equal(rick.mp3.md5, 'a'.repeat(32));
    assert.equal(rick.cdg.size, 100);
  });

  it('handles nested paths, uppercase extensions and missing MD5s', () => {
    const records = fixtureRecords();
    const nested = records.find((record) => record.title === 'Nested Title');

    assert.ok(nested !== undefined);
    assert.equal(nested.baseName, 'Sub Dir/Nested Artist - Nested Title [HM Karaoke]');
    assert.equal(nested.mp3.name, 'Sub Dir/Nested Artist - Nested Title [HM Karaoke].MP3');
    assert.equal(nested.cdg.name, 'Sub Dir/Nested Artist - Nested Title [HM Karaoke].CDG');
    assert.equal(nested.mp3.md5, null);
    assert.equal(decodeItemId(nested.itemId)?.baseName, nested.baseName);
  });

  it('normalizes artist and title for search', () => {
    const records = fixtureRecords();
    const bjork = records.find((record) => record.artist === 'Björk');

    assert.ok(bjork !== undefined);
    assert.equal(bjork.title, 'Jóga');
    assert.equal(bjork.artistText, 'bjork');
    assert.equal(bjork.titleText, 'joga');
    assert.equal(normalizeForSearch('AC/DC & Friends!'), 'ac dc and friends');
  });

  it('rejects an unexpected document', () => {
    assert.throws(() => parseCollectionMetadata(null, 'id'), /unexpected metadata/);
    assert.deepEqual(parseCollectionMetadata({}, 'id'), []);
  });
});

describe('search', () => {
  const records = fixtureRecords();

  it('requires every query token', () => {
    assert.equal(searchRecords(records, 'rick astley').length, 2);
    assert.equal(searchRecords(records, 'rick missing').length, 0);
    assert.equal(searchRecords(records, 'never gonna give you up')[0]?.title, 'Never Gonna Give You Up');
  });

  it('ignores case, punctuation and diacritics', () => {
    assert.equal(searchRecords(records, 'BJORK joga')[0]?.artist, 'Björk');
    assert.equal(searchRecords(records, 'ac dc back in black')[0]?.artist, 'AC DC');
    assert.equal(searchRecords(records, 'p!nk')[0], undefined);
  });

  it('ranks exact title matches first', () => {
    const [first] = searchRecords(records, 'together forever');
    assert.equal(first?.title, 'Together Forever');
  });

  it('scores a title match above a longer artist match', () => {
    const titleMatch = { artistText: 'someone', titleText: 'kryptonite', fullText: 'someone kryptonite' };
    const artistMatch = { artistText: 'kryptonite', titleText: 'another song', fullText: 'kryptonite another song' };

    assert.ok(scoreSong(titleMatch, 'kryptonite') > scoreSong(artistMatch, 'kryptonite'));
  });

  it('returns nothing for a blank normalized query', () => {
    assert.deepEqual(searchRecords(records, '!!!'), []);
  });
});

describe('catalog', () => {
  it('merges collections and collapses duplicate songs', async () => {
    const config = loadConfig({
      MEDIA_ROOT: path.join(os.tmpdir(), 'ke-archive-catalog'),
      ARCHIVE_URLS: `${FIXTURE_IDENTIFIER},${FIXTURE_SECOND_IDENTIFIER}`,
      LOG_LEVEL: 'silent',
    });

    const catalog = fixtureCatalog(config);
    const results = await catalog.search('never gonna give you up');

    assert.equal(catalog.collectionCount, 2);
    assert.equal(catalog.songCount, FIXTURE_SONG_COUNT * 2);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, 'Never Gonna Give You Up');
    assert.equal(results[0]?.collectionId, FIXTURE_IDENTIFIER);
  });

  it('honours the search limit', async () => {
    const config = loadConfig({
      MEDIA_ROOT: path.join(os.tmpdir(), 'ke-archive-catalog'),
      ARCHIVE_URLS: FIXTURE_IDENTIFIER,
      SEARCH_LIMIT: '1',
      LOG_LEVEL: 'silent',
    });

    const catalog = fixtureCatalog(config);
    const results = await catalog.search('rick astley');
    assert.equal(results.length, 1);
  });

  it('resolves a self-describing id on a fresh catalog', async () => {
    const config = loadConfig({
      MEDIA_ROOT: path.join(os.tmpdir(), 'ke-archive-catalog'),
      ARCHIVE_URLS: FIXTURE_IDENTIFIER,
      LOG_LEVEL: 'silent',
    });

    const record = fixtureRecords()[0] as SongRecord;
    const catalog = fixtureCatalog(config);

    const item = await catalog.resolve(record.itemId);
    assert.equal(item?.title, record.title);
    assert.equal(item?.mp3.name, record.mp3.name);
    assert.equal(await catalog.resolve('v1.bm90aGluZw.YQ'), null);
  });

  it('keeps serving the previous index when a refresh fails', async () => {
    let clock = 1_000;
    let calls = 0;

    const config = loadConfig({
      MEDIA_ROOT: path.join(os.tmpdir(), 'ke-archive-catalog'),
      ARCHIVE_URLS: FIXTURE_IDENTIFIER,
      CATALOG_TTL_MS: '60000',
      LOG_LEVEL: 'silent',
    });

    const catalog = fixtureCatalog(config, {
      now: () => clock,
      fetcher: async (identifier) => {
        calls += 1;
        if (calls > 1) throw new Error('archive.org is down');
        return fixtureRecords(identifier);
      },
    });

    const first = await catalog.search('rick astley');
    assert.equal(first.length, 2);

    clock += 61_000;
    const second = await catalog.search('rick astley');

    assert.equal(second.length, 2);
    assert.equal(catalog.stats().failing, 1);
  });

  it('fails loudly when no collection can be indexed', async () => {
    const config = loadConfig({
      MEDIA_ROOT: path.join(os.tmpdir(), 'ke-archive-catalog'),
      ARCHIVE_URLS: FIXTURE_IDENTIFIER,
      LOG_LEVEL: 'silent',
    });

    const catalog = new ArchiveCatalog(config, {
      fetcher: async () => {
        throw new Error('offline');
      },
    });

    await assert.rejects(catalog.search('anything'), CatalogUnavailableError);
  });
});

describe('configuration', () => {
  it('uses documented defaults', () => {
    const config = loadConfig({});

    assert.equal(config.port, 3030);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.apiKeys.length, 0);
    assert.equal(config.searchLimit, 25);
    assert.equal(config.maxConcurrentDownloads, 2);
    assert.deepEqual(config.archiveIdentifiers, ['ModernRockPopKaraokeCollection1630']);
    assert.equal(DEFAULT_ARCHIVE_URL, 'https://archive.org/download/ModernRockPopKaraokeCollection1630');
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
  });

  it('parses, normalizes and de-duplicates archive URLs', () => {
    const config = loadConfig({
      ARCHIVE_URLS: `https://archive.org/download/One, https://archive.org/details/Two
        One`,
      ARCHIVE_URL: 'https://archive.org/metadata/Three',
    });

    assert.deepEqual(config.archiveIdentifiers, ['One', 'Two', 'Three']);
  });

  it('rejects invalid archive URLs', () => {
    assert.throws(() => loadConfig({ ARCHIVE_URLS: 'https://example.com/download/foo' }), /ARCHIVE_URLS/);
    assert.throws(() => loadConfig({ ARCHIVE_URLS: 'https://youtube.com/watch?v=x' }), /ARCHIVE_URLS/);
  });

  it('reads API keys from both variables and de-duplicates them', () => {
    const config = loadConfig({ API_KEY: 'one', API_KEYS: 'two, one' });
    assert.deepEqual(config.apiKeys, ['one', 'two']);
    assert.throws(() => loadConfig({ API_KEY: 'has space' }), /whitespace/);
  });

  it('rejects invalid numbers', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
    assert.throws(() => loadConfig({ SEARCH_LIMIT: '0' }), /SEARCH_LIMIT/);
    assert.throws(() => loadConfig({ SEARCH_LIMIT: '101' }), /SEARCH_LIMIT/);
    assert.throws(() => loadConfig({ MAX_CONCURRENT_DOWNLOADS: '0' }), /MAX_CONCURRENT_DOWNLOADS/);
  });

  it('resolves MEDIA_ROOT to an absolute path', () => {
    const config = loadConfig({ MEDIA_ROOT: 'relative/media' });
    assert.equal(path.isAbsolute(config.mediaRoot), true);
  });
});

describe('destination paths', () => {
  const item = {
    artist: 'Rick Astley',
    title: 'Never Gonna Give You Up',
    mp3: { name: 'x.mp3', size: 300, md5: null },
    cdg: { name: 'x.cdg', size: 100, md5: null },
  };

  it('reuses a complete pair with the expected sizes', async () => {
    const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-dest-'));

    try {
      await fs.writeFile(path.join(mediaRoot, 'Rick Astley - Never Gonna Give You Up.mp3'), Buffer.alloc(300));
      await fs.writeFile(path.join(mediaRoot, 'Rick Astley - Never Gonna Give You Up.cdg'), Buffer.alloc(100));

      const destination = await resolveSongDestination(mediaRoot, item);
      assert.equal(destination.reused, true);
      assert.equal(path.basename(destination.mp3Path), 'Rick Astley - Never Gonna Give You Up.mp3');
      assert.equal(path.basename(destination.cdgPath), 'Rick Astley - Never Gonna Give You Up.cdg');
    } finally {
      await fs.rm(mediaRoot, { recursive: true, force: true });
    }
  });

  it('does not reuse a mismatched or half pair', async () => {
    const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-dest-'));

    try {
      await fs.writeFile(path.join(mediaRoot, 'Rick Astley - Never Gonna Give You Up.mp3'), Buffer.alloc(10));

      const half = await resolveSongDestination(mediaRoot, item);
      assert.equal(half.reused, false);
      assert.equal(path.basename(half.mp3Path), 'Rick Astley - Never Gonna Give You Up (2).mp3');

      await fs.writeFile(path.join(mediaRoot, 'Rick Astley - Never Gonna Give You Up.cdg'), Buffer.alloc(100));
      const mismatched = await resolveSongDestination(mediaRoot, item);
      assert.equal(mismatched.reused, false);
      assert.equal(path.basename(mismatched.mp3Path), 'Rick Astley - Never Gonna Give You Up (2).mp3');
    } finally {
      await fs.rm(mediaRoot, { recursive: true, force: true });
    }
  });
});

describe('path safety', () => {
  it('accepts paths inside the media root', () => {
    const root = path.resolve('/media');
    assert.equal(isInside(root, path.join(root, 'a.mp3')), true);
    assert.equal(isInside(root, path.join(root, 'nested', 'a.mp3')), true);
    assert.equal(isInside(root, root), true);
  });

  it('rejects traversal and absolute escapes', () => {
    const root = path.resolve('/media');
    assert.equal(isInside(root, path.resolve('/etc/passwd')), false);
    assert.equal(isInside(root, path.join(root, '..', 'evil.mp3')), false);
  });
});

describe('download state machine', () => {
  const create = (): Download => new Download({ id: ITEM.id, consumerId: 'c1', item: ITEM, timestamp: 100 });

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

    download.transition('done', { path: '/media/song.mp3' });
    assert.equal(download.toWire().status, 'complete');
    assert.equal(download.toWire().progress, 1);
    assert.equal(download.path, '/media/song.mp3');
  });

  it('rejects illegal transitions', () => {
    assert.throws(() => create().transition('done'), /Invalid download transition/);
  });

  it('never lets progress go backwards and caps it below 1', () => {
    const download = create();
    download.transition('downloading');
    download.setProgress(0.8);
    download.setProgress(0.2);
    assert.equal(download.progress, 0.8);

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

  it('publishes state changes only to the owning consumer', () => {
    const store = new DownloadStore();
    const alice: string[] = [];
    const bob: string[] = [];

    const offAlice = store.subscribe('alice', (state) => alice.push(state.status));
    store.subscribe('bob', (state) => bob.push(state.status));

    const download = store.create({ id: ITEM.id, consumerId: 'alice', item: ITEM, timestamp: 1 });
    download.transition('downloading');
    download.transition('done', { path: '/media/x.mp3' });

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

describe('fixture integrity', () => {
  it('does not silently change the sample document', () => {
    assert.equal(Array.isArray(FIXTURE_METADATA.files), true);
    assert.equal(fixtureRecords().length, FIXTURE_SONG_COUNT);
  });
});
