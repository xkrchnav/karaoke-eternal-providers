import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Job-owned, no-replace publication of finished downloads into the media library.
 *
 * A finished file is first staged under a hidden, random `.part` name in the destination
 * directory (not a media extension, so neither Karaoke Eternal nor the media tracker treats it
 * as a song), fsynced and identified by device + inode. It is then published under the first free
 * candidate name with `link()`, which fails with `EEXIST` instead of replacing an existing entry.
 * Filesystems without hard links fall back to `lstat()` + `rename()`, serialized in this process.
 */

const STAGING_NAME_RE = /^\.karaoke-youtube-[0-9a-f-]{36}\.part$/;

/** Numbered collision names go up to ` (50)`, then a timestamped name is the last resort. */
const MAX_NUMBERED_CANDIDATE = 50;

/** `link()` errors that mean "this filesystem cannot hard-link", not "this publication failed". */
const LINK_UNSUPPORTED = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EMLINK',
  'EXDEV',
  'EISDIR',
  'EINVAL',
  'UNKNOWN',
]);

/** A finished download staged inside the destination directory, identified by device + inode. */
export interface StagedFile {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Test seams for filesystems that cannot hard-link or for staging across devices. */
export interface PublishOverrides {
  link?: (existingPath: string, newPath: string) => Promise<void>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
}

export type Placement = 'published' | 'taken';

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function isStagedIdentity(stats: { dev: bigint; ino: bigint }, staged: StagedFile): boolean {
  return stats.dev === staged.dev && stats.ino === staged.ino;
}

async function syncAndIdentify(file: string): Promise<StagedFile> {
  // O_NOFOLLOW does not exist on Windows; elsewhere it refuses a symlink planted under the name.
  const handle = await fs.open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    await handle.sync();
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) throw new Error(`Staged download is not a regular file: ${file}`);
    return { path: file, dev: stats.dev, ino: stats.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Moves a finished job file to a fresh hidden staging name inside `directory`, fsyncs it and
 * records its identity. Across devices it copies with `COPYFILE_EXCL`, which creates the staging
 * entry exclusively instead of writing through anything that already has that name.
 */
export async function stageFile(source: string, directory: string, overrides: PublishOverrides = {}): Promise<StagedFile> {
  const rename = overrides.rename ?? fs.rename;
  const stagingPath = path.join(path.resolve(directory), `.karaoke-youtube-${randomUUID()}.part`);

  try {
    await rename(source, stagingPath);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error;
    await fs.copyFile(source, stagingPath, constants.COPYFILE_EXCL);
    // The source is job scratch space; whoever owns that directory removes it anyway.
    await fs.unlink(source).catch(() => undefined);
  }

  try {
    return await syncAndIdentify(stagingPath);
  } catch (error) {
    await fs.unlink(stagingPath).catch(() => undefined);
    throw error;
  }
}

/** Removes the staging entry, but only while it still is the staged file. */
export async function discardStaged(staged: StagedFile): Promise<boolean> {
  try {
    const current = await fs.lstat(staged.path, { bigint: true });
    if (!isStagedIdentity(current, staged)) return false;
    await fs.unlink(staged.path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

let fallbackTail: Promise<unknown> = Promise.resolve();

/** Runs `task` after every earlier fallback placement in this process has settled. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = fallbackTail.then(task);
  fallbackTail = run.catch(() => undefined);
  return run;
}

/**
 * Without hard links there is no atomic "create this name unless it exists" for a finished
 * file, so the check and the rename run under a mutex: two jobs in this process can never
 * both see a name as free.
 */
function renameIfAbsent(
  staged: StagedFile,
  target: string,
  rename: (oldPath: string, newPath: string) => Promise<void>,
): Promise<Placement> {
  return serialized<Placement>(async () => {
    try {
      await fs.lstat(target);
      return 'taken';
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }

    const current = await fs.lstat(staged.path, { bigint: true });
    if (!isStagedIdentity(current, staged)) {
      throw new Error(`Staged download changed before publication: ${staged.path}`);
    }

    await rename(staged.path, target);
    return 'published';
  });
}

/**
 * Publishes `staged` as `target` without ever replacing an existing directory entry.
 * Returns `'taken'` when the name already exists (a file, directory or symlink, never followed).
 */
export async function placeStaged(
  staged: StagedFile,
  target: string,
  overrides: PublishOverrides = {},
): Promise<Placement> {
  const link = overrides.link ?? fs.link;

  try {
    await link(staged.path, target);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST') return 'taken';
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) throw error;
    return renameIfAbsent(staged, target, overrides.rename ?? fs.rename);
  }

  // The file is published; the staging name is now only a second link to it. A leftover is
  // harmless and removed by discardStaged() or cleanupStaleStaging(). (The new name is not
  // compared by inode: some network filesystems report a different inode number per link.)
  await discardStaged(staged).catch(() => false);
  return 'published';
}

function assertPlainFilename(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`Not a plain file name: ${JSON.stringify(name)}`);
  }
}

/**
 * Publishes `staged` under the first free name in `names` (plain file names inside `directory`)
 * and returns the absolute path it was published to.
 */
export async function publishFirstFree(
  staged: StagedFile,
  directory: string,
  names: readonly string[],
  overrides: PublishOverrides = {},
): Promise<string> {
  for (const name of names) assertPlainFilename(name);

  const root = path.resolve(directory);
  for (const name of names) {
    const target = path.join(root, name);
    if ((await placeStaged(staged, target, overrides)) === 'published') return target;
  }

  throw new Error(`No free file name for ${JSON.stringify(names[0] ?? '')} in ${root}`);
}

/** `Artist - Title.mp4`, `Artist - Title (2).mp4` … ` (50)`, then `Artist - Title (<ms>).mp4`. */
export function candidateFilenames(preferred: string): string[] {
  const extension = path.extname(preferred);
  const stem = preferred.slice(0, preferred.length - extension.length);

  const names = [preferred];
  for (let attempt = 2; attempt <= MAX_NUMBERED_CANDIDATE; attempt += 1) {
    names.push(`${stem} (${attempt})${extension}`);
  }
  names.push(`${stem} (${Date.now()})${extension}`);
  return names;
}

/**
 * Removes staging files left behind by a crash: only regular files or symlinks (never followed,
 * never recursed into) named exactly like a staging file and older than `maxAgeMs`.
 */
export async function cleanupStaleStaging(directory: string, maxAgeMs = 3_600_000): Promise<number> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 0;
    throw error;
  }

  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;

  for (const name of names) {
    if (!STAGING_NAME_RE.test(name)) continue;

    const full = path.join(directory, name);
    const stats = await fs.lstat(full).catch(() => null);
    if (stats === null || !(stats.isFile() || stats.isSymbolicLink())) continue;
    if (stats.mtimeMs >= cutoff) continue;

    try {
      await fs.unlink(full);
      removed += 1;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }

  return removed;
}
