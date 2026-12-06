import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchArtistSuggestions } from '../../admin-ui/src/lib/artistMatch.js';

const SUGGESTIONS = [
  { name: 'AC/DC', key: 'ac dc' },
  { name: 'Beyoncé', key: 'beyonce' },
  { name: 'The Beatles', key: 'beatles' },
  { name: 'Michael Jackson', key: 'michael jackson' },
  { name: 'Queen', key: 'queen' },
];

function names(query: string, minChars = 3): string[] {
  return matchArtistSuggestions(SUGGESTIONS, query, minChars).map((suggestion) => suggestion.name);
}

test('an empty query keeps every known artist in its existing order', () => {
  assert.deepEqual(names(''), [
    'AC/DC',
    'Beyoncé',
    'The Beatles',
    'Michael Jackson',
    'Queen',
  ]);
  assert.deepEqual(names('   '), [
    'AC/DC',
    'Beyoncé',
    'The Beatles',
    'Michael Jackson',
    'Queen',
  ]);
});

test('prefix matches come first and are case/accent/article insensitive', () => {
  assert.deepEqual(names('beyonce'), ['Beyoncé']);
  assert.deepEqual(names('BEYONCÉ'), ['Beyoncé']);
  assert.deepEqual(names('beatles'), ['The Beatles']);
  assert.deepEqual(names('the beatles'), ['The Beatles']);
  assert.deepEqual(names('ac dc'), ['AC/DC']);
});

test('mid-name matches require the configured minimum length', () => {
  // "jack" is long enough to match Michael Jackson.
  assert.deepEqual(names('jack'), ['Michael Jackson']);
  // "ac" only matches the prefix here; "xx" matches nothing.
  assert.deepEqual(names('ac'), ['AC/DC']);
  assert.deepEqual(names('ue'), []);
  // Raising the threshold disables mid-name matching for a 4-character query.
  assert.deepEqual(names('jack', 5), []);
  assert.deepEqual(names('jack', 1), ['Michael Jackson']);
});

test('a pre-filled full artist name still finds the known artist it contains', () => {
  assert.deepEqual(names('The Beatles - Live'), ['The Beatles']);
  assert.deepEqual(names('Michael Jackson Tribute'), ['Michael Jackson']);
});

test('each suggestion appears once, even when it matches several rules', () => {
  const matched = matchArtistSuggestions(SUGGESTIONS, 'beatles', 3);
  assert.equal(matched.filter((suggestion) => suggestion.name === 'The Beatles').length, 1);
});
