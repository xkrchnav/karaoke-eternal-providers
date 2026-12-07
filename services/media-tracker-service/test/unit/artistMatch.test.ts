import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  longestCommonSubstringLength,
  matchArtistSuggestions,
} from '../../admin-ui/src/lib/artistMatch.js';

const SUGGESTIONS = [
  { name: 'AC/DC', key: 'ac dc' },
  { name: 'Beyoncé', key: 'beyonce' },
  { name: 'The Beatles', key: 'beatles' },
  { name: 'Jaromír Nohavica', key: 'jaromir nohavica' },
  { name: 'Michael Jackson', key: 'michael jackson' },
  { name: 'Nohavica', key: 'nohavica' },
  { name: 'Nohavica Tribute', key: 'nohavica tribute' },
  { name: 'Queen', key: 'queen' },
];

function names(query: string, minChars = 3): string[] {
  return matchArtistSuggestions(SUGGESTIONS, query, minChars).map((suggestion) => suggestion.name);
}

test('an empty query keeps every known artist in its existing order', () => {
  const expected = SUGGESTIONS.map((suggestion) => suggestion.name);
  assert.deepEqual(names(''), expected);
  assert.deepEqual(names('   '), expected);
});

test('the longest common substring length is a contiguous match', () => {
  assert.equal(longestCommonSubstringLength('', 'abc'), 0);
  assert.equal(longestCommonSubstringLength('abc', ''), 0);
  assert.equal(longestCommonSubstringLength('abc', 'xyz'), 0);
  assert.equal(longestCommonSubstringLength('abc', 'abc'), 3);
  assert.equal(longestCommonSubstringLength('aaa', 'aa'), 2);
  assert.equal(longestCommonSubstringLength('karaoke nohavica', 'jaromir nohavica'), 9);
  // "a" and "c" are common but not contiguous, so the match is one character.
  assert.equal(longestCommonSubstringLength('abc', 'ac'), 1);
});

test('a shared substring at least minChars long matches, wherever it sits', () => {
  // The exact name wins its tie, extra leading words and a pre-filled full name
  // still match.
  assert.deepEqual(names('Nohavica'), ['Nohavica', 'Jaromír Nohavica', 'Nohavica Tribute']);
  assert.deepEqual(names('karaoke Nohavica'), ['Jaromír Nohavica', 'Nohavica', 'Nohavica Tribute']);
  assert.deepEqual(names('The Beatles - Live'), ['The Beatles']);
  assert.deepEqual(names('AC/DC - Live'), ['AC/DC']);
});

test('shorter shared substrings than minChars do not match', () => {
  // "ka" is too short to be a match and is not a prefix either.
  assert.deepEqual(names('ka'), []);
  assert.deepEqual(names('ka', 2), []);
});

test('matches are ranked by shared substring length, then exact name, then name', () => {
  // "michael jackson" shares 15 characters with Jackson and nothing longer
  // with the other artists.
  assert.deepEqual(names('michael jackson'), ['Michael Jackson']);
  // A full name with a trailing word still ranks the longest match first.
  assert.equal(names('Michael Jackson Tribute')[0], 'Michael Jackson');

  // All three Nohavica artists share exactly 8 characters with the query, so
  // the exact normalized name wins before the alphabetical tie-break.
  assert.deepEqual(names('Nohavica'), ['Nohavica', 'Jaromír Nohavica', 'Nohavica Tribute']);
  // "Nohavica Tribute" shares 15 characters, the other two share 8.
  assert.deepEqual(names('Nohavica Tribute'), [
    'Nohavica Tribute',
    'Jaromír Nohavica',
    'Nohavica',
  ]);
});

test('the exact artist is not promoted above a longer shared substring', () => {
  // "Nohavica" is an exact key, but "Jaromír Nohavica" shares 9 characters with
  // the query "karaoke Nohavica" against its 8, so length still wins.
  assert.deepEqual(names('karaoke Nohavica'), ['Jaromír Nohavica', 'Nohavica', 'Nohavica Tribute']);
});

test('matching ignores case, accents and articles', () => {
  assert.deepEqual(names('nohavica'), ['Nohavica', 'Jaromír Nohavica', 'Nohavica Tribute']);
  assert.deepEqual(names('NOHÁVICA'), ['Nohavica', 'Jaromír Nohavica', 'Nohavica Tribute']);
  assert.deepEqual(names('beyonce'), ['Beyoncé']);
  assert.deepEqual(names('BEYONCÉ'), ['Beyoncé']);
  assert.deepEqual(names('beatles'), ['The Beatles']);
  assert.deepEqual(names('the beatles'), ['The Beatles']);
  assert.deepEqual(names('ac dc'), ['AC/DC']);
});

test('queries shorter than minChars still match names starting with them', () => {
  assert.deepEqual(names('be', 3), ['Beyoncé', 'The Beatles']);
  assert.deepEqual(names('ac', 3), ['AC/DC']);
  assert.deepEqual(names('q', 3), ['Queen']);
  // Raising the threshold falls back to prefixes for the four-character query.
  assert.deepEqual(names('jack', 5), []);
  // With a one-character threshold "jack" is ranked by its shared substring.
  assert.equal(names('jack', 1)[0], 'Michael Jackson');
});

test('the threshold only widens prefix matching to substring matching', () => {
  // "no" is a prefix of two artists; at the default it is not a substring hunt.
  assert.deepEqual(names('no'), ['Nohavica', 'Nohavica Tribute']);
  assert.deepEqual(names('no', 2), ['Jaromír Nohavica', 'Nohavica', 'Nohavica Tribute']);
});

test('minChars below one is treated as one', () => {
  assert.deepEqual(names('q', 0), ['Queen']);
  assert.deepEqual(names('m', 0), ['Jaromír Nohavica', 'Michael Jackson']);
});

test('each suggestion appears once, and the input is not mutated', () => {
  const before = SUGGESTIONS.map((suggestion) => suggestion.name);
  const matched = matchArtistSuggestions(SUGGESTIONS, 'beatles beatles', 3);
  assert.equal(matched.length, 1);
  assert.equal(matched[0]?.name, 'The Beatles');
  // The returned array is a copy, the suggestions themselves stay in place.
  assert.notEqual(matched, SUGGESTIONS);
  assert.deepEqual(
    SUGGESTIONS.map((suggestion) => suggestion.name),
    before,
  );
});

test('an empty result is a new empty array, not the input', () => {
  const matched = matchArtistSuggestions(SUGGESTIONS, 'zzz zzz', 3);
  assert.deepEqual(matched, []);
  assert.notEqual(matched, SUGGESTIONS);
});
