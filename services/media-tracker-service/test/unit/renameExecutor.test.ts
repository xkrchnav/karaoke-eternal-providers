import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  executeRenames,
  RenameExecutionError,
  temporaryPathFor,
} from '../../src/curation/renameExecutor.js';
import type { RenameFileSystem, RenameOperation } from '../../src/curation/renameExecutor.js';

interface FakeCall {
  from: string;
  to: string;
}

/** In-memory filesystem that records calls and can fail on a given call number. */
class FakeFileSystem implements RenameFileSystem {
  readonly files = new Map<string, string>();
  readonly calls: FakeCall[] = [];
  failOnCall: number | null = null;
  attempts = 0;

  constructor(paths: Record<string, string>) {
    for (const [filePath, content] of Object.entries(paths)) this.files.set(filePath, content);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.attempts += 1;
    if (this.failOnCall === this.attempts) {
      throw new Error(`injected failure on call ${this.attempts}`);
    }
    const content = this.files.get(oldPath);
    if (content === undefined) throw new Error(`ENOENT: ${oldPath}`);
    if (this.files.has(newPath)) throw new Error(`EEXIST: ${newPath}`);
    this.files.set(newPath, content);
    this.files.delete(oldPath);
    this.calls.push({ from: oldPath, to: newPath });
  }
}

function operation(role: RenameOperation['role'], from: string, to: string, caseOnly = false): RenameOperation {
  return { role, fromAbs: from, toAbs: to, caseOnly };
}

test('direct rename performs sidecar first, then audio', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3' });
  const performed = await executeRenames(fs, [
    operation('sidecar', '/m/a.cdg', '/m/Artist - Song.cdg'),
    operation('audio', '/m/a.mp3', '/m/Artist - Song.mp3'),
  ]);

  assert.deepEqual(
    performed.map((step) => step.role),
    ['sidecar', 'audio'],
  );
  assert.equal(fs.files.get('/m/Artist - Song.cdg'), 'cdg');
  assert.equal(fs.files.get('/m/Artist - Song.mp3'), 'mp3');
});

test('a failed audio rename rolls the sidecar rename back', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3' });
  fs.failOnCall = 2;

  await assert.rejects(
    executeRenames(fs, [
      operation('sidecar', '/m/a.cdg', '/m/new.cdg'),
      operation('audio', '/m/a.mp3', '/m/new.mp3'),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof RenameExecutionError);
      assert.equal(error.failedRole, 'audio');
      return true;
    },
  );

  assert.equal(fs.files.get('/m/a.cdg'), 'cdg');
  assert.equal(fs.files.get('/m/a.mp3'), 'mp3');
  assert.equal(fs.files.has('/m/new.cdg'), false);
});

test('case-only renames go through temporary names', async () => {
  const fs = new FakeFileSystem({ '/m/artist - song.mp3': 'mp3' });
  const operations = [operation('single', '/m/artist - song.mp3', '/m/Artist - Song.mp3', true)];

  const performed = await executeRenames(fs, operations, () => '/m/.tmp-single.tracker-tmp');

  assert.equal(performed.length, 2);
  assert.deepEqual(
    performed.map((step) => step.toAbs),
    ['/m/.tmp-single.tracker-tmp', '/m/Artist - Song.mp3'],
  );
  assert.equal(fs.files.get('/m/Artist - Song.mp3'), 'mp3');
  assert.equal(fs.files.has('/m/artist - song.mp3'), false);
});

test('a failure in the second phase of a pair rollback restores both originals', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3' });
  // Calls: audio->tmp, sidecar->tmp, sidecar-tmp->target, audio-tmp->target.
  const order = [
    operation('audio', '/m/a.mp3', '/m/New.mp3', true),
    operation('sidecar', '/m/a.cdg', '/m/New.cdg', true),
  ];
  fs.failOnCall = 4;

  await assert.rejects(
    executeRenames(fs, order, (op) => `/m/.tmp-${op.role}`),
    (error: unknown) => error instanceof RenameExecutionError,
  );

  assert.equal(fs.files.get('/m/a.cdg'), 'cdg');
  assert.equal(fs.files.get('/m/a.mp3'), 'mp3');
});

test('no-op rename operations are skipped', async () => {
  const fs = new FakeFileSystem({ '/m/a.mp3': 'mp3' });
  const performed = await executeRenames(fs, [operation('single', '/m/a.mp3', '/m/a.mp3')]);

  assert.deepEqual(performed, []);
  assert.deepEqual(fs.calls, []);
});

test('temporaryPathFor stays in the target directory and avoids media extensions', () => {
  const target = path.join(path.sep, 'media', 'dir', 'Artist - Song.mp3');
  const temp = temporaryPathFor(target, 'audio');
  assert.equal(path.dirname(temp), path.dirname(target));
  assert.equal(path.basename(temp).startsWith('.tracker-tmp-'), true);
  assert.equal(temp.endsWith('.tracker-tmp'), true);
});
