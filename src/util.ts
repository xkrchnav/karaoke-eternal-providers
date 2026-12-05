import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { SongItem } from './types.js';

/** archive.org item identifiers are short slugs; reject anything that could be a path. */
export const ARCHIVE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Path segments that archive.org uses for item pages (not part of the identifier). */
const ARCHIVE_ACTIONS = new Set(['download', 'details', 'metadata', 'embed', 'services', 'search', 'advancedsearch']);

/** The separator Karaoke Eternal's default `Artist - Title` filename parser splits on. */
export const SONG_SEPARATOR = ' - ';

/** `Artist - Title - Song.mp3` is parsed from the right; an internal separator would break the round trip. */
const INTERNAL_SEPARATOR = ' \u2013 ';

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isArchiveHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'archive.org' || host.endsWith('.archive.org');
}

/**
 * Accepts an archive.org item URL (`/download/<id>`, `/details/<id>`, `/metadata/<id>`, optionally
 * followed by a file path) or a bare identifier, and returns the identifier.
 *
 * Returns `null` for anything else; callers must never build an upstream URL from unvalidated input.
 */
export function parseArchiveIdentifier(input: string): string | null {
  const value = input.trim();
  if (value === '') return null;
  if (ARCHIVE_IDENTIFIER_RE.test(value)) return value;

  // URL parsing collapses dot segments, which could turn an unrelated path into an accepted id.
  const beforeQuery = value.split(/[?#]/, 1)[0] ?? value;
  if (/(^|\/)\.{1,2}(\/|$)/.test(beforeQuery)) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isArchiveHost(url.hostname)) return null;

  let segments: string[];
  try {
    segments = url.pathname
      .split('/')
      .filter((segment) => segment !== '')
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }

  if (segments.some((segment) => segment === '.' || segment === '..')) return null;

  const actionIndex = segments.findIndex((segment) => ARCHIVE_ACTIONS.has(segment.toLowerCase()));

  if (actionIndex === -1) {
    // A bare https://archive.org/<id> URL; anything deeper is not an item page.
    if (segments.length !== 1) return null;
    const candidate = segments[0];
    return candidate !== undefined && ARCHIVE_IDENTIFIER_RE.test(candidate) ? candidate : null;
  }

  const candidate = segments[actionIndex + 1];
  if (candidate === undefined) return null;
  return ARCHIVE_IDENTIFIER_RE.test(candidate) ? candidate : null;
}

/**
 * Validates a file path as listed by archive.org: relative, POSIX separators, no `.`/`..` segments.
 * Returns the path unchanged, or `null` when it could escape the item.
 */
export function sanitizeArchivePath(name: string): string | null {
  if (name === '' || name.includes('\u0000') || name.includes('\\')) return null;
  if (name.startsWith('/') || name.startsWith('./')) return null;

  const segments = name.split('/');
  if (segments.length === 0) return null;

  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    // Keep control characters out of URLs and log lines.
    if (/[\u0000-\u001f\u007f]/.test(segment)) return null;
  }

  return name;
}

/** `https://archive.org/download/<id>/<file>` with every path segment percent-encoded. */
export function archiveDownloadUrl(identifier: string, fileName: string): string {
  if (!ARCHIVE_IDENTIFIER_RE.test(identifier)) throw new Error(`Invalid archive.org identifier: "${identifier}"`);

  const safeName = sanitizeArchivePath(fileName);
  if (safeName === null) throw new Error(`Invalid archive.org file name: "${fileName}"`);

  const encoded = safeName
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

  return `https://archive.org/download/${encodeURIComponent(identifier)}/${encoded}`;
}

export function archiveDetailsUrl(identifier: string): string {
  return `https://archive.org/details/${encodeURIComponent(identifier)}`;
}

export function archiveMetadataUrl(identifier: string): string {
  return `https://archive.org/metadata/${encodeURIComponent(identifier)}`;
}

/** Constant-time comparison that does not leak the key length through an early return. */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

/** Stable, non-reversible consumer identity derived from its API key. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * Makes a string usable as a single path segment on every supported OS.
 * Karaoke Eternal reads the library as `Artist - Title.ext`, so the result must survive that
 * parser unchanged.
 */
export function sanitizeFilenamePart(input: string, maxLength = 100): string {
  let value = input
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/g, '');

  if (value.length > maxLength) value = value.slice(0, maxLength).trim();

  // Leading dots would hide the file from some scanners; trailing dots are invalid on Windows.
  value = value.replace(/^\.+/, '').trim();

  if (value.length === 0) return 'Unknown';
  if (RESERVED_WINDOWS_NAMES.test(value)) return `_${value}`;
  return value;
}

const KARAOKE_BRAND =
  /\b(?:hm|sf|sc|mm|cb|zoom|sunfly|chartbuster|pocket\s*songs|music\s*maestro|karaoke\s*hits|sing\s*king|karafun|party\s*tyme)\b/i;

const NOISE =
  /\b(?:karaoke|vocals?|backing\s*track|lyrics?|official\s*(?:music\s*)?video|official\s*audio|hd|hq|4k|8k)\b/i;

const BRACKET_GROUP = /\s*[([{]([^()[\]{}]*)[)\]}]/g;
const EMPTY_BRACKETS = /\s*[([{]\s*[)\]}]/g;
const KARAOKE_SUFFIX = /\s*[-\u2013\u2014]\s*karaoke(?:\s+version)?\s*$/i;
const TRAILING_KARAOKE = /\s+karaoke(?:\s+version)?\s*$/i;

/**
 * Removes the karaoke-brand decoration that archive.org file names carry, so the library shows
 * "Bohemian Rhapsody" instead of "Bohemian Rhapsody [HM Karaoke]". Meaningful parentheses such as
 * "(Live)" or "(Remix)" survive.
 */
export function cleanSongText(input: string): string {
  let value = input;

  for (let i = 0; i < 5; i += 1) {
    const next = value.replace(BRACKET_GROUP, (group, inner: string) => {
      const text = inner.trim();
      if (text === '') return ' ';
      if (NOISE.test(text) || KARAOKE_BRAND.test(text)) return ' ';
      return group;
    });

    if (next === value) break;
    value = next;
  }

  value = value
    .replace(EMPTY_BRACKETS, ' ')
    .replace(KARAOKE_SUFFIX, '')
    .replace(TRAILING_KARAOKE, '')
    .replace(/\s+/g, ' ')
    .trim();

  return value;
}

export interface ParsedSongName {
  artist: string;
  title: string;
}

/**
 * Splits an archive.org file base name into the artist and title Karaoke Eternal will display.
 * Uses the last `" - "` so the result matches Karaoke Eternal's own parser.
 */
export function parseSongName(rawBaseName: string): ParsedSongName {
  const cleaned = cleanSongText(rawBaseName);
  const index = cleaned.lastIndexOf(SONG_SEPARATOR);

  if (index === -1) {
    return { artist: 'Unknown', title: cleaned === '' ? 'Unknown' : cleaned };
  }

  const artist = cleanSongText(cleaned.slice(0, index));
  const title = cleanSongText(cleaned.slice(index + SONG_SEPARATOR.length));

  if (artist === '' || title === '') {
    return { artist: 'Unknown', title: cleaned === '' ? 'Unknown' : cleaned };
  }

  return { artist, title };
}

/** Replaces an internal " - " so the file name has exactly one separator for Karaoke Eternal to split on. */
function withoutInternalSeparator(value: string): string {
  return value.replace(/\s+-\s+/g, INTERNAL_SEPARATOR).trim();
}

/** `Artist - Title`, the base name Karaoke Eternal's default metadata parser expects. */
export function buildSongBase(artist: string, title: string): string {
  const left = withoutInternalSeparator(sanitizeFilenamePart(artist));
  const right = withoutInternalSeparator(sanitizeFilenamePart(title));
  return `${left}${SONG_SEPARATOR}${right}`;
}

const ITEM_ID_RE = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

/**
 * Item ids are self-describing, so a fetch still resolves after a restart without any persisted
 * catalog: `v1.<base64url identifier>.<base64url base name>`. They are URL-safe and well below the
 * 1024-byte contract limit.
 */
export function encodeItemId(identifier: string, baseName: string): string {
  const left = Buffer.from(identifier, 'utf8').toString('base64url');
  const right = Buffer.from(baseName, 'utf8').toString('base64url');
  return `v1.${left}.${right}`;
}

export function decodeItemId(itemId: string): { identifier: string; baseName: string } | null {
  if (itemId.length > 1024) return null;

  const match = ITEM_ID_RE.exec(itemId);
  if (match === null) return null;

  const encodedIdentifier = match[1];
  const encodedBaseName = match[2];
  if (encodedIdentifier === undefined || encodedBaseName === undefined) return null;

  const identifier = Buffer.from(encodedIdentifier, 'base64url').toString('utf8');
  const baseName = Buffer.from(encodedBaseName, 'base64url').toString('utf8');

  if (!ARCHIVE_IDENTIFIER_RE.test(identifier)) return null;
  if (baseName.trim() === '' || baseName.includes('\u0000') || baseName.length > 512) return null;

  return { identifier, baseName };
}

/** Accent- and punctuation-insensitive text used for search matching. */
export function normalizeForSearch(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface SongDestination {
  base: string;
  mp3Path: string;
  cdgPath: string;
  /** True when a complete pair with the exact expected sizes is already in the library. */
  reused: boolean;
}

async function fileSizeOrNull(candidate: string): Promise<number | null> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

function matchesExpectedSize(actual: number, expected: number | null): boolean {
  return expected === null ? actual > 0 : actual === expected;
}

/**
 * Picks a free `<mediaRoot>/Artist - Title.mp3` + `.cdg` pair, appending " (2)", " (3)", ... on
 * collision. A complete pair with the expected byte sizes is reused instead of downloaded again,
 * which makes repeat fetches after a provider restart cheap.
 */
export async function resolveSongDestination(
  mediaRoot: string,
  item: Pick<SongItem, 'artist' | 'title' | 'mp3' | 'cdg'>,
): Promise<SongDestination> {
  const root = buildSongBase(item.artist, item.title);

  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const base = attempt === 1 ? root : `${root} (${attempt})`;
    const mp3Path = path.join(mediaRoot, `${base}.mp3`);
    const cdgPath = path.join(mediaRoot, `${base}.cdg`);

    const mp3Size = await fileSizeOrNull(mp3Path);
    const cdgSize = await fileSizeOrNull(cdgPath);

    if (mp3Size !== null && cdgSize !== null) {
      if (
        attempt === 1 &&
        matchesExpectedSize(mp3Size, item.mp3.size) &&
        matchesExpectedSize(cdgSize, item.cdg.size)
      ) {
        return { base, mp3Path, cdgPath, reused: true };
      }
      continue;
    }

    if (mp3Size === null && cdgSize === null) {
      return { base, mp3Path, cdgPath, reused: false };
    }
  }

  const base = `${root} (${Date.now()})`;
  return {
    base,
    mp3Path: path.join(mediaRoot, `${base}.mp3`),
    cdgPath: path.join(mediaRoot, `${base}.cdg`),
    reused: false,
  };
}

/**
 * True when `candidate` resolves to a path inside `root`.
 * Used to keep the convenience API from writing anywhere on the filesystem.
 */
export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function fileExists(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** Parses `?since=` without ever treating the value as a date. */
export function parseSince(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
