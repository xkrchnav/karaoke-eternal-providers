/**
 * Matching rules for the approval autocomplete.
 *
 * The combobox only offers known artists, so the ranking has to stay both small
 * and predictable. Names and queries are compared after `normalizeArtistKey`
 * folds case, diacritics, `&` and leading/trailing articles:
 *
 * 1. an artist whose whole name appears in the query is a **complete** match and
 *    ranks above partial ones, the longest complete name first — typing
 *    "Nohavica karaoke" offers "Nohavica" before "Jaromír Nohavica", whose full
 *    name is not in the query;
 * 2. every other artist is offered when the longest contiguous substring it
 *    shares with the query is at least `minChars` long, longer substrings first,
 *    which is what makes "karaoke Nohavica" find "Jaromír Nohavica";
 * 3. remaining ties are ordered by name (alphabetically, case-insensitive).
 *
 * A query shorter than `minChars` stays prefix-only: a three-character
 * substring is a weak signal, and ranking by its length would otherwise hide
 * the artists whose names actually start with what the admin typed.
 */

import { normalizeArtistKey } from './artistKey.js';
import type { ArtistKeyEntry } from './artistKey.js';

/**
 * True when every word of `key` appears in `query` as a whole sequence bounded
 * by spaces, not as part of a longer word. Both sides are already normalized, so
 * padding with spaces is enough.
 */
function containsWholeKey(query: string, key: string): boolean {
  return ` ${query} `.includes(` ${key} `);
}

/**
 * Length of the longest contiguous substring common to `left` and `right`.
 *
 * Dynamic programming over two rows: O(|left|·|right|) time and O(min) extra
 * space, which keeps a few hundred artist names cheap to rank while typing.
 */
export function longestCommonSubstringLength(left: string, right: string): number {
  if (left.length === 0 || right.length === 0) return 0;

  // Row over the longer string and keep one cell per character of the shorter
  // one, so the rolling rows are as small as possible.
  const [longer, shorter] = left.length >= right.length ? [left, right] : [right, left];
  let previous = new Array<number>(shorter.length + 1).fill(0);
  let current = new Array<number>(shorter.length + 1).fill(0);
  let longest = 0;

  for (let row = 1; row <= longer.length; row += 1) {
    for (let column = 1; column <= shorter.length; column += 1) {
      if (longer[row - 1] !== shorter[column - 1]) {
        current[column] = 0;
        continue;
      }
      const length = (previous[column - 1] ?? 0) + 1;
      current[column] = length;
      if (length > longest) longest = length;
    }
    [previous, current] = [current, previous];
  }

  return longest;
}

/**
 * Filters and ranks `suggestions` for `query`.
 *
 * An empty (or whitespace-only) query returns every suggestion unchanged; the
 * server already sorts them alphabetically. Otherwise complete matches come
 * first (the whole artist name appears in the query, longest name first),
 * followed by partial matches ordered by their longest shared substring. Ties
 * fall back to the display name. Queries shorter than `minChars` only match
 * names starting with them, in their existing order. The input is never
 * mutated and no suggestion is returned twice.
 */
export function matchArtistSuggestions<T extends ArtistKeyEntry>(
  suggestions: readonly T[],
  query: string,
  minChars: number,
): T[] {
  const normalizedQuery = normalizeArtistKey(query);
  const threshold = Math.max(1, Math.floor(minChars));
  if (normalizedQuery === '') return [...suggestions];

  // Short input keeps the prefix behavior: with a one- or two-character
  // substring almost every known artist would qualify.
  if (normalizedQuery.length < threshold) {
    return suggestions.filter((suggestion) => suggestion.key.startsWith(normalizedQuery));
  }

  const candidates: Array<{ suggestion: T; length: number; complete: boolean }> = [];
  for (const suggestion of suggestions) {
    const length = longestCommonSubstringLength(normalizedQuery, suggestion.key);
    if (length < threshold) continue;
    candidates.push({
      suggestion,
      length,
      complete: containsWholeKey(normalizedQuery, suggestion.key),
    });
  }

  candidates.sort((left, right) => {
    // A complete name is a stronger signal than any shared fragment, so it wins
    // even against a longer partial match.
    if (left.complete !== right.complete) return left.complete ? -1 : 1;
    if (left.length !== right.length) return right.length - left.length;

    return left.suggestion.name.localeCompare(right.suggestion.name, undefined, {
      sensitivity: 'base',
    });
  });

  return candidates.map((candidate) => candidate.suggestion);
}
