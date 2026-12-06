import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchMediaUnits } from '../../src/scanner/pairMatcher.js';
import type { MatchedUnit, MediaCandidateFile, PairingConfig } from '../../src/scanner/pairMatcher.js';

const CONFIG: PairingConfig = {
  singleFileExts: ['.mp4', '.mkv'],
  pairedAudioExts: ['.mp3', '.ogg'],
  pairedSidecarExts: ['.cdg'],
};

function candidate(relPath: string, sizeBytes = 1024): MediaCandidateFile {
  const slash = relPath.lastIndexOf('/');
  const filename = slash === -1 ? relPath : relPath.substring(slash + 1);
  const absPath = `F:\\media\\${relPath.replace(/\//g, '\\')}`;
  return { relPath, absPath, filename, sizeBytes, mtimeSec: 1_600_000_000 };
}

function simplify(results: MatchedUnit[]): unknown[] {
  return results.map((result) => {
    switch (result.kind) {
      case 'single':
        return {
          kind: result.kind,
          dir: result.dirRelPath,
          base: result.baseNameLower,
          files: [result.file.relPath],
        };
      case 'pair':
        return {
          kind: result.kind,
          dir: result.dirRelPath,
          base: result.baseNameLower,
          files: [result.audio.relPath, result.sidecar.relPath],
        };
      case 'incomplete':
      case 'conflict':
        return {
          kind: result.kind,
          dir: result.dirRelPath,
          base: result.baseNameLower,
          files: result.files.map((entry) => `${entry.role}:${entry.file.relPath}`),
        };
    }
  });
}

test('a single-file extension becomes one complete single unit', () => {
  const file = candidate('Disc 1/Artist - Song.mp4', 2048);
  const results = matchMediaUnits([file], CONFIG);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'single');
  if (result?.kind !== 'single') return;
  assert.equal(result.dirRelPath, 'Disc 1');
  assert.equal(result.baseNameLower, 'artist - song');
  assert.equal(result.file, file);
});

test('audio + sidecar in the same directory form one complete pair', () => {
  const audio = candidate('Artist - Song.mp3');
  const sidecar = candidate('Artist - Song.cdg');
  const results = matchMediaUnits([audio, sidecar], CONFIG);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'pair');
  if (result?.kind !== 'pair') return;
  assert.equal(result.dirRelPath, '');
  assert.equal(result.baseNameLower, 'artist - song');
  assert.equal(result.audio, audio);
  assert.equal(result.sidecar, sidecar);
});

test('pairing compares base names case-insensitively', () => {
  const audio = candidate('dir/Artist - Song.MP3');
  const sidecar = candidate('dir/artist - song.CDG');
  const results = matchMediaUnits([sidecar, audio], CONFIG);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'pair');
  if (result?.kind !== 'pair') return;
  assert.equal(result.audio, audio);
  assert.equal(result.sidecar, sidecar);
  assert.equal(result.baseNameLower, 'artist - song');
});

test('audio and sidecar in different directories do not pair', () => {
  const audio = candidate('a/Song.mp3');
  const sidecar = candidate('b/Song.cdg');
  const results = matchMediaUnits([sidecar, audio], CONFIG);

  assert.deepEqual(simplify(results), [
    { kind: 'incomplete', dir: 'a', base: 'song', files: ['audio:a/Song.mp3'] },
    { kind: 'incomplete', dir: 'b', base: 'song', files: ['sidecar:b/Song.cdg'] },
  ]);
});

test('multiple audio files sharing a sidecar are a conflict', () => {
  const results = matchMediaUnits(
    [candidate('song.ogg'), candidate('song.mp3'), candidate('song.cdg')],
    CONFIG,
  );

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'conflict');
  if (result?.kind !== 'conflict') return;
  assert.equal(result.baseNameLower, 'song');
  assert.equal(result.detail, '2 audio files (song.mp3, song.ogg) share one sidecar file (song.cdg)');
  assert.deepEqual(
    result.files.map((entry) => `${entry.role}:${entry.file.filename}`),
    ['audio:song.mp3', 'audio:song.ogg', 'sidecar:song.cdg'],
  );
});

test('multiple sidecar files sharing an audio are a conflict', () => {
  const config: PairingConfig = { ...CONFIG, pairedSidecarExts: ['.cdg', '.cdgx'] };
  const results = matchMediaUnits([candidate('song.mp3'), candidate('song.cdg'), candidate('song.cdgx')], config);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'conflict');
  if (result?.kind !== 'conflict') return;
  assert.equal(result.detail, '2 sidecar files (song.cdg, song.cdgx) share one audio file (song.mp3)');
});

test('multiple audio files without a sidecar are still a conflict', () => {
  const results = matchMediaUnits([candidate('song.mp3'), candidate('song.ogg')], CONFIG);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'conflict');
  if (result?.kind !== 'conflict') return;
  assert.equal(result.detail, '2 audio files (song.mp3, song.ogg) share the base name "song"');
});

test('multiple sidecar files without an audio are a conflict', () => {
  const config: PairingConfig = { ...CONFIG, pairedSidecarExts: ['.cdg', '.cdgx'] };
  const results = matchMediaUnits([candidate('song.cdg'), candidate('song.cdgx')], config);

  assert.equal(results.length, 1);
  assert.equal(results[0]?.kind, 'conflict');
});

test('an audio file without a sidecar is incomplete', () => {
  const audio = candidate('Disc 1/Song.mp3');
  const results = matchMediaUnits([audio], CONFIG);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'incomplete');
  if (result?.kind !== 'incomplete') return;
  assert.equal(result.dirRelPath, 'Disc 1');
  assert.equal(result.baseNameLower, 'song');
  assert.equal(
    result.detail,
    'audio file "Song.mp3" has no matching sidecar file in the same directory (expected one of: .cdg)',
  );
  assert.deepEqual(
    result.files.map((entry) => `${entry.role}:${entry.file.filename}`),
    ['audio:Song.mp3'],
  );
});

test('a sidecar without an audio is incomplete', () => {
  const results = matchMediaUnits([candidate('Song.cdg')], CONFIG);

  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.kind, 'incomplete');
  if (result?.kind !== 'incomplete') return;
  assert.equal(
    result.detail,
    'sidecar file "Song.cdg" has no matching audio file in the same directory (expected one of: .mp3, .ogg)',
  );
  assert.deepEqual(
    result.files.map((entry) => `${entry.role}:${entry.file.filename}`),
    ['sidecar:Song.cdg'],
  );
});

test('several single-file extensions with the same base become separate units', () => {
  const results = matchMediaUnits([candidate('Song.mkv'), candidate('Song.mp4')], CONFIG);

  assert.deepEqual(simplify(results), [
    { kind: 'single', dir: '', base: 'song', files: ['Song.mkv'] },
    { kind: 'single', dir: '', base: 'song', files: ['Song.mp4'] },
  ]);
});

test('a single-file unit and a pair can share one base name', () => {
  const results = matchMediaUnits([candidate('song.mp4'), candidate('song.mp3'), candidate('song.cdg')], CONFIG);

  assert.deepEqual(simplify(results), [
    { kind: 'single', dir: '', base: 'song', files: ['song.mp4'] },
    { kind: 'pair', dir: '', base: 'song', files: ['song.mp3', 'song.cdg'] },
  ]);
});

test('candidates with unsupported extensions are ignored defensively', () => {
  const results = matchMediaUnits([candidate('notes.txt'), candidate('cover.jpg')], CONFIG);
  assert.deepEqual(results, []);
});

test('output ordering is deterministic regardless of input order', () => {
  const files = [
    candidate('b/z.mp4'),
    candidate('a/Song.cdg'),
    candidate('a/Song.mp3'),
    candidate('a/Another Song.mkv'),
    candidate('a/Artist - Single.mp4'),
  ];

  const forward = simplify(matchMediaUnits(files, CONFIG));
  const backward = simplify(matchMediaUnits([...files].reverse(), CONFIG));

  assert.deepEqual(backward, forward);
  assert.deepEqual(forward, [
    { kind: 'single', dir: 'a', base: 'another song', files: ['a/Another Song.mkv'] },
    { kind: 'single', dir: 'a', base: 'artist - single', files: ['a/Artist - Single.mp4'] },
    { kind: 'pair', dir: 'a', base: 'song', files: ['a/Song.mp3', 'a/Song.cdg'] },
    { kind: 'single', dir: 'b', base: 'z', files: ['b/z.mp4'] },
  ]);
});

test('empty input produces no results', () => {
  assert.deepEqual(matchMediaUnits([], CONFIG), []);
});
