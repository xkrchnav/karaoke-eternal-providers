/**
 * Filename → artist/title parser.
 *
 * This is a faithful TypeScript port of Karaoke Eternal's default MetaParser
 * middleware pipeline (`server/Scanner/MetaParser/defaultMiddleware.ts` in the
 * upstream project). That faithfulness is a hard requirement, not a style
 * preference: `artistNorm`/`titleNorm` are written to / compared with Eternal's
 * `artists.nameNorm` / `songs.titleNorm` columns, so a different parse would
 * make Eternal create duplicate songs (and orphan user favorites) on its next
 * library scan.
 *
 * Pipeline, in upstream order:
 *
 * 1. normalize whitespace (`_` → space, collapse runs of spaces)
 * 2. de-karaoke (drop a trailing `(...)`/`[...]`/`{...}` group mentioning
 *    "karaoke" or "vocal")
 * 3. split on the delimiter — `-` unless the name contains ` in the style of `
 *    (case-insensitive), in which case everything left of it is the title and
 *    the artist is on the right
 * 4. clean leading track-number-ish parts
 * 5. set title (last part when the artist is on the left, first otherwise),
 *    set artist (join the remaining parts with the delimiter)
 * 6. remove surrounding quotes from artist and title
 * 7. artist tweaks (`Last, First` → `First Last`, featuring → `ft.`)
 * 8. move leading articles to the end (`The Beatles` → `Beatles, The`)
 * 9. normalize artist/title exactly like Eternal's `normalizeStr`
 *
 * Input is a base name without the file extension — upstream passes
 * `path.parse(file).name` into the parser, and for pairs the audio filename's
 * base name is used (never the `.cdg` name).
 */

import { DEFAULT_ARTICLES, moveLeadingArticles, normalizeSongText } from '../normalize.js';
import type { ParsedSongMeta } from '../types.js';

/** Default artist/title delimiter, like Karaoke Eternal. */
export const DEFAULT_DELIMITER = '-';

/** Special delimiter used when the filename embeds the artist after this phrase. */
export const IN_THE_STYLE_OF_DELIMITER = ' in the style of ';

interface SplitConfig {
  delimiter: string;
  artistOnLeft: boolean;
  articles: readonly string[];
}

/** Leading parts that look like a track number or catalog prefix (upstream `cleanParts`). */
const TRACK_NUMBER_PATTERNS: readonly RegExp[] = [
  /^\d*\.?$/, // looks like a track number
  /^\W*$/, // all non-word chars
  /^[a-zA-Z]{2,6}[ -]?\d{1,}/i, // 2-6 letters followed by 1 or more digits
];

function normalizeWhitespace(name: string): string {
  return name.replace(/_/g, ' ').replace(/ {2,}/g, ' ');
}

/**
 * Drops a trailing bracket group that mentions "karaoke" or "vocal", e.g.
 * `Song - Artist [Karaoke]`. Exact port of the upstream middleware.
 */
function deKaraoke(name: string): string {
  return name.replace(/[([{](?=[^([{]*$).*(?:karaoke|vocal).*[)\]}]/i, '');
}

function detectSplitConfig(name: string): SplitConfig {
  const inTheStyleOf = / in the style of /i.exec(name);

  return {
    // The matched text preserves the input's casing; upstream uses it verbatim.
    delimiter: inTheStyleOf ? inTheStyleOf[0] : DEFAULT_DELIMITER,
    artistOnLeft: inTheStyleOf === null,
    articles: DEFAULT_ARTICLES,
  };
}

/**
 * Splits the name into parts on the longest delimiter occurrence (so
 * `"A - B - C"` splits on `" - "` rather than on a bare `-` inside a word).
 * Returns `null` when there is no artist/title delimiter at all.
 */
function splitParts(name: string, config: SplitConfig): string[] | null {
  const delimiterPattern = new RegExp(` ?${config.delimiter} ?`, 'g');
  const matches = name.match(delimiterPattern);

  if (matches === null || matches.length === 0) return null;

  const longest = matches.reduce((current, candidate) => (current.length > candidate.length ? current : candidate));
  const parts = name.split(longest);

  return parts.length < 2 ? null : parts;
}

/** Shifts leading track-number-ish parts, but never below two parts (upstream `cleanParts`). */
function cleanParts(parts: string[]): void {
  let index = 0;

  while (index < parts.length) {
    const part = parts[index];
    if (part === undefined) break;

    const looksLikeTrackNumber = TRACK_NUMBER_PATTERNS.some((pattern) => pattern.test(part.trim()));
    if (!looksLikeTrackNumber || parts.length <= 2) break;

    parts.shift();
  }
}

/** Removes one pair of surrounding quotes (straight or curly). */
function removeSurroundingQuotes(value: string): string {
  return value.replace(/^['"‘’“”](.*)['"‘’“”]$/, '$1');
}

/** `Last, First` → `First Last` and `Feat`/`Featuring`/`Ft` → `ft.`. */
function applyArtistTweaks(artist: string): string {
  // Negative lookahead so `Tyler, The Creator` is not rewritten: the second
  // part starting with an article means the comma is not a name separator.
  const articles = `${DEFAULT_ARTICLES.join(' |')} `;
  const lastFirstNamePattern = new RegExp(`^([\\w ]+), (?!${articles})(\\w+ ?\\w+)$`, 'i');

  return artist
    .replace(lastFirstNamePattern, '$2 $1')
    .replace(/ featuring /i, ' ft. ')
    .replace(/ f(ea)?t\.? /i, ' ft. ');
}

/**
 * Parses artist/title out of a media filename base name (no extension).
 *
 * Returns `null` when the name has no artist/title delimiter or one of the
 * resulting fields is empty — the same filenames for which Karaoke Eternal's
 * MetaParser throws. Callers keep the file as a unit with `parsed: null`.
 */
export function parseMediaFilename(baseName: string): ParsedSongMeta | null {
  if (typeof baseName !== 'string') return null;
  if (baseName.trim() === '') return null;

  const name = deKaraoke(normalizeWhitespace(baseName));
  const config = detectSplitConfig(name);

  const parts = splitParts(name, config);
  if (parts === null) return null;

  cleanParts(parts);

  // `parts` has at least two entries before this point, so there is always a
  // title to take and at least one part left for the artist.
  const rawTitle = config.artistOnLeft ? parts.pop() : parts.shift();
  if (rawTitle === undefined) return null;

  // Note: upstream joins with the raw delimiter, not with the matched
  // whitespace-padded text (`"Disney - 101 Dalmations"` keeps `Disney-101`).
  const rawArtist = parts.join(config.delimiter);

  const artist = applyArtistTweaks(removeSurroundingQuotes(rawArtist.trim()));
  const title = removeSurroundingQuotes(rawTitle.trim());

  const artistWithArticles = moveLeadingArticles(artist, config.articles);
  const titleWithArticles = moveLeadingArticles(title, config.articles);

  // MetaParser rejects a missing artist/title after the whole pipeline ran.
  if (artistWithArticles === '' || titleWithArticles === '') return null;

  return {
    artist: artistWithArticles,
    artistNorm: normalizeSongText(artistWithArticles, config.articles),
    title: titleWithArticles,
    titleNorm: normalizeSongText(titleWithArticles, config.articles),
  };
}
