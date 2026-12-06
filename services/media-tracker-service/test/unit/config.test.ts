import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  DEFAULT_ETERNAL_DB_DIR,
  DEFAULT_ETERNAL_DB_FILE,
  DEFAULT_FINGERPRINT_CHUNK_BYTES,
  DEFAULT_MEDIA_ROOT,
  DEFAULT_PAIRED_AUDIO_EXTS,
  DEFAULT_PAIRED_SIDECAR_EXTS,
  DEFAULT_SCAN_INTERVAL_MS,
  DEFAULT_SINGLE_FILE_EXTS,
  DEFAULT_TRACKER_DB_PATH,
  loadConfig,
} from '../../src/config.js';

describe('loadConfig', () => {
  it('uses the safe defaults with an empty environment', () => {
    const config = loadConfig({});

    assert.equal(config.dryRun, true);
    assert.equal(config.eternalWriteEnabled, false);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.apiPort, DEFAULT_API_PORT);
    assert.equal(config.apiHost, DEFAULT_API_HOST);
    assert.equal(config.scanIntervalMs, DEFAULT_SCAN_INTERVAL_MS);
    assert.equal(config.fingerprintChunkBytes, DEFAULT_FINGERPRINT_CHUNK_BYTES);
    assert.equal(config.eternalDbFile, DEFAULT_ETERNAL_DB_FILE);
    assert.equal(config.eternalDbFile, 'database.sqlite3');
    assert.equal(config.mediaRoot, path.resolve(DEFAULT_MEDIA_ROOT));
    assert.equal(config.eternalDbDir, path.resolve(DEFAULT_ETERNAL_DB_DIR));
    assert.equal(config.trackerDbPath, path.resolve(DEFAULT_TRACKER_DB_PATH));
    assert.deepEqual(config.singleFileExts, DEFAULT_SINGLE_FILE_EXTS);
    assert.deepEqual(config.pairedAudioExts, DEFAULT_PAIRED_AUDIO_EXTS);
    assert.deepEqual(config.pairedSidecarExts, DEFAULT_PAIRED_SIDECAR_EXTS);
  });

  it('reads every override from the environment', () => {
    const config = loadConfig({
      MEDIA_ROOT: './library',
      ETERNAL_DB_DIR: 'C:\\karaoke\\data',
      ETERNAL_DB_FILE: 'custom.sqlite3',
      TRACKER_DB_PATH: 'tracker.sqlite',
      SCAN_INTERVAL_MS: '60000',
      FINGERPRINT_CHUNK_BYTES: '1024',
      API_PORT: '4400',
      API_HOST: '127.0.0.1',
      DRY_RUN: 'false',
      ETERNAL_WRITE_ENABLED: 'true',
      LOG_LEVEL: 'debug',
      SINGLE_FILE_EXTS: '.MP4, .MKV',
      PAIRED_AUDIO_EXTS: '.MP3, .OGG',
      PAIRED_SIDECAR_EXTS: '.CDG',
    });

    assert.equal(config.mediaRoot, path.resolve('./library'));
    assert.equal(config.eternalDbDir, path.resolve('C:\\karaoke\\data'));
    assert.equal(config.eternalDbFile, 'custom.sqlite3');
    assert.equal(config.trackerDbPath, path.resolve('tracker.sqlite'));
    assert.equal(config.scanIntervalMs, 60_000);
    assert.equal(config.fingerprintChunkBytes, 1024);
    assert.equal(config.apiPort, 4400);
    assert.equal(config.apiHost, '127.0.0.1');
    assert.equal(config.dryRun, false);
    assert.equal(config.eternalWriteEnabled, true);
    assert.equal(config.logLevel, 'debug');
    assert.deepEqual(config.singleFileExts, ['.mp4', '.mkv']);
    assert.deepEqual(config.pairedAudioExts, ['.mp3', '.ogg']);
    assert.deepEqual(config.pairedSidecarExts, ['.cdg']);
  });

  const booleanCases: Array<[string, boolean]> = [
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['yes', true],
    ['on', true],
    ['false', false],
    ['0', false],
    ['no', false],
    ['off', false],
  ];

  for (const [raw, expected] of booleanCases) {
    it(`parses DRY_RUN=${raw} as ${expected}`, () => {
      assert.equal(loadConfig({ DRY_RUN: raw }).dryRun, expected);
    });
  }

  it('treats empty values as unset', () => {
    const config = loadConfig({ MEDIA_ROOT: '   ', API_PORT: '', ETERNAL_DB_FILE: '' });
    assert.equal(config.mediaRoot, path.resolve(DEFAULT_MEDIA_ROOT));
    assert.equal(config.apiPort, DEFAULT_API_PORT);
    assert.equal(config.eternalDbFile, DEFAULT_ETERNAL_DB_FILE);
  });

  it('keeps only the base name of ETERNAL_DB_FILE', () => {
    // POSIX-style paths use the same separator on every platform this suite runs on.
    assert.equal(loadConfig({ ETERNAL_DB_FILE: '/srv/config/database.sqlite3' }).eternalDbFile, 'database.sqlite3');
    assert.equal(loadConfig({ ETERNAL_DB_FILE: 'database.sqlite3' }).eternalDbFile, 'database.sqlite3');
    // Backslashes are path separators only on Windows; `path.basename` follows the
    // host platform, so assert the Windows behaviour only there.
    if (process.platform === 'win32') {
      assert.equal(loadConfig({ ETERNAL_DB_FILE: 'C:\\data\\database.sqlite3' }).eternalDbFile, 'database.sqlite3');
    }
  });

  it('rejects invalid numbers', () => {
    assert.throws(() => loadConfig({ API_PORT: '0' }), /Invalid API_PORT/);
    assert.throws(() => loadConfig({ API_PORT: 'abc' }), /Invalid API_PORT/);
    assert.throws(() => loadConfig({ SCAN_INTERVAL_MS: '10' }), /Invalid SCAN_INTERVAL_MS/);
    assert.throws(() => loadConfig({ FINGERPRINT_CHUNK_BYTES: '0' }), /Invalid FINGERPRINT_CHUNK_BYTES/);
  });

  it('rejects invalid booleans', () => {
    assert.throws(() => loadConfig({ DRY_RUN: 'maybe' }), /Invalid DRY_RUN/);
    assert.throws(() => loadConfig({ ETERNAL_WRITE_ENABLED: '2' }), /Invalid ETERNAL_WRITE_ENABLED/);
  });

  it('rejects invalid log levels', () => {
    assert.throws(() => loadConfig({ LOG_LEVEL: 'verbose' }), /Invalid LOG_LEVEL/);
  });

  it('requires a leading dot in extension lists', () => {
    assert.throws(() => loadConfig({ SINGLE_FILE_EXTS: 'mp4' }), /leading dot/);
    assert.throws(() => loadConfig({ PAIRED_AUDIO_EXTS: '.mp3,ogg' }), /leading dot/);
    assert.throws(() => loadConfig({ PAIRED_SIDECAR_EXTS: '.' }), /leading dot/);
  });

  it('rejects overlapping extension lists', () => {
    assert.throws(
      () => loadConfig({ SINGLE_FILE_EXTS: '.mp3', PAIRED_AUDIO_EXTS: '.mp3' }),
      /both contain \.mp3/,
    );
    assert.throws(
      () => loadConfig({ SINGLE_FILE_EXTS: '.cdg', PAIRED_SIDECAR_EXTS: '.CDG' }),
      /both contain \.cdg/,
    );
  });

  it('deduplicates extensions case-insensitively', () => {
    const config = loadConfig({ SINGLE_FILE_EXTS: '.MP4,.mp4' });
    assert.deepEqual(config.singleFileExts, ['.mp4']);
  });
});
