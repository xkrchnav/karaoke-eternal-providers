import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  executeRenames,
  RenameExecutionError,
  RenameTargetExistsError,
  rollbackRenames,
  temporaryPathFor,
} from '../../src/curation/renameExecutor.js';
import type { RenameFileSystem, RenameOperation, RenameStats } from '../../src/curation/renameExecutor.js';

type Operation = 'link' | 'rename' | 'unlink';

function fsError(code: string, filePath: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${filePath}`), { code });
}

/**
 * In-memory, case-sensitive filesystem with POSIX semantics: `rename` silently
 * replaces an existing target, `link` refuses one with EEXIST. Entries point at
 * inodes so identities survive renames and hard links like on a real disk.
 */
class FakeFileSystem implements RenameFileSystem {
  readonly entries = new Map<string, number>();
  readonly inodes = new Map<number, string>();
  linkSupported = true;
  /** Like CIFS with `noserverino`: every name reports its own inode number. */
  perNameInodes = false;
  failOn: { operation: Operation; call: number } | null = null;
  #nextInode = 1;
  readonly #calls: Record<Operation, number> = { link: 0, rename: 0, unlink: 0 };

  constructor(paths: Record<string, string>) {
    for (const [filePath, content] of Object.entries(paths)) this.write(filePath, content);
  }

  write(filePath: string, content: string): void {
    const inode = this.#nextInode;
    this.#nextInode += 1;
    this.inodes.set(inode, content);
    this.entries.set(filePath, inode);
  }

  content(filePath: string): string | undefined {
    const inode = this.entries.get(filePath);
    return inode === undefined ? undefined : this.inodes.get(inode);
  }

  #count(operation: Operation): void {
    this.#calls[operation] += 1;
    if (this.failOn?.operation === operation && this.failOn.call === this.#calls[operation]) {
      throw fsError('EIO', `injected ${operation} failure`);
    }
  }

  #inode(filePath: string): number {
    const inode = this.entries.get(filePath);
    if (inode === undefined) throw fsError('ENOENT', filePath);
    return inode;
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    if (!this.linkSupported) throw fsError('EPERM', newPath);
    this.#count('link');
    const inode = this.#inode(existingPath);
    if (this.entries.has(newPath)) throw fsError('EEXIST', newPath);
    this.entries.set(newPath, inode);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.#count('rename');
    const inode = this.#inode(oldPath);
    this.entries.delete(oldPath);
    this.entries.set(newPath, inode);
  }

  async unlink(filePath: string): Promise<void> {
    this.#count('unlink');
    this.#inode(filePath);
    this.entries.delete(filePath);
  }

  async lstat(filePath: string): Promise<RenameStats> {
    const inode = this.#inode(filePath);
    const content = this.inodes.get(inode) ?? '';
    const reported = this.perNameInodes ? BigInt(inode) * 1_000_003n + BigInt(filePath.length) : BigInt(inode);
    return {
      dev: 1n,
      ino: reported,
      size: BigInt(content.length),
      isFile: () => true,
      isSymbolicLink: () => false,
    };
  }
}

function operation(role: RenameOperation['role'], from: string, to: string, caseOnly = false): RenameOperation {
  return { role, fromAbs: from, toAbs: to, caseOnly };
}

function isTargetExists(error: unknown): boolean {
  assert.ok(error instanceof RenameExecutionError);
  assert.ok(error.cause instanceof RenameTargetExistsError);
  return true;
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
  assert.equal(fs.content('/m/Artist - Song.cdg'), 'cdg');
  assert.equal(fs.content('/m/Artist - Song.mp3'), 'mp3');
  assert.equal(fs.entries.has('/m/a.cdg'), false);
  assert.equal(fs.entries.has('/m/a.mp3'), false);
});

test('a failed audio rename rolls the sidecar rename back', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3' });
  fs.failOn = { operation: 'link', call: 2 };

  await assert.rejects(
    executeRenames(fs, [
      operation('sidecar', '/m/a.cdg', '/m/new.cdg'),
      operation('audio', '/m/a.mp3', '/m/new.mp3'),
    ]),
    (error: unknown) => {
      assert.ok(error instanceof RenameExecutionError);
      assert.equal(error.failedRole, 'audio');
      assert.deepEqual(error.rollbackErrors, []);
      return true;
    },
  );

  assert.equal(fs.content('/m/a.cdg'), 'cdg');
  assert.equal(fs.content('/m/a.mp3'), 'mp3');
  assert.equal(fs.entries.has('/m/new.cdg'), false);
});

test('an occupied target is never replaced', async () => {
  const fs = new FakeFileSystem({ '/m/a.mp3': 'mine', '/m/Artist - Song.mp3': 'someone else' });

  await assert.rejects(executeRenames(fs, [operation('single', '/m/a.mp3', '/m/Artist - Song.mp3')]), isTargetExists);

  assert.equal(fs.content('/m/a.mp3'), 'mine');
  assert.equal(fs.content('/m/Artist - Song.mp3'), 'someone else');
});

test('without hard links an occupied target is still never replaced', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3', '/m/new.mp3': 'someone else' });
  fs.linkSupported = false;

  await assert.rejects(
    executeRenames(fs, [operation('sidecar', '/m/a.cdg', '/m/new.cdg'), operation('audio', '/m/a.mp3', '/m/new.mp3')]),
    isTargetExists,
  );

  assert.equal(fs.content('/m/a.cdg'), 'cdg');
  assert.equal(fs.content('/m/a.mp3'), 'mp3');
  assert.equal(fs.content('/m/new.mp3'), 'someone else');
  assert.equal(fs.entries.has('/m/new.cdg'), false);
});

test('without hard links a free target is renamed normally', async () => {
  const fs = new FakeFileSystem({ '/m/a.mp3': 'mp3' });
  fs.linkSupported = false;

  await executeRenames(fs, [operation('single', '/m/a.mp3', '/m/Artist - Song.mp3')]);

  assert.equal(fs.content('/m/Artist - Song.mp3'), 'mp3');
  assert.equal(fs.entries.has('/m/a.mp3'), false);
});

test('a source replaced since verification is not moved', async () => {
  const fs = new FakeFileSystem({ '/m/a.mp3': 'scanned' });
  const scanned = await fs.lstat('/m/a.mp3');
  fs.write('/m/a.mp3', 'swapped in later');

  await assert.rejects(
    executeRenames(fs, [
      { ...operation('single', '/m/a.mp3', '/m/Artist - Song.mp3'), expected: { dev: scanned.dev, ino: scanned.ino } },
    ]),
    (error: unknown) => error instanceof RenameExecutionError && /replaced on disk/.test(error.message),
  );

  assert.equal(fs.content('/m/a.mp3'), 'swapped in later');
  assert.equal(fs.entries.has('/m/Artist - Song.mp3'), false);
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
  assert.equal(fs.content('/m/Artist - Song.mp3'), 'mp3');
  assert.equal(fs.entries.has('/m/artist - song.mp3'), false);
});

test('a case-only rename never replaces a distinct file that uses the final name', async () => {
  // Case-sensitive filesystem: both spellings are different files.
  const fs = new FakeFileSystem({ '/m/artist - song.mp3': 'tracked', '/m/Artist - Song.mp3': 'not tracked yet' });

  await assert.rejects(
    executeRenames(fs, [operation('single', '/m/artist - song.mp3', '/m/Artist - Song.mp3', true)], () => '/m/.tmp'),
    isTargetExists,
  );

  assert.equal(fs.content('/m/artist - song.mp3'), 'tracked');
  assert.equal(fs.content('/m/Artist - Song.mp3'), 'not tracked yet');
  assert.equal(fs.entries.has('/m/.tmp'), false);
});

test('a failure in the second phase of a pair rollback restores both originals', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3' });
  // Links: audio->tmp, sidecar->tmp, sidecar-tmp->target, audio-tmp->target.
  const order = [
    operation('audio', '/m/a.mp3', '/m/New.mp3', true),
    operation('sidecar', '/m/a.cdg', '/m/New.cdg', true),
  ];
  fs.failOn = { operation: 'link', call: 4 };

  await assert.rejects(
    executeRenames(fs, order, (op) => `/m/.tmp-${op.role}`),
    (error: unknown) => error instanceof RenameExecutionError,
  );

  assert.equal(fs.content('/m/a.cdg'), 'cdg');
  assert.equal(fs.content('/m/a.mp3'), 'mp3');
  assert.equal(fs.entries.has('/m/New.cdg'), false);
});

test('rollback leaves a replaced file and a reused old name alone', async () => {
  const fs = new FakeFileSystem({ '/m/a.cdg': 'cdg', '/m/a.mp3': 'mp3' });
  const performed = await executeRenames(fs, [
    operation('sidecar', '/m/a.cdg', '/m/new.cdg'),
    operation('audio', '/m/a.mp3', '/m/new.mp3'),
  ]);

  // Someone else now owns both the old sidecar name and the new audio name.
  fs.write('/m/a.cdg', 'other sidecar');
  fs.write('/m/new.mp3', 'other audio');

  const errors = await rollbackRenames(fs, performed);

  assert.equal(errors.length, 2);
  assert.equal(fs.content('/m/a.cdg'), 'other sidecar');
  assert.equal(fs.content('/m/new.cdg'), 'cdg');
  assert.equal(fs.content('/m/new.mp3'), 'other audio');
  assert.equal(fs.entries.has('/m/a.mp3'), false);
});

test('a filesystem that numbers every link separately still renames and rolls back', async () => {
  const fs = new FakeFileSystem({ '/m/artist - song.cdg': 'cdg', '/m/artist - song.mp3': 'mp3' });
  fs.perNameInodes = true;

  const performed = await executeRenames(
    fs,
    [
      operation('sidecar', '/m/artist - song.cdg', '/m/Artist - Song.cdg', true),
      operation('audio', '/m/artist - song.mp3', '/m/Artist - Song.mp3', true),
    ],
    (op) => `/m/.tmp-${op.role}`,
  );
  assert.equal(fs.content('/m/Artist - Song.cdg'), 'cdg');
  assert.equal(fs.content('/m/Artist - Song.mp3'), 'mp3');

  assert.deepEqual(await rollbackRenames(fs, performed), []);
  assert.equal(fs.content('/m/artist - song.cdg'), 'cdg');
  assert.equal(fs.content('/m/artist - song.mp3'), 'mp3');
});

test('no-op rename operations are skipped', async () => {
  const fs = new FakeFileSystem({ '/m/a.mp3': 'mp3' });
  const performed = await executeRenames(fs, [operation('single', '/m/a.mp3', '/m/a.mp3')]);

  assert.deepEqual(performed, []);
  assert.equal(fs.content('/m/a.mp3'), 'mp3');
});

test('temporaryPathFor stays in the target directory and avoids media extensions', () => {
  const target = path.join(path.sep, 'media', 'dir', 'Artist - Song.mp3');
  const temp = temporaryPathFor(target, 'audio');
  assert.equal(path.dirname(temp), path.dirname(target));
  assert.equal(path.basename(temp).startsWith('.tracker-tmp-'), true);
  assert.equal(temp.endsWith('.tracker-tmp'), true);
});
