/**
 * Path and filename helpers shared by the scanner modules.
 *
 * Media paths are stored as POSIX relative paths (forward slashes, no leading
 * slash) because they are compared with Karaoke Eternal's `media.relPath`
 * values, which always use `/`. Absolute paths exist only for diagnostics and
 * for reading files, never as a persisted key.
 *
 * The extension helpers intentionally delegate to `normalize.ts#splitFilename`
 * so the scanner, the API and the provider lookup path all split filenames the
 * same way.
 */

import path from 'node:path';

import { splitFilename } from '../normalize.js';

/** Which configured extension list a file's extension belongs to. */
export type ExtensionKind = 'single' | 'paired-audio' | 'paired-sidecar' | 'unsupported';

/** The three extension lists that drive scanner classification. */
export interface ExtensionLists {
  /** Lowercase, leading dot, e.g. `['.mp4', '.mkv']`. */
  singleFileExts: readonly string[];
  /** Lowercase, leading dot, e.g. `['.mp3', '.ogg']`. */
  pairedAudioExts: readonly string[];
  /** Lowercase, leading dot, e.g. `['.cdg']`. */
  pairedSidecarExts: readonly string[];
}

/**
 * Converts native Windows separators to POSIX ones. On POSIX a backslash is a
 * legal filename character, so it is kept: rewriting it would make the stored
 * path name a different file than the one that was fingerprinted.
 */
export function toPosixPath(value: string, separator: string = path.sep): string {
  return separator === '\\' ? value.replace(/\\/g, '/') : value;
}

/**
 * Normalizes a relative path to POSIX form: forward slashes, no leading or
 * trailing slash, no `.` segments, no duplicated separators. `''` and `'.'`
 * both normalize to `''` (the media root itself).
 *
 * Throws for `..` segments and for absolute/escaping input: relative paths that
 * leave their root must never be silently rewritten.
 */
export function normalizeRelativePath(value: string): string {
  const segments = toPosixPath(value).split('/');
  const normalized: string[] = [];

  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new RangeError(`relative path must not contain "..": "${value}"`);
    }
    normalized.push(segment);
  }

  return normalized.join('/');
}

/**
 * Splits `filename` into its base name and lowercase extension (including the
 * leading dot). A name with no dot, or with only a leading dot (`.hidden`), has
 * no extension. Mirrors `normalize.ts#splitFilename`.
 */
export function splitFileExtension(filename: string): { baseName: string; extension: string } {
  const { baseName, extension } = splitFilename(filename);
  return { baseName, extension: extension.toLowerCase() };
}

/** Lowercase extension including the leading dot, or `''` when there is none. */
export function getFileExtension(filename: string): string {
  return splitFileExtension(filename).extension;
}

/** Filename without its extension (Karaoke Eternal's `path.parse(file).name`). */
export function getBaseName(filename: string): string {
  return splitFileExtension(filename).baseName;
}

function listIncludes(list: readonly string[], extension: string): boolean {
  return list.some((entry) => entry.toLowerCase() === extension);
}

function normalizeExtension(extension: string): string {
  return extension.toLowerCase();
}

/**
 * Classifies an extension against the configured lists. An extension configured
 * in more than one list is resolved in the order single, paired-audio,
 * paired-sidecar (the configuration loader rejects overlaps, so this only
 * matters for hand-built configs).
 */
export function classifyExtension(extension: string, config: ExtensionLists): ExtensionKind {
  const normalized = normalizeExtension(extension);
  if (normalized === '') return 'unsupported';

  if (listIncludes(config.singleFileExts, normalized)) return 'single';
  if (listIncludes(config.pairedAudioExts, normalized)) return 'paired-audio';
  if (listIncludes(config.pairedSidecarExts, normalized)) return 'paired-sidecar';
  return 'unsupported';
}

/** True when the scanner should process files with this extension. */
export function isSupportedExtension(extension: string, config: ExtensionLists): boolean {
  return classifyExtension(extension, config) !== 'unsupported';
}

/** True when `extension` is in `singleFileExts`. */
export function isSingleFileExtension(extension: string, config: ExtensionLists): boolean {
  return listIncludes(config.singleFileExts, normalizeExtension(extension));
}

/** True when `extension` is in `pairedAudioExts`. */
export function isPairedAudioExtension(extension: string, config: ExtensionLists): boolean {
  return listIncludes(config.pairedAudioExts, normalizeExtension(extension));
}

/** True when `extension` is in `pairedSidecarExts`. */
export function isPairedSidecarExtension(extension: string, config: ExtensionLists): boolean {
  return listIncludes(config.pairedSidecarExts, normalizeExtension(extension));
}

/** Directory part of a relative POSIX path; `''` for files in the media root. */
export function relativeDirName(relPath: string): string {
  const normalized = normalizeRelativePath(relPath);
  const slash = normalized.lastIndexOf('/');
  return slash === -1 ? '' : normalized.substring(0, slash);
}

/** Basename part of a relative POSIX path. */
export function baseNameOfRelativePath(relPath: string): string {
  const normalized = normalizeRelativePath(relPath);
  const slash = normalized.lastIndexOf('/');
  return slash === -1 ? normalized : normalized.substring(slash + 1);
}

/** Joins a relative directory and a filename into a POSIX relative path. */
export function joinRelativePath(dirRelPath: string, filename: string): string {
  const dir = normalizeRelativePath(dirRelPath);
  return dir === '' ? filename : `${dir}/${filename}`;
}

/**
 * Whether `absPath` resolves inside `root` (case-insensitively on Windows).
 * The root itself counts as inside; use `relativePathFromAbsolute` when a real
 * file path is required.
 */
export function isPathInsideRoot(root: string, absPath: string): boolean {
  const rootAbs = path.resolve(root);
  const targetAbs = path.resolve(absPath);
  const relative = path.relative(rootAbs, targetAbs);

  if (relative === '') return true;
  if (relative === '..') return false;
  if (relative.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(relative);
}

/**
 * Converts an absolute path inside `mediaRoot` to the normalized POSIX relative
 * path that Karaoke Eternal stores. Throws when the path is the root itself or
 * resolves outside the root, so a scanner bug can never emit an escaping path.
 */
export function relativePathFromAbsolute(mediaRoot: string, absPath: string): string {
  const rootAbs = path.resolve(mediaRoot);
  const targetAbs = path.resolve(absPath);
  const relative = path.relative(rootAbs, targetAbs);

  if (relative === '') {
    throw new RangeError(`path is the media root itself, expected a file inside it: "${targetAbs}"`);
  }
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new RangeError(`path is outside the media root "${rootAbs}": "${targetAbs}"`);
  }

  return normalizeRelativePath(toPosixPath(relative));
}

/**
 * Resolves a normalized relative path against `mediaRoot`. Throws when the
 * relative path is empty or escapes the root.
 */
export function absolutePathFromRelative(mediaRoot: string, relPath: string): string {
  const rootAbs = path.resolve(mediaRoot);
  const normalized = normalizeRelativePath(relPath);

  if (normalized === '') {
    throw new RangeError('expected a path relative to the media root, got the root itself');
  }

  const absolute = path.resolve(rootAbs, normalized);
  if (!isPathInsideRoot(rootAbs, absolute)) {
    throw new RangeError(`relative path escapes the media root "${rootAbs}": "${relPath}"`);
  }

  return absolute;
}

/**
 * Locale-independent case-insensitive comparison (lowercased UTF-16 code unit
 * order, so the result does not depend on the OS locale). Returns `0` for names
 * that are equal ignoring case; use `compareDeterministic` where a total order
 * is needed for sorting.
 */
export function compareIgnoreCase(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();

  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Total, locale-independent ordering for deterministic output: case-insensitive
 * first, then exact-string comparison as a tie-break. `Array#sort` is stable, so
 * plain `compareIgnoreCase` would also be deterministic for a fixed input, but
 * the walk order and readdir order are not guaranteed across platforms — the
 * tie-break makes case-only differences order the same everywhere.
 */
export function compareDeterministic(a: string, b: string): number {
  const byCase = compareIgnoreCase(a, b);
  if (byCase !== 0) return byCase;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Case-insensitive equality for filenames/base names. The tracker must not
 * assume a case-sensitive filesystem (Section "Path handling" of the brief).
 */
export function equalsIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
