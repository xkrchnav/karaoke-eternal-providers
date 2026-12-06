import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  artistTitleKey,
  filenameLookupKeys,
  moveLeadingArticles,
  normalizeLookupKey,
  normalizeSongText,
  removeArticles,
  splitFilename,
} from '../../src/normalize.js';

describe('normalizeSongText (Karaoke Eternal compatible)', () => {
  it('strips diacritics and compatibility forms', () => {
    assert.equal(normalizeSongText('Beyoncé'), 'Beyonce');
    assert.equal(normalizeSongText('Motörhead'), 'Motorhead');
    assert.equal(normalizeSongText('Ｆｕｌｌ Ｗｉｄｔｈ'), 'Full Width');
  });

  it('removes punctuation but keeps letters and numbers', () => {
    assert.equal(normalizeSongText('AC/DC'), 'ACDC');
    assert.equal(normalizeSongText("Guns N' Roses"), 'Guns N Roses');
    assert.equal(normalizeSongText('Song (Live) [Remastered]'), 'Song Live Remastered');
  });

  it('normalizes ampersands like Eternal does', () => {
    assert.equal(normalizeSongText('Simon & Garfunkel'), 'Simon and Garfunkel');
    assert.equal(normalizeSongText('A&B'), 'A and B');
  });

  it('removes a leading or trailing article', () => {
    assert.equal(normalizeSongText('The Beatles'), 'Beatles');
    assert.equal(normalizeSongText('Beatles, The'), 'Beatles');
    assert.equal(normalizeSongText('An Evening With'), 'Evening With');
  });

  it('keeps the original case (Eternal compares with COLLATE NOCASE)', () => {
    assert.equal(normalizeSongText('the beatles'), 'beatles');
    assert.equal(normalizeSongText('The Beatles'), 'Beatles');
  });
});

describe('removeArticles / moveLeadingArticles', () => {
  it('removes exactly one article', () => {
    assert.equal(removeArticles('The A Team'), 'A Team');
  });

  it('moves a leading article before a parenthesised suffix', () => {
    assert.equal(moveLeadingArticles('The Beatles'), 'Beatles, The');
    assert.equal(moveLeadingArticles('The Beatles (Live)'), 'Beatles, The (Live)');
    assert.equal(moveLeadingArticles('A Perfect Circle'), 'Perfect Circle, A');
  });

  it('leaves values without a leading article alone', () => {
    assert.equal(moveLeadingArticles('Queen'), 'Queen');
    assert.equal(moveLeadingArticles('Beatles, The'), 'Beatles, The');
  });
});

describe('normalizeLookupKey', () => {
  it('lowercases and folds diacritics', () => {
    assert.equal(normalizeLookupKey('Beyoncé'), 'beyonce');
    assert.equal(normalizeLookupKey('MÖTLEY CRÜE'), 'motley crue');
  });

  it('collapses punctuation and whitespace', () => {
    assert.equal(normalizeLookupKey('AC/DC'), 'ac dc');
    assert.equal(normalizeLookupKey('AC-DC'), 'ac dc');
    assert.equal(normalizeLookupKey('  Guns   N\'  Roses  '), 'guns n roses');
  });

  it('normalizes ampersands to "and"', () => {
    assert.equal(normalizeLookupKey('Simon & Garfunkel'), 'simon and garfunkel');
    assert.equal(normalizeLookupKey('Simon and Garfunkel'), 'simon and garfunkel');
  });

  it('matches leading and moved articles', () => {
    assert.equal(normalizeLookupKey('The Beatles'), 'beatles');
    assert.equal(normalizeLookupKey('Beatles, The'), 'beatles');
    assert.equal(normalizeLookupKey('An Evening With'), 'evening with');
  });

  it('is idempotent', () => {
    const once = normalizeLookupKey('The Beatles - Help!');
    assert.equal(normalizeLookupKey(once), once);
  });
});

describe('artistTitleKey', () => {
  it('combines normalized artist and title', () => {
    assert.equal(artistTitleKey('The Beatles', 'Help!'), 'beatles\nhelp');
  });

  it('returns null for missing values', () => {
    assert.equal(artistTitleKey(null, 'Help'), null);
    assert.equal(artistTitleKey('Beatles', undefined), null);
    assert.equal(artistTitleKey('   ', 'Help'), null);
  });
});

describe('splitFilename / filenameLookupKeys', () => {
  it('splits extension and base name', () => {
    assert.deepEqual(splitFilename('Artist - Song.mp3'), { baseName: 'Artist - Song', extension: '.mp3' });
    assert.deepEqual(splitFilename('No Extension'), { baseName: 'No Extension', extension: '' });
    assert.deepEqual(splitFilename('.hiddenfile'), { baseName: '.hiddenfile', extension: '' });
  });

  it('returns normalized keys with and without the extension', () => {
    const keys = filenameLookupKeys('The Beatles - Help!.mp3');
    assert.ok(keys.includes('beatles help mp3'));
    assert.ok(keys.includes('beatles help'));
    assert.equal(new Set(keys).size, keys.length);
  });
});
