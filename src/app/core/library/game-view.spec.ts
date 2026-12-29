import type { IndexedGame } from '../../../shared/library/library-index';
import type { GameMetadata, ScrapeState } from '../../../shared/library/model';
import type { MediaType } from '../../../shared/library/media';
import {
  displayNameOf,
  lastScrapedAt,
  matchesSearch,
  queryGames,
  releaseYearOf,
  searchTokens,
  sortNameOf,
} from './game-view';

interface GameOptions {
  readonly metadata?: GameMetadata;
  readonly media?: Partial<Record<MediaType, string>>;
  readonly mediaMtimeMs?: Partial<Record<MediaType, number>>;
  readonly scrapeState?: ScrapeState;
}

function game(basename: string, options: GameOptions = {}): IndexedGame {
  return {
    system: 'snes',
    basename,
    romPath: `D:\\Roms\\snes\\${basename}.sfc`,
    extension: '.sfc',
    romSize: 1024,
    romMtimeMs: 1000,
    media: options.media ?? {},
    mediaMtimeMs: options.mediaMtimeMs ?? {},
    metadata: options.metadata ?? {},
    scrapeState: options.scrapeState ?? 'unscraped',
  };
}

describe('displayNameOf / sortNameOf', () => {
  it('prefers the scraped name over the filename', () => {
    expect(displayNameOf(game('smw', { metadata: { name: 'Super Mario World' } }))).toBe(
      'Super Mario World',
    );
    expect(displayNameOf(game('Chrono Trigger (USA)'))).toBe('Chrono Trigger (USA)');
  });

  it('files under sortname when one is set', () => {
    const zelda = game('zelda', {
      metadata: { name: 'The Legend of Zelda', sortname: 'Legend of Zelda, The' },
    });
    expect(sortNameOf(zelda)).toBe('Legend of Zelda, The');
  });
});

describe('releaseYearOf', () => {
  it('reads the year off an ISO basic date', () => {
    expect(releaseYearOf(game('a', { metadata: { releasedate: '19950101T000000' } }))).toBe(1995);
  });

  it('is undefined when there is no usable date', () => {
    expect(releaseYearOf(game('a'))).toBeUndefined();
    expect(releaseYearOf(game('a', { metadata: { releasedate: '' } }))).toBeUndefined();
  });
});

describe('matchesSearch', () => {
  it('matches every token against name and filename, in any order', () => {
    const smw = game('Super Mario World (USA)', { metadata: { name: 'Super Mario World' } });
    expect(matchesSearch(smw, searchTokens('mario world'))).toBe(true);
    expect(matchesSearch(smw, searchTokens('world mario'))).toBe(true);
    expect(matchesSearch(smw, searchTokens('usa'))).toBe(true); // filename only
    expect(matchesSearch(smw, searchTokens('zelda'))).toBe(false);
  });

  it('matches everything on an empty search', () => {
    expect(matchesSearch(game('anything'), searchTokens('   '))).toBe(true);
  });

  it('ignores accents on either side, as the sort already does', () => {
    const pokemon = game('Pokemon - Edicion Rubi (Spain)', {
      metadata: { name: 'Pokémon Edición Rubí' },
    });
    expect(matchesSearch(pokemon, searchTokens('pokemon rubi'))).toBe(true);
    expect(matchesSearch(pokemon, searchTokens('POKÉMON'))).toBe(true);
    expect(matchesSearch(game('Pokémon Snap (USA)'), searchTokens('pokemon snap'))).toBe(true);
  });

  it('does not match a token across the name/file-name boundary', () => {
    const smw = game('smw', { metadata: { name: 'Super Mario World' } });
    // "world" ends the name and "smw" starts the file; joined, "worlds" would hit.
    expect(matchesSearch(smw, searchTokens('worldsmw'))).toBe(false);
  });
});

describe('lastScrapedAt', () => {
  it('is the newest media mtime the game has', () => {
    const g = game('a', { mediaMtimeMs: { covers: 100, screenshots: 500, marquees: 200 } });
    expect(lastScrapedAt(g)).toBe(500);
  });

  it('is zero for a game with no media', () => {
    expect(lastScrapedAt(game('a'))).toBe(0);
  });
});

describe('queryGames', () => {
  const games = [
    game('Zelda', {
      metadata: { name: 'Zelda', releasedate: '19911101T000000', favorite: true },
      media: { covers: 'z.png' },
      mediaMtimeMs: { covers: 300 },
      scrapeState: 'scraped',
    }),
    game('Mario', {
      metadata: { name: 'Mario', releasedate: '19901201T000000' },
      media: { covers: 'm.png' },
      mediaMtimeMs: { covers: 500 },
      scrapeState: 'scraped',
    }),
    game('Metroid', {
      metadata: { name: 'Metroid', hidden: true, kidgame: true },
      scrapeState: 'unscraped',
    }),
  ];

  const base = {
    search: '',
    filters: [] as const,
    sort: 'name' as const,
    artType: 'covers' as const,
  };

  it('sorts by name by default', () => {
    expect(queryGames(games, base).map(displayNameOf)).toEqual(['Mario', 'Metroid', 'Zelda']);
  });

  it('sorts by release date, newest first, undated last', () => {
    const sorted = queryGames(games, { ...base, sort: 'released' });
    // Zelda 1991 before Mario 1990; undated Metroid last.
    expect(sorted.map(displayNameOf)).toEqual(['Zelda', 'Mario', 'Metroid']);
  });

  it('sorts a date ES-DE could not parse with the undated games, not as the newest', () => {
    const broken = game('Broken', {
      metadata: { name: 'Broken', releasedate: 'not-a-date-time' },
    });
    const sorted = queryGames([...games, broken], { ...base, sort: 'released' });
    // As a raw string `not-a-date-time` beats every real date and lands first.
    expect(sorted.map(displayNameOf)).toEqual(['Zelda', 'Mario', 'Broken', 'Metroid']);
  });

  it('sorts recently-scraped by newest media', () => {
    const sorted = queryGames(games, { ...base, sort: 'scraped' });
    expect(sorted.map(displayNameOf)).toEqual(['Mario', 'Zelda', 'Metroid']);
  });

  it('sorts missing-art first', () => {
    const sorted = queryGames(games, { ...base, sort: 'missing-art' });
    expect(displayNameOf(sorted[0]!)).toBe('Metroid'); // the only one with no cover
  });

  it('filters to favorites', () => {
    expect(queryGames(games, { ...base, filters: ['favorite'] }).map(displayNameOf)).toEqual([
      'Zelda',
    ]);
  });

  it('filters to hidden', () => {
    expect(queryGames(games, { ...base, filters: ['hidden'] }).map(displayNameOf)).toEqual([
      'Metroid',
    ]);
  });

  it('filters to kids games from the flag (task 6.4)', () => {
    expect(queryGames(games, { ...base, filters: ['kidgame'] }).map(displayNameOf)).toEqual([
      'Metroid',
    ]);
  });

  it('filters to missing art for the chosen type', () => {
    expect(queryGames(games, { ...base, filters: ['missing-art'] }).map(displayNameOf)).toEqual([
      'Metroid',
    ]);
  });

  it('combines search and filters with AND', () => {
    const result = queryGames(games, { ...base, search: 'm', filters: ['unscraped'] });
    // "m" matches Mario and Metroid; unscraped keeps only Metroid.
    expect(result.map(displayNameOf)).toEqual(['Metroid']);
  });

  it('does not mutate the input list', () => {
    const input = [...games];
    queryGames(input, { ...base, sort: 'released' });
    expect(input.map(displayNameOf)).toEqual(['Zelda', 'Mario', 'Metroid']);
  });
});
