import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildCuratedBaseName,
  FilenameError,
  planCuratedRenames,
  sanitizeFilenamePart,
  truncateUtf8,
} from '../../src/curation/filename.js';
import { fakeUnit } from '../helpers.js';

const DEFAULT_CONFIG = {
  forbiddenChars: '/\\:*?"<>|',
  maxLength: 180,
};

test('sanitizeFilenamePart replaces forbidden characters and keeps diacritics', () => {
  assert.equal(sanitizeFilenamePart('AC/DC', DEFAULT_CONFIG), 'AC DC');
  assert.equal(sanitizeFilenamePart('Back: In Black?', DEFAULT_CONFIG), 'Back In Black');
  assert.equal(sanitizeFilenamePart('Beyoncé', DEFAULT_CONFIG), 'Beyoncé');
  assert.equal(sanitizeFilenamePart('  .Hello.  ', DEFAULT_CONFIG), 'Hello');
  assert.equal(sanitizeFilenamePart('a\tb\nc', DEFAULT_CONFIG), 'a b c');
});

test('sanitizeFilenamePart rejects values that sanitize to nothing', () => {
  assert.throws(() => sanitizeFilenamePart('   ', DEFAULT_CONFIG), FilenameError);
  assert.throws(() => sanitizeFilenamePart('///', DEFAULT_CONFIG), FilenameError);
});

test('buildCuratedBaseName joins with a single separator and collapses noise', () => {
  assert.equal(buildCuratedBaseName('Artist', 'Song', DEFAULT_CONFIG), 'Artist - Song');
  assert.equal(buildCuratedBaseName('AC/DC', 'Back: In Black', DEFAULT_CONFIG), 'AC DC - Back In Black');
  assert.equal(buildCuratedBaseName('  Artist  ', '  Song -- Live  ', DEFAULT_CONFIG), 'Artist - Song - Live');
});

test('buildCuratedBaseName rejects empty parts', () => {
  assert.throws(() => buildCuratedBaseName('', 'Song', DEFAULT_CONFIG), FilenameError);
  assert.throws(() => buildCuratedBaseName('Artist', '???', DEFAULT_CONFIG), FilenameError);
});

test('truncateUtf8 never splits a code point', () => {
  assert.equal(truncateUtf8('abc', 10), 'abc');
  assert.equal(truncateUtf8('abc', 2), 'ab');
  assert.equal(truncateUtf8('😀😀😀', 5), '😀');
  assert.equal(Buffer.byteLength(truncateUtf8('é'.repeat(50), 20), 'utf8') <= 20, true);
});

test('buildCuratedBaseName caps the base name at the configured byte length', () => {
  const config = { ...DEFAULT_CONFIG, maxLength: 24 };
  const base = buildCuratedBaseName('A very long artist name', 'And a very long title', config);
  assert.equal(Buffer.byteLength(base, 'utf8') <= 24, true);
  assert.notEqual(base, '');
});

test('single-file plan keeps the extension and the directory', () => {
  const unit = fakeUnit({
    currentRelPath: 'Sub Dir/weird_name.MP4',
    currentFilename: 'weird_name.MP4',
  });
  const plan = planCuratedRenames(unit, 'The Artist', 'The Title', DEFAULT_CONFIG);

  assert.equal(plan.baseName, 'The Artist - The Title');
  assert.equal(plan.files.length, 1);
  assert.equal(plan.files[0]?.role, 'single');
  assert.equal(plan.files[0]?.newRelPath, 'Sub Dir/The Artist - The Title.MP4');
  assert.equal(plan.files[0]?.caseOnly, false);
});

test('pair plan gives both files the same base name and sidecar comes first', () => {
  const unit = fakeUnit({
    mediaKind: 'pair',
    currentRelPath: 'Artist - Song.mp3',
    currentFilename: 'Artist - Song.mp3',
    currentSidecarRelPath: 'Artist - Song.cdg',
    currentSidecarFilename: 'Artist - Song.cdg',
  });
  const plan = planCuratedRenames(unit, 'Artist', 'Song (Karaoke)', DEFAULT_CONFIG);

  assert.deepEqual(
    plan.files.map((file) => [file.role, file.newRelPath]),
    [
      ['sidecar', 'Artist - Song (Karaoke).cdg'],
      ['audio', 'Artist - Song (Karaoke).mp3'],
    ],
  );
});

test('a case-only rename is marked so the executor can use a temporary name', () => {
  const unit = fakeUnit({
    currentRelPath: 'artist - song.mp4',
    currentFilename: 'artist - song.mp4',
  });
  const plan = planCuratedRenames(unit, 'Artist', 'Song', DEFAULT_CONFIG);

  assert.equal(plan.files[0]?.newFilename, 'Artist - Song.mp4');
  assert.equal(plan.files[0]?.caseOnly, true);
});

test('unchanged names produce no-op paths', () => {
  const unit = fakeUnit({
    currentRelPath: 'Artist - Song.mp4',
    currentFilename: 'Artist - Song.mp4',
  });
  const plan = planCuratedRenames(unit, 'Artist', 'Song', DEFAULT_CONFIG);

  assert.equal(plan.files[0]?.oldRelPath, plan.files[0]?.newRelPath);
  assert.equal(plan.files[0]?.caseOnly, false);
});
