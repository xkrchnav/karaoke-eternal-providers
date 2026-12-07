import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_ADMIN_USERNAME,
  DEFAULT_ARTIST_SUGGEST_MIN_CHARS,
  DEFAULT_AUTO_APPROVE_BLOCKLIST,
  DEFAULT_FILENAME_FORBIDDEN_CHARS,
  DEFAULT_MEDIA_ROOT,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_TRACKER_DB_PATH,
  loadConfig,
  readBlocklist,
  readBoolean,
} from '../../src/config.js';

const EMPTY_ENV = { LOG_LEVEL: 'silent' };

test('loadConfig applies safe defaults', () => {
  const config = loadConfig(EMPTY_ENV);

  assert.equal(config.mediaRoot, path.resolve(DEFAULT_MEDIA_ROOT));
  assert.equal(config.trackerDbPath, path.resolve(DEFAULT_TRACKER_DB_PATH));
  assert.equal(config.apiPort, 4300);
  assert.equal(config.adminUsername, DEFAULT_ADMIN_USERNAME);
  assert.equal(config.unsafeAnonymous, false);
  assert.equal(config.adminPasswordHash, null);
  assert.equal(config.sessionSecret, null);
  assert.equal(config.sessionTtlMs, DEFAULT_SESSION_TTL_MS);
  assert.equal(config.sessionCookieName, 'tracker_session');
  assert.equal(config.secureCookies, false);
  assert.equal(config.feedToken, null);
  assert.equal(config.autoApproveKnownArtists, true);
  assert.deepEqual(config.autoApproveBlocklist, readBlocklist({}, 'AUTO_APPROVE_BLOCKLIST'));
  assert.deepEqual(config.autoApproveBlocklist, ['unknown', 'various', 'various artists']);
  assert.equal(config.filenameForbiddenChars, DEFAULT_FILENAME_FORBIDDEN_CHARS);
  assert.equal(config.filenameMaxLength, 180);
  assert.equal(config.artistSuggestMinChars, DEFAULT_ARTIST_SUGGEST_MIN_CHARS);
  assert.equal(config.artistSuggestMinChars, 3);
  assert.deepEqual(config.singleFileExts, ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v']);
  assert.deepEqual(config.pairedAudioExts, ['.mp3', '.ogg', '.wav', '.flac', '.m4a']);
  assert.deepEqual(config.pairedSidecarExts, ['.cdg']);
});

test('loadConfig reads and normalizes extension lists', () => {
  const config = loadConfig({
    ...EMPTY_ENV,
    SINGLE_FILE_EXTS: '.MP4, .mkv',
    PAIRED_AUDIO_EXTS: '.MP3',
    PAIRED_SIDECAR_EXTS: '.CDG',
  });

  assert.deepEqual(config.singleFileExts, ['.mp4', '.mkv']);
  assert.deepEqual(config.pairedAudioExts, ['.mp3']);
  assert.deepEqual(config.pairedSidecarExts, ['.cdg']);
});

test('loadConfig rejects overlapping extension lists', () => {
  assert.throws(
    () =>
      loadConfig({
        ...EMPTY_ENV,
        SINGLE_FILE_EXTS: '.mp3',
        PAIRED_AUDIO_EXTS: '.mp3',
      }),
    /both contain \.mp3/,
  );
});

test('loadConfig rejects malformed extension entries', () => {
  assert.throws(() => loadConfig({ ...EMPTY_ENV, SINGLE_FILE_EXTS: 'mp4' }), /leading dot/);
  assert.throws(() => loadConfig({ ...EMPTY_ENV, SINGLE_FILE_EXTS: '.m*p4' }), /letters\/digits/);
});

test('loadConfig parses integers with bounds', () => {
  assert.equal(loadConfig({ ...EMPTY_ENV, API_PORT: '5000' }).apiPort, 5000);
  assert.throws(() => loadConfig({ ...EMPTY_ENV, API_PORT: '0' }), /between 1 and 65535/);
  assert.throws(() => loadConfig({ ...EMPTY_ENV, SCAN_INTERVAL_MS: 'nope' }), /expected an integer/);
  assert.throws(() => loadConfig({ ...EMPTY_ENV, FILENAME_MAX_LENGTH: '5' }), /between 16 and 240/);
  assert.equal(loadConfig({ ...EMPTY_ENV, ARTIST_SUGGEST_MIN_CHARS: '5' }).artistSuggestMinChars, 5);
  assert.throws(
    () => loadConfig({ ...EMPTY_ENV, ARTIST_SUGGEST_MIN_CHARS: '0' }),
    /between 1 and 50/,
  );
});

test('loadConfig rejects invalid log levels', () => {
  assert.throws(() => loadConfig({ LOG_LEVEL: 'verbose' }), /Invalid LOG_LEVEL/);
});

test('readBoolean accepts the documented boolean spellings', () => {
  for (const value of ['true', '1', 'yes', 'on', 'TRUE']) {
    assert.equal(readBoolean({ FLAG: value }, 'FLAG', false), true);
  }
  for (const value of ['false', '0', 'no', 'off', 'FALSE']) {
    assert.equal(readBoolean({ FLAG: value }, 'FLAG', true), false);
  }
  assert.throws(() => readBoolean({ FLAG: 'maybe' }, 'FLAG', true), /expected a boolean/);
});

test('readBlocklist normalizes and de-duplicates artist keys', () => {
  assert.deepEqual(readBlocklist({ AUTO_APPROVE_BLOCKLIST: 'The Unknown, VARIOUS, various,' }, 'AUTO_APPROVE_BLOCKLIST'), [
    'unknown',
    'various',
  ]);
  assert.deepEqual(readBlocklist({ AUTO_APPROVE_BLOCKLIST: '' }, 'AUTO_APPROVE_BLOCKLIST'), []);
});

test('admin configuration requires a valid hash and a long secret', () => {
  const hash = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA';

  assert.throws(
    () => loadConfig({ ...EMPTY_ENV, TRACKER_ADMIN_PASSWORD_HASH: 'plaintext' }),
    /expected an argon2 PHC string/,
  );

  assert.throws(
    () => loadConfig({ ...EMPTY_ENV, TRACKER_ADMIN_PASSWORD_HASH: hash }),
    /TRACKER_SESSION_SECRET/,
  );

  assert.throws(
    () =>
      loadConfig({
        ...EMPTY_ENV,
        TRACKER_ADMIN_PASSWORD_HASH: hash,
        TRACKER_SESSION_SECRET: 'short',
      }),
    /at least 32 characters/,
  );

  const config = loadConfig({
    ...EMPTY_ENV,
    TRACKER_ADMIN_PASSWORD_HASH: hash,
    TRACKER_SESSION_SECRET: 'x'.repeat(32),
  });
  assert.equal(config.adminPasswordHash, hash);
  assert.equal(config.sessionSecret, 'x'.repeat(32));
});

test('a Compose-escaped admin hash (doubled dollars) is accepted', () => {
  const config = loadConfig({
    ...EMPTY_ENV,
    TRACKER_ADMIN_PASSWORD_HASH:
      '$$argon2id$$v=19$$m=65536,t=3,p=4$$c2FsdA$$aGFzaA',
    TRACKER_SESSION_SECRET: 'x'.repeat(32),
  });

  assert.equal(
    config.adminPasswordHash,
    '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA',
  );
});

test('UNSAFE_ANONYMOUS is parsed and needs no credentials', () => {
  const config = loadConfig({ ...EMPTY_ENV, UNSAFE_ANONYMOUS: 'true' });
  assert.equal(config.unsafeAnonymous, true);
  assert.equal(config.adminPasswordHash, null);
  assert.equal(config.sessionSecret, null);

  assert.equal(loadConfig({ ...EMPTY_ENV, UNSAFE_ANONYMOUS: 'false' }).unsafeAnonymous, false);
  assert.throws(
    () => loadConfig({ ...EMPTY_ENV, UNSAFE_ANONYMOUS: 'maybe' }),
    /Invalid UNSAFE_ANONYMOUS/,
  );
});

test('a hash mangled by Compose interpolation gets an actionable error', () => {
  assert.throws(
    () =>
      loadConfig({
        ...EMPTY_ENV,
        TRACKER_ADMIN_PASSWORD_HASH: '=19=65536,t=3,p=4',
        TRACKER_SESSION_SECRET: 'x'.repeat(32),
      }),
    /Docker Compose expands|escape it/,
  );
});

test('custom filenames and cookie names are validated', () => {
  const config = loadConfig({
    ...EMPTY_ENV,
    FILENAME_FORBIDDEN_CHARS: '#',
    FILENAME_MAX_LENGTH: '120',
    TRACKER_SESSION_COOKIE_NAME: 'my_session',
  });
  assert.equal(config.filenameForbiddenChars, '#');
  assert.equal(config.filenameMaxLength, 120);
  assert.equal(config.sessionCookieName, 'my_session');

  assert.throws(
    () => loadConfig({ ...EMPTY_ENV, TRACKER_SESSION_COOKIE_NAME: 'bad name' }),
    /valid cookie name/,
  );
});

test('default blocklist matches the documented default', () => {
  assert.equal(DEFAULT_AUTO_APPROVE_BLOCKLIST, 'unknown,various,various artists');
});

test('TRACKER_FEED_TOKEN must be long and free of spaces', () => {
  assert.equal(loadConfig({ ...EMPTY_ENV, TRACKER_FEED_TOKEN: 'feed-token-0123456789' }).feedToken, 'feed-token-0123456789');
  assert.throws(() => loadConfig({ ...EMPTY_ENV, TRACKER_FEED_TOKEN: 'short' }), /TRACKER_FEED_TOKEN/);
  assert.throws(() => loadConfig({ ...EMPTY_ENV, TRACKER_FEED_TOKEN: 'has a space in the middle' }), /TRACKER_FEED_TOKEN/);
});
