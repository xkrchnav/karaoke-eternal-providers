/**
 * Matching rules for the approval autocomplete.
 *
 * The combobox only offers known artists, so the ranking has to stay both small
 * and predictable. It is based on the longest contiguous substring the query
 * and an artist share after `normalizeArtistKey` folds case, diacritics, `&`
 * and leading/trailing articles:
 *
 * 1. an artist is offered when that shared substring is at least `minChars`
 *    long, which is what makes "karaoke Nohavica" find "Jaromír Nohavica";
 * 2. longer shared substrings rank first, so a query that names an artist
 *    completely beats one that only matches a common word;
 * 3. a name that normalizes to the query itself wins a tie, so typing a known
 *    name puts that exact artist first;
 * 4. the remaining ties are ordered by name (alphabetically, case-insensitive).
 *
 * A query shorter than `minChars` stays prefix-only: a three-character
 * substring is a weak signal, and ranking by its length would otherwise hide
 * the artists whose names actually start with what the admin typed.
 */

import { normalizeArtistKey } from './artistKey.js';
import type { ArtistKeyEntry } from './artistKey.js';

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
 * server already sorts them alphabetically. Otherwise artists sharing a
 * substring of at least `minChars` characters are returned, longest shared
 * substring first, then an exact normalized match, then by name. Queries
 * shorter than `minChars` only match names starting with them, in their
 * existing order. The input is never mutated and no suggestion is returned
 * twice.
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

  const candidates: Array<{ suggestion: T; length: number }> = [];
  for (const suggestion of suggestions) {
    const length = longestCommonSubstringLength(normalizedQuery, suggestion.key);
    if (length >= threshold) candidates.push({ suggestion, length });
  }

  candidates.sort((left, right) => {
    if (left.length !== right.length) return right.length - left.length;

    // Typing a known name should offer that exact artist before longer names
    // that merely contain it ("Nohavica" before "Jaromír Nohavica").
    const leftExact = left.suggestion.key === normalizedQuery;
    const rightExact = right.suggestion.key === normalizedQuery;
    if (leftExact !== rightExact) return leftExact ? -1 : 1;

    return left.suggestion.name.localeCompare(right.suggestion.name, undefined, {
      sensitivity: 'base',
    });
  });

  return candidates.map((candidate) => candidate.suggestion);
}
