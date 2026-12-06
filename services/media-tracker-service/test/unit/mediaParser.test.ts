/**
 * Parser regression tests.
 *
 * The `META_PARSER_CASES` table is copied verbatim from Karaoke Eternal's own
 * `MetaParser.test.ts` snapshot (`server/Scanner/MetaParser/__snapshots__`).
 * Matching it exactly is the requirement: `artistNorm`/`titleNorm` are compared
 * with Eternal's `artists.nameNorm` / `songs.titleNorm` columns.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseMediaFilename } from '../../src/scanner/mediaParser.js';

interface ParserCase {
  input: string;
  artist: string;
  artistNorm: string;
  title: string;
  titleNorm: string;
}

const META_PARSER_CASES: readonly ParserCase[] = [
  // article normalization
  {
    input: 'The Beatles - A Day In The Life',
    artist: 'Beatles, The',
    artistNorm: 'Beatles',
    title: 'Day In The Life, A',
    titleNorm: 'Day In The Life',
  },
  {
    input: 'Beatles, The - Day In The Life, A',
    artist: 'Beatles, The',
    artistNorm: 'Beatles',
    title: 'Day In The Life, A',
    titleNorm: 'Day In The Life',
  },
  {
    input: 'ABC12345-01_-_Lion_King,_The_-_Warthog_Rhapsody',
    artist: 'Lion King, The',
    artistNorm: 'Lion King',
    title: 'Warthog Rhapsody',
    titleNorm: 'Warthog Rhapsody',
  },
  {
    input: 'ABC-1234-THE LIFE OF RILEY-LIGHTNING SEEDS, THE',
    artist: 'ABC-1234-THE LIFE OF RILEY',
    artistNorm: 'ABC1234THE LIFE OF RILEY',
    title: 'LIGHTNING SEEDS, THE',
    titleNorm: 'LIGHTNING SEEDS',
  },
  {
    input: 'MJM10-01 - Temp - The Beat Goes On [duet]',
    artist: 'Temp',
    artistNorm: 'Temp',
    title: 'Beat Goes On, The [duet]',
    titleNorm: 'Beat Goes On The duet',
  },
  {
    input: 'Tyler, The Creator - See You Again [AZ Karaoke]',
    artist: 'Tyler, The Creator',
    artistNorm: 'Tyler The Creator',
    title: 'See You Again',
    titleNorm: 'See You Again',
  },
  // "ft." normalization
  {
    input: 'Calvin Harris ft. Florence Welch - Sweet Nothing [AZ Karaoke]',
    artist: 'Calvin Harris ft. Florence Welch',
    artistNorm: 'Calvin Harris ft Florence Welch',
    title: 'Sweet Nothing',
    titleNorm: 'Sweet Nothing',
  },
  {
    input: 'Britney Spears Ft Will.I.Am - It Should Be Easy [AZ Karaoke]',
    artist: 'Britney Spears ft. Will.I.Am',
    artistNorm: 'Britney Spears ft WillIAm',
    title: 'It Should Be Easy',
    titleNorm: 'It Should Be Easy',
  },
  {
    input: 'Lloyd Ft Andre 3000 & Lil Wayne - Dedication To My Ex (Miss That) [Karaoke]',
    artist: 'Lloyd ft. Andre 3000 & Lil Wayne',
    artistNorm: 'Lloyd ft Andre 3000 and Lil Wayne',
    title: 'Dedication To My Ex (Miss That)',
    titleNorm: 'Dedication To My Ex Miss That',
  },
  {
    input: 'Britney Spears Feat. G-Eazy - Make Me [AZ Karaoke]',
    artist: 'Britney Spears ft. G-Eazy',
    artistNorm: 'Britney Spears ft GEazy',
    title: 'Make Me',
    titleNorm: 'Make Me',
  },
  {
    input: 'Charli Xcx Feat Lil Yachty - After The Afterparty [AZ Karaoke]',
    artist: 'Charli Xcx ft. Lil Yachty',
    artistNorm: 'Charli Xcx ft Lil Yachty',
    title: 'After The Afterparty',
    titleNorm: 'After The Afterparty',
  },
  // artist name normalization (Last, First)
  {
    input: '01 - Sinatra, Nancy & Frank - Something Stupid',
    artist: 'Sinatra, Nancy & Frank',
    artistNorm: 'Sinatra Nancy and Frank',
    title: 'Something Stupid',
    titleNorm: 'Something Stupid',
  },
  {
    input: 'Az123-01 - Knight, Gladys & The Pips - Way We Were, The',
    artist: 'Knight, Gladys & The Pips',
    artistNorm: 'Knight Gladys and The Pips',
    title: 'Way We Were, The',
    titleNorm: 'Way We Were',
  },
  {
    input: '01 - Pickett, Bobby Boris & Crypt Kickers - Monster Mash',
    artist: 'Pickett, Bobby Boris & Crypt Kickers',
    artistNorm: 'Pickett Bobby Boris and Crypt Kickers',
    title: 'Monster Mash',
    titleNorm: 'Monster Mash',
  },
  {
    input: 'AZ1234-01 - Van Beethoven, Camper - Take The Skinheads Bowling',
    artist: 'Camper Van Beethoven',
    artistNorm: 'Camper Van Beethoven',
    title: 'Take The Skinheads Bowling',
    titleNorm: 'Take The Skinheads Bowling',
  },
  {
    input: 'Camper Van Beethoven - Take The Skinheads Bowling [AZ Karaoke]',
    artist: 'Camper Van Beethoven',
    artistNorm: 'Camper Van Beethoven',
    title: 'Take The Skinheads Bowling',
    titleNorm: 'Take The Skinheads Bowling',
  },
  {
    input: "AB1234Z-01 - Scott, Linda - I've Told Every Little Star",
    artist: 'Linda Scott',
    artistNorm: 'Linda Scott',
    title: "I've Told Every Little Star",
    titleNorm: 'Ive Told Every Little Star',
  },
  {
    input: 'The Bird & The Bee - Something & Something (test)',
    artist: 'Bird & The Bee, The',
    artistNorm: 'Bird and The Bee',
    title: 'Something & Something (test)',
    titleNorm: 'Something and Something test',
  },
  // de-"in the style of"
  {
    input: "(You Drive Me) Crazy in the Style of 'Britney Spears' karaoke video with lyrics (with lead vocal)",
    artist: "'Britney Spears' karaoke video with lyrics",
    artistNorm: 'Britney Spears karaoke video with lyrics',
    title: '(You Drive Me) Crazy',
    titleNorm: 'You Drive Me Crazy',
  },
  {
    input: "When You Say Nothing At All in the Style of 'Alison Krauss & Union Station' (no lead vocal)",
    artist: 'Alison Krauss & Union Station',
    artistNorm: 'Alison Krauss and Union Station',
    title: 'When You Say Nothing At All',
    titleNorm: 'When You Say Nothing At All',
  },
  {
    input: "Ain't Too Proud To Beg in the style of The Rolling Stones - karaoke video with lyrics",
    artist: 'Rolling Stones - karaoke video with lyrics, The',
    // punctuation removal deletes the '-' without collapsing the spaces around it
    artistNorm: 'Rolling Stones  karaoke video with lyrics',
    title: "Ain't Too Proud To Beg",
    titleNorm: 'Aint Too Proud To Beg',
  },
  // de-karaoke
  {
    input: 'Hello Goodbye - The Beatles _ Karaoke with Lyrics',
    artist: 'Hello Goodbye',
    artistNorm: 'Hello Goodbye',
    title: 'Beatles Karaoke with Lyrics, The',
    titleNorm: 'Beatles Karaoke with Lyrics',
  },
  {
    input: 'Williamsndy - Speak Softly, Love (Godfather Theme) [Karaoke]',
    artist: 'Williamsndy',
    artistNorm: 'Williamsndy',
    title: 'Speak Softly, Love (Godfather Theme)',
    titleNorm: 'Speak Softly Love Godfather Theme',
  },
  {
    input: 'Craig McLachlan & Check 1-2 - Mona [ABC Karaoke]',
    artist: 'Craig McLachlan & Check 1-2',
    artistNorm: 'Craig McLachlan and Check 12',
    title: 'Mona',
    titleNorm: 'Mona',
  },
  {
    input: 'Blue (Eurovision 2011) - I Can [ABC Karaoke]',
    artist: 'Blue (Eurovision 2011)',
    artistNorm: 'Blue Eurovision 2011',
    title: 'I Can',
    titleNorm: 'I Can',
  },
  {
    input: 'Len Barry - 1-2-3 [Karaoke]',
    artist: 'Len Barry',
    artistNorm: 'Len Barry',
    title: '1-2-3',
    titleNorm: '123',
  },
  // track id/number removal
  {
    input: 'AZ1234-01 - 10,000 Maniacs - Trouble Me',
    artist: '10,000 Maniacs',
    artistNorm: '10000 Maniacs',
    title: 'Trouble Me',
    titleNorm: 'Trouble Me',
  },
  {
    input: 'ABCD2-1-01 - Vanessa Carlton - A Thousand Miles',
    artist: 'Vanessa Carlton',
    artistNorm: 'Vanessa Carlton',
    title: 'Thousand Miles, A',
    titleNorm: 'Thousand Miles',
  },
  {
    input: '1 - Level42 - Something About You',
    artist: 'Level42',
    artistNorm: 'Level42',
    title: 'Something About You',
    titleNorm: 'Something About You',
  },
  {
    input: 'Az 1234-01 - Boney-M - Daddy Cool',
    artist: 'Boney-M',
    artistNorm: 'BoneyM',
    title: 'Daddy Cool',
    titleNorm: 'Daddy Cool',
  },
  {
    input: 'UB40 - Homely Girl',
    artist: 'UB40',
    artistNorm: 'UB40',
    title: 'Homely Girl',
    titleNorm: 'Homely Girl',
  },
  {
    input: 'Disney - 101 Dalmations - Cruella De Vil',
    artist: 'Disney-101 Dalmations',
    artistNorm: 'Disney101 Dalmations',
    title: 'Cruella De Vil',
    titleNorm: 'Cruella De Vil',
  },
  // ensure unicode is passed through correctly
  {
    input: 'ちゃんみな - 「ハレンチ」',
    artist: 'ちゃんみな',
    artistNorm: 'ちゃんみな',
    title: '「ハレンチ」',
    titleNorm: 'ハレンチ',
  },
  {
    input: 'ちゃんみな - 花火',
    artist: 'ちゃんみな',
    artistNorm: 'ちゃんみな',
    title: '花火',
    titleNorm: '花火',
  },
];

for (const testCase of META_PARSER_CASES) {
  test(`parses like Karaoke Eternal: ${testCase.input}`, () => {
    assert.deepEqual(parseMediaFilename(testCase.input), {
      artist: testCase.artist,
      artistNorm: testCase.artistNorm,
      title: testCase.title,
      titleNorm: testCase.titleNorm,
    });
  });
}

test('removes surrounding curly quotes only when both sides are quotes', () => {
  // Matches upstream: the artist starts and ends with a quote-mark-ish char set
  // asymmetry, so only the title loses its quotes.
  assert.deepEqual(parseMediaFilename('“Weird Al” Yankovic - ‘Eat It’'), {
    artist: '“Weird Al” Yankovic',
    artistNorm: 'Weird Al Yankovic',
    title: 'Eat It',
    titleNorm: 'Eat It',
  });
  assert.equal(parseMediaFilename('Artist - |Title|')?.title, '|Title|');
});

test('returns null when there is no artist/title delimiter', () => {
  assert.equal(parseMediaFilename(''), null);
  assert.equal(parseMediaFilename('   '), null);
  assert.equal(parseMediaFilename('JustASongTitle'), null);
  assert.equal(parseMediaFilename('Artist only'), null);
});

test('returns null when the parsed artist or title is empty', () => {
  assert.equal(parseMediaFilename('Artist - '), null);
  assert.equal(parseMediaFilename(' - Song'), null);
  assert.equal(parseMediaFilename(' - '), null);
  assert.equal(parseMediaFilename('---'), null);
});

test('does not require a delimiter with spaces around it', () => {
  // A bare '-' is a valid delimiter; the longest match wins when both exist.
  assert.deepEqual(parseMediaFilename('Artist-Song'), {
    artist: 'Artist',
    artistNorm: 'Artist',
    title: 'Song',
    titleNorm: 'Song',
  });
});

test('keeps in-the-style-of artist on the right and is case-insensitive', () => {
  const parsed = parseMediaFilename('My Way In The Style Of Frank Sinatra');
  assert.deepEqual(parsed, {
    artist: 'Frank Sinatra',
    artistNorm: 'Frank Sinatra',
    title: 'My Way',
    titleNorm: 'My Way',
  });
});

test('a bare in-the-style-of filename without surrounding bracket removal still parses', () => {
  assert.deepEqual(parseMediaFilename('Song in the style of Artist'), {
    artist: 'Artist',
    artistNorm: 'Artist',
    title: 'Song',
    titleNorm: 'Song',
  });
});
