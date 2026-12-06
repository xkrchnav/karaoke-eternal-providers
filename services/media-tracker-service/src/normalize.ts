/**
 * String normalization shared by the scanner (Eternal-compatible metadata) and
 * the API/provider lookup path.
 *
 * Two different normalizations are needed:
 *
 * 1. `normalizeSongText` mirrors Karaoke Eternal's default MetaParser
 *    (`normalizeStr` in `server/Scanner/MetaParser/defaultMiddleware.ts`). Its
 *    output is written to `artists.nameNorm` / `songs.titleNorm`, so it must not
 *    be "improved": a different result would make Eternal create duplicate songs
 *    on its next library scan.
 *
 * 2. `normalizeLookupKey` is deliberately lossy (lowercase, ASCII-folded,
 *    punctuation collapsed) so provider search results can be matched against
 *    tracked artist/title/filename aliases regardless of case, articles or
 *    punctuation.
 */

/** Articles Karaoke Eternal's default parser moves/removes. */
export const DEFAULT_ARTICLES: readonly string[] = ['A', 'An', 'The'];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes one leading or trailing article, matching Karaoke Eternal's
 * `removeArticles` (one article only, case-insensitive).
 */
export function removeArticles(value: string, articles: readonly string[] = DEFAULT_ARTICLES): string {
  for (const article of articles) {
    const leading = new RegExp(`^${escapeRegExp(article)} `, 'i');
    const trailing = new RegExp(`, ${escapeRegExp(article)}$`, 'i');

    if (leading.test(value)) {
      value = value.replace(leading, '');
      continue;
    }
    if (trailing.test(value)) {
      value = value.replace(trailing, '');
      continue;
    }
  }

  return value.trim();
}

/**
 * Moves a leading article to the end, before any parenthesised suffix:
 * `The Beatles` -> `Beatles, The`; `The Beatles (Live)` -> `Beatles, The (Live)`.
 * Mirrors Karaoke Eternal's `moveArticles`.
 */
export function moveLeadingArticles(value: string, articles: readonly string[] = DEFAULT_ARTICLES): string {
  for (const article of articles) {
    const search = `${article} `;
    if (!new RegExp(`^${escapeRegExp(search)}`, 'i').test(value)) continue;

    const parens = /[([{].*$/.exec(value);
    if (parens) {
      value = `${value.substring(search.length, parens.index).trim()}, ${article} ${parens[0]}`;
    } else {
      value = `${value.substring(search.length)}, ${article}`;
    }

    // Only one article per string, like Eternal.
    break;
  }

  return value.trim();
}

/**
 * Karaoke Eternal's `normalizeStr`: strip a leading/trailing article, fold
 * compatibility forms and diacritics, normalize `&`, drop punctuation.
 * The original case is intentionally preserved (Eternal compares with
 * `COLLATE NOCASE`), so do not lowercase here.
 */
export function normalizeSongText(value: string, articles: readonly string[] = DEFAULT_ARTICLES): string {
  return removeArticles(value, articles)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(?<=\S)\s*&\s*(?=\S)/g, ' and ')
    .replace(/[^\p{L}\p{N}\s\p{M}]/gu, '');
}

/**
 * Lossy normalization for lookups and provider filtering.
 *
 * `"The Beatles" -> "beatles"`, `"Beatles, The" -> "beatles"`,
 * `"AC/DC" -> "ac dc"`, `"Beyoncé" -> "beyonce"`.
 */
export function normalizeLookupKey(value: string): string {
  let normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*&\s*/g, ' and ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Leading article ("the beatles") and moved article ("beatles, the").
  for (const article of DEFAULT_ARTICLES) {
    const lower = article.toLowerCase();
    if (normalized.startsWith(`${lower} `)) {
      normalized = normalized.substring(lower.length + 1);
      break;
    }
    if (normalized.endsWith(` ${lower}`)) {
      normalized = normalized.substring(0, normalized.length - lower.length - 1);
      break;
    }
  }

  return normalized.replace(/\s+/g, ' ').trim();
}

/** Key used to match one artist/title combination; `\n` cannot appear in normalized values. */
export function artistTitleKey(artist: string | null | undefined, title: string | null | undefined): string | null {
  if (typeof artist !== 'string' || typeof title !== 'string') return null;
  const artistKey = normalizeLookupKey(artist);
  const titleKey = normalizeLookupKey(title);
  if (!artistKey || !titleKey) return null;
  return `${artistKey}\n${titleKey}`;
}

/** Splits a filename extension (last dot) from its base name; no dot means no extension. */
export function splitFilename(filename: string): { baseName: string; extension: string } {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return { baseName: filename, extension: '' };
  return { baseName: filename.substring(0, dot), extension: filename.substring(dot).toLowerCase() };
}

/** Normalized lookup keys for one physical filename: with and without extension. */
export function filenameLookupKeys(filename: string): string[] {
  const { baseName } = splitFilename(filename);
  const keys = new Set<string>();
  const withExt = normalizeLookupKey(filename);
  const withoutExt = normalizeLookupKey(baseName);
  if (withExt) keys.add(withExt);
  if (withoutExt) keys.add(withoutExt);
  return [...keys];
}
