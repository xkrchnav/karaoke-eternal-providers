import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  cleanupStaleStaging,
  discardStaged,
  placeStaged,
  stageFile,
  type PublishOverrides,
  type StagedFile,
} from '../src/publish.js';

const STAGING_NAME = /^\.karaoke-archive-[0-9a-f-]{36}\.part$/;

type MoveFn = (from: string, to: string) => Promise<void>;

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated failure`), { code });
}

/** A filesystem that cannot create hard links. */
const NO_HARD_LINKS: PublishOverrides = {
  link: async () => {
    throw errno('EPERM');
  },
};

const roots: string[] = [];

/** A scratch `work` directory (standing in for TMP_DIR) next to a `library` directory. */
async function makeDirs(): Promise<{ work: string; library: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-archive-publish-'));
  roots.push(root);

  const work = path.join(root, 'work');
  const library = path.join(root, 'library');
  await fs.mkdir(work);
  await fs.mkdir(library);
  return { work, library };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function stage(work: string, library: string, content: string): Promise<StagedFile> {
  const source = path.join(work, `${randomUUID()}.bin`);
  await fs.writeFile(source, content);
  return stageFile(source, library);
}

/** Puts a different file under `file`, the way another writer's rename would. */
async function replaceWithOtherFile(file: string, content: string): Promise<void> {
  const other = `${file}.other`;
  await fs.writeFile(other, content);
  await fs.rename(other, file);
}

describe('stageFile', () => {
  it('copies exclusively to a fresh hidden name when the rename crosses filesystems', async (t) => {
    const { work, library } = await makeDirs();
    const source = path.join(work, 'audio.mp3');
    await fs.writeFile(source, 'audio');
    const copyFile = t.mock.method(fs, 'copyFile');

    const staged = await stageFile(source, library, {
      rename: async () => {
        throw errno('EXDEV');
      },
    });

    // COPYFILE_EXCL: an entry planted under the staging name makes the copy fail instead of
    // receiving the bytes.
    assert.equal(copyFile.mock.callCount(), 1);
    assert.equal(copyFile.mock.calls[0]?.arguments[1], staged.path);
    assert.equal(copyFile.mock.calls[0]?.arguments[2], fs.constants.COPYFILE_EXCL);

    assert.equal(path.dirname(staged.path), library);
    assert.match(path.basename(staged.path), STAGING_NAME);
    assert.equal(await fs.readFile(staged.path, 'utf8'), 'audio');
    await assert.rejects(fs.access(source), { code: 'ENOENT' });
  });
});

describe('placeStaged', () => {
  it('falls back to a serialized no-replace rename when hard links are unsupported', async () => {
    const { work, library } = await makeDirs();
    const taken = path.join(library, 'Taken.cdg');
    await fs.writeFile(taken, 'theirs');

    const first = await stage(work, library, 'first');
    const second = await stage(work, library, 'second');

    assert.equal(await placeStaged(first, taken, NO_HARD_LINKS), null);
    assert.equal(await fs.readFile(taken, 'utf8'), 'theirs');

    // Two jobs claim one free name at the same time: exactly one wins and nothing is replaced.
    const target = path.join(library, 'Free.cdg');
    const [a, b] = await Promise.all([
      placeStaged(first, target, NO_HARD_LINKS),
      placeStaged(second, target, NO_HARD_LINKS),
    ]);
    assert.equal([a, b].filter((placement) => placement !== null).length, 1);

    const winner = a ?? b;
    const winnerStaged = a === null ? second : first;
    assert.equal(winner?.mode, 'rename');
    assert.equal(await fs.readFile(target, 'utf8'), a === null ? 'second' : 'first');

    // Undo moves the file back to its staging name, ready for the next candidate name.
    await winner?.undo();
    await assert.rejects(fs.access(target), { code: 'ENOENT' });
    assert.equal(await fs.readFile(winnerStaged.path, 'utf8'), a === null ? 'second' : 'first');
  });

  it('identifies a placement by the entry observed at the target', async () => {
    const copy: MoveFn = (from, to) => fs.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    const variants: PublishOverrides[] = [
      // A link that reports another inode than the staged file, as CIFS with `noserverino` does.
      { link: copy },
      // A rename that changes the reported identity, as FAT on Windows does.
      {
        ...NO_HARD_LINKS,
        rename: async (from, to) => {
          await copy(from, to);
          await fs.unlink(from);
        },
      },
    ];

    for (const overrides of variants) {
      const { work, library } = await makeDirs();
      const staged = await stage(work, library, 'ours');
      // Keeps the staged inode allocated, so a later copy can never be handed the same inode number.
      await fs.link(staged.path, path.join(work, 'keep-alive'));
      const first = path.join(library, 'First.cdg');

      const placement = await placeStaged(staged, first, overrides);
      assert.ok(placement !== null);
      assert.equal(await fs.readFile(first, 'utf8'), 'ours');

      await placement.undo();
      await assert.rejects(fs.access(first), { code: 'ENOENT' });

      // The staged file can still be placed under the next name and cleaned up afterwards.
      const second = await placeStaged(staged, path.join(library, 'Second.cdg'), overrides);
      assert.ok(second !== null);
      await second.finalize();
      await discardStaged(staged);
      assert.deepEqual(await fs.readdir(library), ['Second.cdg']);
    }
  });

  it('never moves, takes back or discards a name that now refers to another file', async () => {
    for (const overrides of [{}, NO_HARD_LINKS]) {
      const { work, library } = await makeDirs();
      const staged = await stage(work, library, 'ours');
      const target = path.join(library, 'Song.cdg');

      const placement = await placeStaged(staged, target, overrides);
      assert.ok(placement !== null);

      await replaceWithOtherFile(target, 'another writer');

      if (placement.mode === 'link') await placement.undo();
      else await assert.rejects(placement.undo(), /no longer refers to the placed file/);
      assert.equal(await fs.readFile(target, 'utf8'), 'another writer');
    }

    const { work, library } = await makeDirs();
    const staged = await stage(work, library, 'ours');
    await replaceWithOtherFile(staged.path, 'another writer');

    const target = path.join(library, 'Song.cdg');
    await assert.rejects(placeStaged(staged, target, NO_HARD_LINKS), /was moved or replaced/);
    await assert.rejects(fs.access(target), { code: 'ENOENT' });

    await discardStaged(staged);
    assert.equal(await fs.readFile(staged.path, 'utf8'), 'another writer');
  });
});

describe('cleanupStaleStaging', () => {
  it('removes only old files that match the exact staging pattern', async () => {
    const { work, library } = await makeDirs();
    const old = new Date(Date.now() - 2 * 3_600_000);

    const stale = `.karaoke-archive-${randomUUID()}.part`;
    const fresh = `.karaoke-archive-${randomUUID()}.part`;
    const staleDirectory = `.karaoke-archive-${randomUUID()}.part`;
    const lookalikes = [
      `.karaoke-archive-${randomUUID()}.part.mp3`,
      `karaoke-archive-${randomUUID()}.part`,
      `.karaoke-archive-${randomUUID().toUpperCase()}.part`,
      '.karaoke-archive-1234.part',
      'Artist - Title.mp3.part',
      'Artist - Title.cdg',
    ];

    for (const name of [stale, fresh, ...lookalikes]) await fs.writeFile(path.join(library, name), name);
    await fs.mkdir(path.join(library, staleDirectory));
    await fs.writeFile(path.join(library, staleDirectory, 'inside.cdg'), 'inside');
    for (const name of [stale, staleDirectory, ...lookalikes]) await fs.utimes(path.join(library, name), old, old);

    // A stale staging symlink is removed itself; its target is never followed.
    const victim = path.join(work, 'victim.cdg');
    await fs.writeFile(victim, 'victim');
    let expected = 1;
    try {
      const staleLink = path.join(library, `.karaoke-archive-${randomUUID()}.part`);
      await fs.symlink(victim, staleLink, 'file');
      await fs.lutimes(staleLink, old, old);
      expected += 1;
    } catch (error) {
      // Creating symlinks needs extra privileges on Windows.
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }

    assert.equal(await cleanupStaleStaging(library), expected);
    assert.deepEqual((await fs.readdir(library)).sort(), [fresh, staleDirectory, ...lookalikes].sort());
    assert.equal(await fs.readFile(path.join(library, staleDirectory, 'inside.cdg'), 'utf8'), 'inside');
    assert.equal(await fs.readFile(victim, 'utf8'), 'victim');
  });
});
