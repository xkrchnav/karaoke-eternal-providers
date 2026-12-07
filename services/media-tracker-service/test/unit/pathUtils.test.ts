import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import {
  absolutePathFromRelative,
  baseNameOfRelativePath,
  classifyExtension,
  compareDeterministic,
  compareIgnoreCase,
  equalsIgnoreCase,
  getBaseName,
  getFileExtension,
  isPairedAudioExtension,
  isPairedSidecarExtension,
  isPathInsideRoot,
  isSingleFileExtension,
  isSupportedExtension,
  joinRelativePath,
  normalizeRelativePath,
  relativeDirName,
  relativePathFromAbsolute,
  splitFileExtension,
  toPosixPath,
} from '../../src/scanner/pathUtils.js';

const EXTENSIONS = {
  singleFileExts: ['.mp4', '.mkv'],
  pairedAudioExts: ['.mp3', '.ogg'],
  pairedSidecarExts: ['.cdg'],
} as const;

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-tracker-paths-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('toPosixPath converts Windows separators only on Windows', () => {
  assert.equal(toPosixPath('a\\b\\c.mp3', '\\'), 'a/b/c.mp3');
  assert.equal(toPosixPath('a/b/c.mp3', '\\'), 'a/b/c.mp3');
  assert.equal(toPosixPath('C:\\Media\\Artist - Song.mp4', '\\'), 'C:/Media/Artist - Song.mp4');
  assert.equal(toPosixPath('', '\\'), '');
  // On POSIX a backslash is part of the file name ("AC\DC - Song.mp3").
  assert.equal(toPosixPath('AC\\DC - Song.mp3', '/'), 'AC\\DC - Song.mp3');
  assert.equal(toPosixPath('a/b/c.mp3', '/'), 'a/b/c.mp3');
});

test('normalizeRelativePath produces normalized POSIX relative paths', () => {
  assert.equal(normalizeRelativePath(''), '');
  assert.equal(normalizeRelativePath('.'), '');
  assert.equal(normalizeRelativePath('./a/b.mp3'), 'a/b.mp3');
  assert.equal(normalizeRelativePath('/a/b.mp3'), 'a/b.mp3');
  assert.equal(normalizeRelativePath('a//b///c.mp3'), 'a/b/c.mp3');
  assert.equal(
    normalizeRelativePath('a\\b\\c.mp3'),
    path.sep === '\\' ? 'a/b/c.mp3' : 'a\\b\\c.mp3',
  );
  assert.equal(normalizeRelativePath('a/b/'), 'a/b');
});

test('normalizeRelativePath refuses to escape its root', () => {
  assert.throws(() => normalizeRelativePath('../outside.mp3'), RangeError);
  assert.throws(() => normalizeRelativePath('a/../../outside.mp3'), RangeError);
});

test('splitFileExtension splits the last extension and lowercases it', () => {
  assert.deepEqual(splitFileExtension('Artist - Song.mp3'), { baseName: 'Artist - Song', extension: '.mp3' });
  assert.deepEqual(splitFileExtension('Artist - Song.MP4'), { baseName: 'Artist - Song', extension: '.mp4' });
  assert.deepEqual(splitFileExtension('archive.tar.gz'), { baseName: 'archive.tar', extension: '.gz' });
  assert.deepEqual(splitFileExtension('No Extension'), { baseName: 'No Extension', extension: '' });
  assert.deepEqual(splitFileExtension('.hiddenfile'), { baseName: '.hiddenfile', extension: '' });
  assert.deepEqual(splitFileExtension(''), { baseName: '', extension: '' });
});

test('getFileExtension / getBaseName agree with splitFileExtension', () => {
  assert.equal(getFileExtension('The Beatles - Help!.CDG'), '.cdg');
  assert.equal(getBaseName('The Beatles - Help!.CDG'), 'The Beatles - Help!');
  assert.equal(getFileExtension('no-extension'), '');
  assert.equal(getBaseName('no-extension'), 'no-extension');
});

test('classifyExtension classifies against the configured lists', () => {
  assert.equal(classifyExtension('.mp4', EXTENSIONS), 'single');
  assert.equal(classifyExtension('.MKV', EXTENSIONS), 'single');
  assert.equal(classifyExtension('.mp3', EXTENSIONS), 'paired-audio');
  assert.equal(classifyExtension('.OGG', EXTENSIONS), 'paired-audio');
  assert.equal(classifyExtension('.cdg', EXTENSIONS), 'paired-sidecar');
  assert.equal(classifyExtension('.zip', EXTENSIONS), 'unsupported');
  assert.equal(classifyExtension('.json', EXTENSIONS), 'unsupported');
  assert.equal(classifyExtension('', EXTENSIONS), 'unsupported');
});

test('extension predicates agree with classifyExtension', () => {
  assert.equal(isSupportedExtension('.mp4', EXTENSIONS), true);
  assert.equal(isSupportedExtension('.txt', EXTENSIONS), false);
  assert.equal(isSingleFileExtension('.mp4', EXTENSIONS), true);
  assert.equal(isSingleFileExtension('.mp3', EXTENSIONS), false);
  assert.equal(isPairedAudioExtension('.mp3', EXTENSIONS), true);
  assert.equal(isPairedAudioExtension('.cdg', EXTENSIONS), false);
  assert.equal(isPairedSidecarExtension('.cdg', EXTENSIONS), true);
  assert.equal(isPairedSidecarExtension('.mp3', EXTENSIONS), false);
});

test('relative path component helpers', () => {
  assert.equal(relativeDirName('root.mp4'), '');
  assert.equal(relativeDirName('sub/song.mp3'), 'sub');
  assert.equal(relativeDirName('sub/dir/song.mp3'), 'sub/dir');
  assert.equal(baseNameOfRelativePath('sub/dir/song.mp3'), 'song.mp3');
  assert.equal(baseNameOfRelativePath('song.mp3'), 'song.mp3');
  assert.equal(joinRelativePath('', 'song.mp3'), 'song.mp3');
  assert.equal(joinRelativePath('sub/dir', 'song.mp3'), 'sub/dir/song.mp3');
  assert.equal(joinRelativePath('.', 'song.mp3'), 'song.mp3');
});

test('isPathInsideRoot compares resolved paths, not string prefixes', async (t) => {
  const root = await makeTempDir(t);
  const sub = path.join(root, 'sub');
  await fs.mkdir(sub);

  assert.equal(isPathInsideRoot(root, root), true);
  assert.equal(isPathInsideRoot(root, path.join(root, 'song.mp3')), true);
  assert.equal(isPathInsideRoot(root, path.join(sub, 'song.mp3')), true);
  assert.equal(isPathInsideRoot(root, path.resolve(root, '..', 'elsewhere', 'song.mp3')), false);
  // A sibling directory whose name starts with the root's name is not inside.
  assert.equal(isPathInsideRoot(root, `${root}-other${path.sep}song.mp3`), false);
});

test('relativePathFromAbsolute converts absolute paths inside the root', async (t) => {
  const root = await makeTempDir(t);
  const nestedDir = path.join(root, 'sub dir', 'nested');
  await fs.mkdir(nestedDir, { recursive: true });
  const file = path.join(nestedDir, 'Artist - Song.mp3');
  await fs.writeFile(file, 'x');

  assert.equal(relativePathFromAbsolute(root, file), 'sub dir/nested/Artist - Song.mp3');
  assert.equal(relativePathFromAbsolute(root, path.join(root, 'root.mp4')), 'root.mp4');
});

test('relativePathFromAbsolute rejects paths outside the root and the root itself', async (t) => {
  const root = await makeTempDir(t);
  const outside = path.join(path.dirname(root), `outside-${path.basename(root)}`, 'song.mp3');

  assert.throws(() => relativePathFromAbsolute(root, outside), RangeError);
  assert.throws(() => relativePathFromAbsolute(root, root), RangeError);
});

test('absolutePathFromRelative round-trips and rejects escaping paths', async (t) => {
  const root = await makeTempDir(t);
  const absolute = absolutePathFromRelative(root, 'sub/Artist - Song.mp3');

  assert.equal(absolute, path.join(root, 'sub', 'Artist - Song.mp3'));
  assert.equal(relativePathFromAbsolute(root, absolute), 'sub/Artist - Song.mp3');

  assert.throws(() => absolutePathFromRelative(root, ''), RangeError);
  assert.throws(() => absolutePathFromRelative(root, '../outside.mp3'), RangeError);
  if (path.sep === '\\') {
    assert.throws(() => absolutePathFromRelative(root, '..\\outside.mp3'), RangeError);
  } else {
    // A POSIX file may literally be named "..\outside.mp3"; it stays inside the root.
    assert.equal(absolutePathFromRelative(root, '..\\outside.mp3'), path.join(root, '..\\outside.mp3'));
  }
});

test('equalsIgnoreCase compares without assuming filesystem case sensitivity', () => {
  assert.equal(equalsIgnoreCase('Song.MP3', 'song.mp3'), true);
  assert.equal(equalsIgnoreCase('Song.mp3', 'song.ogg'), false);
  assert.equal(compareIgnoreCase('a', 'B'), -1);
  assert.equal(compareIgnoreCase('B', 'a'), 1);
  assert.equal(compareIgnoreCase('song', 'SONG'), 0);
});

test('compareDeterministic adds an exact-string tie-break for stable sorting', () => {
  assert.equal(compareDeterministic('a', 'b'), -1);
  assert.equal(compareDeterministic('b', 'a'), 1);
  assert.equal(compareDeterministic('song', 'SONG'), 1); // 'SONG' < 'song' by code unit
  assert.equal(compareDeterministic('SONG', 'song'), -1);
  assert.equal(compareDeterministic('same', 'same'), 0);
  assert.deepEqual(['b', 'A', 'a', 'B'].sort(compareDeterministic), ['A', 'a', 'B', 'b']);
});
