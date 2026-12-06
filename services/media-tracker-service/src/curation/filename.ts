/**
 * Curated filename construction.
 *
 * The only filename the tracker ever writes is:
 *
 *     {approved artist} - {approved title}.{original extension}
 *
 * Both files of an `.mp3` + `.cdg` pair get the same base name with their own
 * extension; Karaoke Eternal will not pair them otherwise. Files stay in the
 * directory they are already in (the tracker never moves a song between
 * folders), so a curated name cannot collide with another library folder.
 *
 * Sanitization rules:
 * - characters from `FILENAME_FORBIDDEN_CHARS` (default `/\:*?"<>|`) become spaces,
 * - control characters become spaces,
 * - repeated whitespace and repeated ` - ` separators are collapsed,
 * - leading/trailing spaces and dots are removed (Windows refuses them),
 * - diacritics and other Unicode letters are preserved,
 * - the result is capped at `FILENAME_MAX_LENGTH` UTF-8 bytes (filesystems limit
 *   a filename component to 255 bytes; 180 leaves room for the extension),
 * - an empty result is rejected instead of writing a nameless file.
 */

import type { FileRole, TrackedUnitRecord } from '../types.js';
import { joinRelativePath, relativeDirName } from '../scanner/pathUtils.js';

export interface FilenameConfig {
  /** Characters replaced by a space. */
  forbiddenChars: string;
  /** Maximum UTF-8 byte length of the `{artist} - {title}` base name. */
  maxLength: number;
}

/** A filename the service cannot build. The message is safe to show to an admin. */
export class FilenameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilenameError';
  }
}

/** One file of a curated unit, with the path it should move to. */
export interface CuratedFileTarget {
  role: FileRole;
  oldRelPath: string;
  newRelPath: string;
  oldFilename: string;
  newFilename: string;
  extension: string;
  /** True when only the case of the filename changes (needs a temporary name on case-insensitive filesystems). */
  caseOnly: boolean;
}

/** The complete set of renames for one unit. */
export interface CuratedRenamePlan {
  baseName: string;
  artist: string;
  title: string;
  files: CuratedFileTarget[];
}

/** True when the string contains no characters at all after sanitization. */
function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** Extension of a filename including the dot, preserving the original case. */
function fileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot <= 0 ? '' : filename.substring(dot);
}

/** Removes leading/trailing spaces and dots; Windows/macOS refuse both as edge characters. */
function trimEdgeWhitespaceAndDots(value: string): string {
  return value.replace(/^[\s.]+/u, '').replace(/[\s.]+$/u, '');
}

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;

  let result = '';
  let used = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > maxBytes) break;
    result += character;
    used += size;
  }
  return result;
}

/**
 * Sanitizes one side (artist or title) of a curated filename.
 *
 * Throws `FilenameError` when nothing usable is left: approving such a value
 * would rename the file to `" - .mp3"` or similar.
 */
export function sanitizeFilenamePart(value: string, config: FilenameConfig): string {
  if (typeof value !== 'string') throw new FilenameError('Artist and title must be text');

  const forbidden = new Set([...config.forbiddenChars]);
  let cleaned = '';

  for (const character of value.normalize('NFC')) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || forbidden.has(character)) {
      cleaned += ' ';
    } else {
      cleaned += character;
    }
  }

  cleaned = cleaned.replace(/\s+/gu, ' ').trim();
  cleaned = trimEdgeWhitespaceAndDots(cleaned);

  if (isBlank(cleaned)) {
    throw new FilenameError('Artist and title must contain at least one usable character');
  }
  return cleaned;
}

/**
 * Builds the final `{artist} - {title}` base name (no extension).
 *
 * The two parts are sanitized independently so a forbidden character in one part
 * cannot eat the separator. The joined result is then whitespace-collapsed,
 * capped and re-trimmed.
 */
export function buildCuratedBaseName(artist: string, title: string, config: FilenameConfig): string {
  const cleanArtist = sanitizeFilenamePart(artist, config);
  const cleanTitle = sanitizeFilenamePart(title, config);

  let base = `${cleanArtist} - ${cleanTitle}`
    .replace(/\s+/gu, ' ')
    .replace(/(?:\s*-\s*){2,}/gu, ' - ')
    .trim();

  base = trimEdgeWhitespaceAndDots(base);
  base = truncateUtf8(base, config.maxLength);
  base = trimEdgeWhitespaceAndDots(base);

  if (isBlank(base)) {
    throw new FilenameError('The curated filename is empty after sanitization');
  }
  if (base === '.' || base === '..') {
    throw new FilenameError('The curated filename is not a valid file name');
  }
  return base;
}

/**
 * Plans the renames for one unit.
 *
 * - single: `old.ext` -> `{artist} - {title}.ext`
 * - pair: both files get the same base name and keep their own extension.
 *
 * The plan is pure (no filesystem access); `renameExecutor` performs it and the
 * curation service verifies collisions and on-disk state first.
 */
export function planCuratedRenames(
  unit: TrackedUnitRecord,
  artist: string,
  title: string,
  config: FilenameConfig,
): CuratedRenamePlan {
  const baseName = buildCuratedBaseName(artist, title, config);

  const inputs: Array<{ role: FileRole; relPath: string }> = [
    { role: unit.mediaKind === 'pair' ? 'audio' : 'single', relPath: unit.currentRelPath },
  ];
  if (unit.mediaKind === 'pair' && unit.currentSidecarRelPath !== null) {
    inputs.push({ role: 'sidecar', relPath: unit.currentSidecarRelPath });
  }

  const files: CuratedFileTarget[] = [];
  for (const input of inputs) {
    const oldFilename = input.relPath.substring(input.relPath.lastIndexOf('/') + 1);
    const extension = fileExtension(oldFilename);

    const newFilename = `${baseName}${extension}`;
    const dir = relativeDirName(input.relPath);
    const newRelPath = joinRelativePath(dir, newFilename);

    files.push({
      role: input.role,
      oldRelPath: input.relPath,
      newRelPath,
      oldFilename,
      newFilename,
      extension,
      caseOnly:
        newFilename !== oldFilename && newFilename.toLowerCase() === oldFilename.toLowerCase(),
    });
  }

  // Execution order: sidecar first, then audio/single. The sidecar is smaller and
  // less likely to be held open by a player; see the brief §5.4.
  files.sort((left, right) => {
    const order = (role: FileRole): number => (role === 'sidecar' ? 0 : 1);
    return order(left.role) - order(right.role);
  });

  return { baseName, artist, title, files };
}
