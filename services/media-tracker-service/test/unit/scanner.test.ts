import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import type { Logger, LogLevel } from '../../src/logger.js';
import { hashFileFingerprint, pairUnitFingerprint, singleUnitFingerprint } from '../../src/scanner/fingerprint.js';
import { parseMediaFilename } from '../../src/scanner/mediaParser.js';
import { MediaRootScanner } from '../../src/scanner/scanner.js';
import { compareDeterministic } from '../../src/scanner/pathUtils.js';
import type { ScanOutcome, ScannedUnit, ScannerConfig } from '../../src/types.js';

interface RecordedLog {
  level: Exclude<LogLevel, 'silent'>;
  message: string;
  meta: Record<string, unknown> | undefined;
}

function createRecordingLogger(): { logger: Logger; messages: RecordedLog[] } {
  const messages: RecordedLog[] = [];
  const record =
    (level: RecordedLog['level']) =>
    (message: string, meta?: Record<string, unknown>): void => {
      messages.push({ level, message, meta });
    };

  return {
    logger: {
      error: record('error'),
      warn: record('warn'),
      info: record('info'),
      debug: record('debug'),
    },
    messages,
  };
}

async function makeMediaRoot(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-tracker-scanner-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeMediaFile(root: string, relPath: string, content: string | Uint8Array): Promise<string> {
  const absPath = path.join(root, ...relPath.split('/'));
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, content);
  return absPath;
}

function makeConfig(mediaRoot: string): ScannerConfig {
  return {
    mediaRoot,
    fingerprintChunkBytes: 8,
    singleFileExts: ['.mp4', '.mkv'],
    pairedAudioExts: ['.mp3', '.ogg'],
    pairedSidecarExts: ['.cdg'],
  };
}

async function scan(root: string, messages: RecordedLog[]): Promise<ScanOutcome> {
  const scanner = new MediaRootScanner(makeConfig(root), {
    error: (message, meta) => messages.push({ level: 'error', message, meta }),
    warn: (message, meta) => messages.push({ level: 'warn', message, meta }),
    info: (message, meta) => messages.push({ level: 'info', message, meta }),
    debug: (message, meta) => messages.push({ level: 'debug', message, meta }),
  });
  return scanner.scan();
}

function unitAt(outcome: ScanOutcome, index: number): ScannedUnit {
  const unit = outcome.units[index];
  if (unit === undefined) throw new Error(`expected a scan unit at index ${index}`);
  return unit;
}

test('an empty media root produces an empty outcome', async (t) => {
  const root = await makeMediaRoot(t);
  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.deepEqual(outcome, { units: [], issues: [], filesSeen: 0, unsupportedFiles: 0 });
  assert.ok(messages.some((entry) => entry.level === 'info' && entry.message === 'media root scan complete'));
  assert.equal(messages.filter((entry) => entry.level === 'error').length, 0);
});

test('a backslash in a POSIX file name stays part of the name', async (t) => {
  if (path.sep === '\\') {
    t.skip('Windows file names cannot contain a backslash');
    return;
  }
  const root = await makeMediaRoot(t);
  await fs.writeFile(path.join(root, 'AC\\DC - Song.mp4'), 'video');

  const outcome = await scan(root, []);

  assert.equal(unitAt(outcome, 0).primaryFile.relPath, 'AC\\DC - Song.mp4');
});

test('scans a single-file unit with fingerprint, mtime and parsed metadata', async (t) => {
  const root = await makeMediaRoot(t);
  const content = 'video bytes here';
  const absPath = await writeMediaFile(root, 'Artist - Song.mp4', content);
  const mtime = new Date('2020-01-02T03:04:05.678Z');
  await fs.utimes(absPath, mtime, mtime);

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);
  const unit = unitAt(outcome, 0);

  assert.equal(outcome.units.length, 1);
  assert.equal(outcome.issues.length, 0);
  assert.equal(outcome.filesSeen, 1);
  assert.equal(outcome.unsupportedFiles, 0);

  assert.equal(unit.mediaKind, 'single');
  assert.equal(unit.files.length, 1);
  assert.deepEqual(
    unit.files.map((entry) => entry.role),
    ['single'],
  );
  assert.equal(unit.sidecarFile, null);
  assert.equal(unit.sizeBytesTotal, Buffer.byteLength(content));

  const file = unit.primaryFile;
  assert.equal(file, unit.files[0]?.file);
  assert.equal(file.relPath, 'Artist - Song.mp4');
  assert.equal(file.filename, 'Artist - Song.mp4');
  assert.equal(file.extension, '.mp4');
  assert.equal(file.absPath, absPath);
  assert.equal(file.sizeBytes, Buffer.byteLength(content));
  assert.equal(file.mtimeSec, Math.floor(mtime.getTime() / 1000));

  const expectedFingerprint = await hashFileFingerprint(absPath, 8);
  assert.deepEqual(file.fingerprint, expectedFingerprint);
  assert.equal(unit.unitFingerprint, singleUnitFingerprint(expectedFingerprint.fileHash));
  assert.deepEqual(unit.parsed, {
    artist: 'Artist',
    artistNorm: 'Artist',
    title: 'Song',
    titleNorm: 'Song',
  });
});

test('scans a paired unit from a nested directory, case-insensitively', async (t) => {
  const root = await makeMediaRoot(t);
  // Audio content is longer than 2 * chunkBytes to exercise the first/last-chunk path.
  const audioContent = 'audio-content-123456789';
  const sidecarContent = 'cdg-content';
  const audioAbs = await writeMediaFile(root, 'sub/The Beatles - Help!.mp3', audioContent);
  const sidecarAbs = await writeMediaFile(root, 'sub/the beatles - help!.CDG', sidecarContent);

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);
  const unit = unitAt(outcome, 0);

  assert.equal(outcome.units.length, 1);
  assert.equal(outcome.issues.length, 0);
  assert.equal(outcome.filesSeen, 2);

  assert.equal(unit.mediaKind, 'pair');
  assert.deepEqual(
    unit.files.map((entry) => entry.role),
    ['audio', 'sidecar'],
  );

  const audio = unit.primaryFile;
  const sidecar = unit.sidecarFile;
  assert.equal(audio.relPath, 'sub/The Beatles - Help!.mp3');
  assert.equal(sidecar?.relPath, 'sub/the beatles - help!.CDG');
  assert.equal(unit.files[0]?.file, audio);
  assert.equal(unit.files[1]?.file, sidecar);
  assert.equal(unit.sizeBytesTotal, Buffer.byteLength(audioContent) + Buffer.byteLength(sidecarContent));

  const audioFingerprint = await hashFileFingerprint(audioAbs, 8);
  const sidecarFingerprint = await hashFileFingerprint(sidecarAbs, 8);
  assert.deepEqual(audio.fingerprint, audioFingerprint);
  assert.deepEqual(sidecar?.fingerprint, sidecarFingerprint);
  assert.equal(unit.unitFingerprint, pairUnitFingerprint(audioFingerprint.fileHash, sidecarFingerprint.fileHash));

  // Metadata comes from the audio filename, never from the .cdg name.
  assert.deepEqual(unit.parsed, {
    artist: 'Beatles, The',
    artistNorm: 'Beatles',
    title: 'Help!',
    titleNorm: 'Help',
  });
});

test('counts files with unsupported extensions and ignores them', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'notes.txt', 'not media');
  await writeMediaFile(root, 'cover.JPG', 'not media either');
  await writeMediaFile(root, 'disc/Artist - Song.mp4', 'video');

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.equal(outcome.units.length, 1);
  assert.equal(outcome.units[0]?.primaryFile.relPath, 'disc/Artist - Song.mp4');
  assert.equal(outcome.unsupportedFiles, 2);
  assert.equal(outcome.filesSeen, 1);
  assert.ok(messages.some((entry) => entry.level === 'debug' && entry.message.includes('unsupported extension')));
});

test('reports an audio file without a sidecar as incomplete', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'Disc 1/Artist - Song.mp3', 'audio bytes');

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.equal(outcome.units.length, 0);
  assert.equal(outcome.filesSeen, 1);
  assert.equal(outcome.issues.length, 1);

  const issue = outcome.issues[0];
  assert.equal(issue?.kind, 'incomplete');
  assert.equal(issue?.dirRelPath, 'Disc 1');
  assert.equal(issue?.baseName, 'artist - song');
  assert.deepEqual(
    issue?.files.map((entry) => entry.role),
    ['audio'],
  );
  assert.equal(issue?.files[0]?.file.relPath, 'Disc 1/Artist - Song.mp3');
  assert.equal(
    issue?.detail,
    'audio file "Artist - Song.mp3" has no matching sidecar file in the same directory (expected one of: .cdg)',
  );
  // Issue files carry fingerprints, like unit files.
  assert.ok(issue?.files[0]?.file.fingerprint.fileHash);
  assert.ok(messages.some((entry) => entry.level === 'debug' && entry.message === 'incomplete media unit detected'));
});

test('reports multiple audio files sharing one sidecar as a conflict', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'song.mp3', 'audio mp3');
  await writeMediaFile(root, 'song.ogg', 'audio ogg');
  await writeMediaFile(root, 'song.cdg', 'graphics');

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.equal(outcome.units.length, 0);
  assert.equal(outcome.issues.length, 1);
  assert.equal(outcome.filesSeen, 3);

  const issue = outcome.issues[0];
  assert.equal(issue?.kind, 'conflict');
  assert.equal(issue?.baseName, 'song');
  assert.equal(issue?.detail, '2 audio files (song.mp3, song.ogg) share one sidecar file (song.cdg)');
  assert.deepEqual(
    issue?.files.map((entry) => `${entry.role}:${entry.file.filename}`),
    ['audio:song.mp3', 'audio:song.ogg', 'sidecar:song.cdg'],
  );
  const conflictWarnings = messages.filter(
    (entry) => entry.level === 'warn' && entry.message === 'ambiguous media unit reported as conflict',
  );
  assert.equal(conflictWarnings.length, 1);
});

test('a single-file unit and a pair can coexist with one base name', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'song.mp4', 'video');
  await writeMediaFile(root, 'song.mp3', 'audio');
  await writeMediaFile(root, 'song.cdg', 'graphics');

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.equal(outcome.units.length, 2);
  assert.equal(outcome.issues.length, 0);
  assert.equal(outcome.filesSeen, 3);
  // Deterministic sort by primary relPath: song.mp3 before song.mp4.
  assert.deepEqual(
    outcome.units.map((unit) => `${unit.mediaKind}:${unit.primaryFile.relPath}`),
    ['pair:song.mp3', 'single:song.mp4'],
  );
});

test('warns when an audio file and its sidecar are in different directories', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'a/Song.mp3', 'audio bytes');
  await writeMediaFile(root, 'b/Song.cdg', 'graphics bytes');

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.equal(outcome.units.length, 0);
  assert.equal(outcome.issues.length, 2);
  assert.deepEqual(
    outcome.issues.map((issue) => `${issue.kind}:${issue.dirRelPath}/${issue.baseName}`),
    ['incomplete:a/song', 'incomplete:b/song'],
  );

  const splitPairWarnings = messages.filter(
    (entry) => entry.level === 'warn' && entry.message.includes('different directories'),
  );
  assert.equal(splitPairWarnings.length, 2);
  assert.deepEqual(splitPairWarnings[0]?.meta?.otherDirectories, ['b']);
  assert.deepEqual(splitPairWarnings[1]?.meta?.otherDirectories, ['a']);
});

test('repeated scans produce identical outcomes', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'z/Zebra - Last.mp4', 'z-last');
  await writeMediaFile(root, 'a/Apple - First.mkv', 'a-first');
  await writeMediaFile(root, 'a/Apple - First.mp3', 'a-pair-audio');
  await writeMediaFile(root, 'a/apple - first.cdg', 'a-pair-sidecar');
  await writeMediaFile(root, 'm/Missing - Sidecar.cdg', 'orphan');
  await writeMediaFile(root, 'ignore.txt', 'nope');

  const messages: RecordedLog[] = [];
  const first = await scan(root, messages);
  const second = await scan(root, messages);

  assert.deepEqual(second, first);
  assert.ok(first.units.length > 0);

  const unitPaths = first.units.map((unit) => unit.primaryFile.relPath);
  assert.deepEqual(unitPaths, [...unitPaths].sort(compareDeterministic));

  const issueDirs = first.issues.map((issue) => issue.dirRelPath);
  assert.deepEqual(issueDirs, [...issueDirs].sort(compareDeterministic));
});

test('rejects a missing MEDIA_ROOT instead of reporting an empty library', async (t) => {
  const root = await makeMediaRoot(t);
  const missingRoot = path.join(root, 'does-not-exist');
  const messages: RecordedLog[] = [];

  await assert.rejects(scan(missingRoot, messages), /cannot read MEDIA_ROOT/);
});

test('skips symlinked files and directories', async (t) => {
  const root = await makeMediaRoot(t);
  await writeMediaFile(root, 'real/linked.mp4', 'video');
  const realDir = path.join(root, 'real');
  const linkDir = path.join(root, 'linked-dir');

  try {
    // Junctions work on Windows without elevated privileges; plain symlinks work
    // on POSIX. If neither is permitted, the test documents and skips.
    await fs.symlink(realDir, linkDir, 'junction');
  } catch {
    t.diagnostic('filesystem does not allow creating directory links; skipping symlink assertions');
    return;
  }

  const messages: RecordedLog[] = [];
  const outcome = await scan(root, messages);

  assert.deepEqual(
    outcome.units.map((unit) => unit.primaryFile.relPath),
    ['real/linked.mp4'],
  );
  assert.ok(messages.some((entry) => entry.level === 'debug' && entry.message === 'skipping symlink'));
});
