import { parseCollectionMetadata, type SongRecord } from '../src/archive.js';
import { ArchiveCatalog } from '../src/catalog.js';
import type { Config } from '../src/config.js';
import type { Logger } from '../src/logger.js';

export const FIXTURE_IDENTIFIER = 'FixtureKaraokeCollection';
export const FIXTURE_SECOND_IDENTIFIER = 'FixtureKaraokeCollectionTwo';

const MD5_A = 'a'.repeat(32);
const MD5_B = 'b'.repeat(32);
const MD5_C = 'c'.repeat(32);
const MD5_D = 'd'.repeat(32);
const MD5_E = 'e'.repeat(32);

/**
 * A miniature archive.org metadata document that covers the cases the provider must handle:
 * a clean pair, a nested path, uppercase extensions, a song without an artist delimiter, files
 * without a partner, and non-audio derivatives.
 */
export const FIXTURE_METADATA: Record<string, unknown> = {
  metadata: {
    identifier: FIXTURE_IDENTIFIER,
    title: 'Fixture Karaoke Collection',
  },
  files: [
    { name: 'Rick Astley - Never Gonna Give You Up [HM Karaoke].mp3', source: 'original', size: 300, md5: MD5_A },
    { name: 'Rick Astley - Never Gonna Give You Up [HM Karaoke].cdg', source: 'original', size: 100, md5: MD5_B },
    { name: 'Rick Astley - Never Gonna Give You Up [HM Karaoke].png', source: 'derivative', size: 12 },
    { name: 'Rick Astley - Never Gonna Give You Up [HM Karaoke]_spectrogram.png', source: 'derivative', size: 24 },

    { name: 'Rick Astley - Together Forever [HM Karaoke].mp3', source: 'original', size: 200, md5: MD5_C },
    { name: 'Rick Astley - Together Forever [HM Karaoke].cdg', source: 'original', size: 80, md5: MD5_D },

    { name: 'AC DC - Back in Black (Karaoke Version).mp3', source: 'original', size: 250 },
    { name: 'AC DC - Back in Black (Karaoke Version).cdg', source: 'original', size: 90 },

    { name: 'Björk - Jóga [Karaoke].mp3', source: 'original', size: 220 },
    { name: 'Björk - Jóga [Karaoke].cdg', source: 'original', size: 70 },

    { name: 'Sub Dir/Nested Artist - Nested Title [HM Karaoke].MP3', source: 'original', size: 180 },
    { name: 'Sub Dir/Nested Artist - Nested Title [HM Karaoke].CDG', source: 'original', size: 60 },

    // No partner: neither can be played as MP3+G.
    { name: 'Only Audio - Missing Lyrics.mp3', source: 'original', size: 100 },
    { name: 'Only Lyrics - Missing Audio.cdg', source: 'original', size: 40 },

    // Not a playable pair.
    { name: 'Word - Song [HM Karaoke].zip', source: 'original', size: 500 },
    { name: 'Artist - Title.afpk', source: 'derivative', size: 10 },
  ],
};

export const FIXTURE_SONG_COUNT = 5;

export function fixtureRecords(identifier = FIXTURE_IDENTIFIER): SongRecord[] {
  return parseCollectionMetadata(FIXTURE_METADATA, identifier);
}

export interface FixtureCatalogOptions {
  fetcher?: (identifier: string) => Promise<SongRecord[]>;
  now?: () => number;
  logger?: Logger;
  sourceName?: string;
}

export function fixtureCatalog(config: Config, options: FixtureCatalogOptions = {}): ArchiveCatalog {
  const defaultFetcher = async (identifier: string): Promise<SongRecord[]> => fixtureRecords(identifier);

  return new ArchiveCatalog(config, {
    fetcher: options.fetcher ?? defaultFetcher,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.sourceName === undefined ? {} : { sourceName: options.sourceName }),
  });
}
