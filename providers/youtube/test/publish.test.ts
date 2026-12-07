import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { locateJobOutput } from '../src/downloader.js';
import {
  candidateFilenames,
  cleanupStaleStaging,
  discardStaged,
  publishFirstFree,
  stageFile,
  type PublishOverrides,
  type StagedFile,
} from '../src/publish.js';

const PREFERRED = 'Artist - Title.mp4';
const STAGING_RE = /^\.karaoke-youtube-[0-9a-f-]{36}\.part$/;

function errno(code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`${code}: injected by the test`);
  error.code = code;
  return error;
}

/** A filesystem that cannot create hard links (FAT, some network mounts). */
const NO_HARD_LINKS: PublishOverrides = {
  link: async () => {
    throw errno('EPERM');
  },
};

/** A library directory and a job scratch directory, removed after the test. */
async function workspace(t: TestContext): Promise<{ library: string; job: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ke-provider-publish-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  const library = path.join(base, 'library');
  const job = path.join(base, 'job');
  await fs.mkdir(library);
  await fs.mkdir(job);
  return { library, job };
}

/** Writes `content` as a finished job file and stages it in the library. */
async function stage(library: string, job: string, content: string): Promise<StagedFile> {
  const source = path.join(job, `${randomUUID()}.mp4`);
  await fs.writeFile(source, content);
  return stageFile(source, library);
}

async function trySymlink(t: TestContext, target: string, linkPath: string): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('creating symlinks needs extra privileges on Windows');
    return false;
  }
}

describe('publication into the library', () => {
  it('publishes under a free name and removes the staging file', async (t) => {
    const { library, job } = await workspace(t);
    const source = path.join(job, 'dQw4w9WgXcQ.mp4');
    await fs.writeFile(source, 'first video');

    const staged = await stageFile(source, library);
    assert.match(path.basename(staged.path), STAGING_RE);
    assert.equal(path.dirname(staged.path), library);

    const published = await publishFirstFree(staged, library, candidateFilenames(PREFERRED));

    assert.equal(published, path.join(library, PREFERRED));
    assert.equal(await fs.readFile(published, 'utf8'), 'first video');
    assert.deepEqual(await fs.readdir(library), [PREFERRED]);
    await assert.rejects(fs.access(source), { code: 'ENOENT' });
  });

  it('leaves an occupied name untouched and publishes as " (2)"', async (t) => {
    const { library, job } = await workspace(t);
    const occupied = path.join(library, PREFERRED);
    const original = Buffer.from('existing library song');
    await fs.writeFile(occupied, original);

    const published = await publishFirstFree(await stage(library, job, 'new video'), library, candidateFilenames(PREFERRED));

    assert.equal(published, path.join(library, 'Artist - Title (2).mp4'));
    assert.deepEqual(await fs.readFile(occupied), original);
    assert.equal(await fs.readFile(published, 'utf8'), 'new video');
  });

  it('gives concurrent jobs with the same preferred name distinct files', async (t) => {
    const { library, job } = await workspace(t);
    const contents = ['video A', 'video B', 'video C'];
    const staged = await Promise.all(contents.map((content) => stage(library, job, content)));

    const published = await Promise.all(
      staged.map((file) => publishFirstFree(file, library, candidateFilenames(PREFERRED))),
    );

    assert.deepEqual(
      published.map((file) => path.basename(file)).sort(),
      [PREFERRED, 'Artist - Title (2).mp4', 'Artist - Title (3).mp4'].sort(),
    );
    for (const [index, file] of published.entries()) {
      assert.equal(await fs.readFile(file, 'utf8'), contents[index]);
    }
    assert.equal((await fs.readdir(library)).length, contents.length, 'no staging files are left behind');
  });

  it('never replaces a name when hard links are unsupported, even for concurrent jobs', async (t) => {
    const { library, job } = await workspace(t);
    const occupied = path.join(library, PREFERRED);
    await fs.writeFile(occupied, 'existing library song');

    const contents = ['video A', 'video B'];
    const staged = await Promise.all(contents.map((content) => stage(library, job, content)));
    const published = await Promise.all(
      staged.map((file) => publishFirstFree(file, library, candidateFilenames(PREFERRED), NO_HARD_LINKS)),
    );

    assert.equal(await fs.readFile(occupied, 'utf8'), 'existing library song');
    assert.deepEqual(
      published.map((file) => path.basename(file)).sort(),
      ['Artist - Title (2).mp4', 'Artist - Title (3).mp4'],
    );
    for (const [index, file] of published.entries()) {
      assert.equal(await fs.readFile(file, 'utf8'), contents[index]);
    }
    assert.equal((await fs.readdir(library)).length, 3, 'no staging files are left behind');
  });

  it('stages across filesystems with an exclusive copy', async (t) => {
    const { library, job } = await workspace(t);
    const source = path.join(job, 'dQw4w9WgXcQ.mp4');
    await fs.writeFile(source, 'copied video');

    let renames = 0;
    const staged = await stageFile(source, library, {
      rename: async () => {
        renames += 1;
        throw errno('EXDEV');
      },
    });

    assert.equal(renames, 1);
    assert.match(path.basename(staged.path), STAGING_RE);
    assert.equal(await fs.readFile(staged.path, 'utf8'), 'copied video');
    await assert.rejects(fs.access(source), { code: 'ENOENT' });

    const published = await publishFirstFree(staged, library, candidateFilenames(PREFERRED));
    assert.equal(await fs.readFile(published, 'utf8'), 'copied video');
    assert.deepEqual(await fs.readdir(library), [PREFERRED]);
  });

  it('neither follows nor replaces a symlink planted at the preferred name', async (t) => {
    const { library, job } = await workspace(t);
    const outside = path.join(path.dirname(library), 'outside.mp4');
    const planted = path.join(library, PREFERRED);
    if (!(await trySymlink(t, outside, planted))) return;

    for (const overrides of [{}, NO_HARD_LINKS]) {
      const staged = await stage(library, job, 'new video');
      const published = await publishFirstFree(staged, library, candidateFilenames(PREFERRED), overrides);

      assert.notEqual(published, planted);
      assert.equal(await fs.readFile(published, 'utf8'), 'new video');
      assert.equal((await fs.lstat(planted)).isSymbolicLink(), true);
      assert.equal(await fs.readlink(planted), outside);
      await assert.rejects(fs.access(outside), { code: 'ENOENT' });
    }
  });

  it('fails without touching the library when no candidate is usable', async (t) => {
    const { library, job } = await workspace(t);
    await fs.writeFile(path.join(library, PREFERRED), 'existing library song');
    const staged = await stage(library, job, 'new video');

    for (const name of ['', '.', '..', '../escape.mp4', 'nested/x.mp4', 'nested\\x.mp4']) {
      await assert.rejects(publishFirstFree(staged, library, [name]), /Not a plain file name/, name);
    }
    await assert.rejects(publishFirstFree(staged, library, [PREFERRED]), /No free file name/);

    assert.equal(await fs.readFile(path.join(library, PREFERRED), 'utf8'), 'existing library song');
    assert.deepEqual((await fs.readdir(library)).sort(), [path.basename(staged.path), PREFERRED].sort());
  });

  it('discards a staging file only while it is still the staged file', async (t) => {
    const { library, job } = await workspace(t);

    const replaced = await stage(library, job, 'staged video');
    // Keep the staged inode alive so the newcomer cannot reuse its number.
    await fs.rename(replaced.path, path.join(library, 'kept.part'));
    await fs.writeFile(replaced.path, 'someone else');
    assert.equal(await discardStaged(replaced), false);
    assert.equal(await fs.readFile(replaced.path, 'utf8'), 'someone else');

    const own = await stage(library, job, 'staged video');
    assert.equal(await discardStaged(own), true);
    await assert.rejects(fs.access(own.path), { code: 'ENOENT' });
  });

  it('names collisions " (2)" to " (50)", then falls back to a timestamp', () => {
    const names = candidateFilenames(PREFERRED);
    assert.equal(names.length, 51);
    assert.equal(names[0], PREFERRED);
    assert.equal(names[1], 'Artist - Title (2).mp4');
    assert.equal(names[49], 'Artist - Title (50).mp4');
    assert.match(names[50] ?? '', /^Artist - Title \(\d{13,}\)\.mp4$/);
  });
});

describe('locateJobOutput', () => {
  async function outputDirectory(job: string): Promise<string> {
    const outputDir = path.join(job, 'out');
    await fs.mkdir(outputDir);
    return outputDir;
  }

  it('uses the printed path when it is a regular file inside the job output directory', async (t) => {
    const { job } = await workspace(t);
    const outputDir = await outputDirectory(job);
    const printed = path.join(outputDir, 'dQw4w9WgXcQ.mp4');
    await fs.writeFile(printed, 'job output');

    const stdout = `@@PROGRESS@@downloaded=1\ttotal=1\n[Merger] Merging formats\n${printed}\n`;
    assert.equal(await locateJobOutput(stdout, outputDir), await fs.realpath(printed));
  });

  it('ignores a printed path outside the job output directory', async (t) => {
    const { library, job } = await workspace(t);
    const outputDir = await outputDirectory(job);

    const victim = path.join(library, 'Victim - Song.mp4');
    await fs.writeFile(victim, 'library song');
    // Newer than the job's own file: a "newest media file anywhere" fallback would pick it.
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(victim, future, future);

    const escaping = path.join(outputDir, '..', '..', 'library', 'Victim - Song.mp4');
    assert.equal(await locateJobOutput(`${victim}\n`, outputDir), null);
    assert.equal(await locateJobOutput(`${escaping}\n`, outputDir), null);

    const produced = path.join(outputDir, 'dQw4w9WgXcQ.webm');
    await fs.writeFile(produced, 'job output');
    assert.equal(await locateJobOutput(`${victim}\n`, outputDir), await fs.realpath(produced));
  });

  it('ignores a printed symlink, even one inside the job output directory', async (t) => {
    const { library, job } = await workspace(t);
    const outputDir = await outputDirectory(job);
    const victim = path.join(library, 'Victim - Song.mp4');
    await fs.writeFile(victim, 'library song');

    const printed = path.join(outputDir, 'dQw4w9WgXcQ.mp4');
    if (!(await trySymlink(t, victim, printed))) return;

    assert.equal(await locateJobOutput(`${printed}\n`, outputDir), null);
  });
});

describe('cleanupStaleStaging', () => {
  it('removes only old files named exactly like a staging file', async (t) => {
    const { library } = await workspace(t);
    const old = new Date(Date.now() - 2 * 3_600_000);

    const stale = `.karaoke-youtube-${randomUUID()}.part`;
    const fresh = `.karaoke-youtube-${randomUUID()}.part`;
    const lookalikes = [
      `karaoke-youtube-${randomUUID()}.part`,
      `.karaoke-youtube-${randomUUID()}.part.mp4`,
      `.karaoke-youtube-${randomUUID()}.partial`,
      '.karaoke-youtube-not-a-uuid.part',
      PREFERRED,
    ];

    for (const name of [stale, fresh, ...lookalikes]) await fs.writeFile(path.join(library, name), name);
    for (const name of [stale, ...lookalikes]) await fs.utimes(path.join(library, name), old, old);

    const staleDirectory = `.karaoke-youtube-${randomUUID()}.part`;
    await fs.mkdir(path.join(library, staleDirectory));
    await fs.writeFile(path.join(library, staleDirectory, 'nested.mp4'), 'nested');
    await fs.utimes(path.join(library, staleDirectory), old, old);

    assert.equal(await cleanupStaleStaging(library), 1);
    assert.deepEqual((await fs.readdir(library)).sort(), [fresh, staleDirectory, ...lookalikes].sort());
    assert.equal(await fs.readFile(path.join(library, staleDirectory, 'nested.mp4'), 'utf8'), 'nested');
  });
});
