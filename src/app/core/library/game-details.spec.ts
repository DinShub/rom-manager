import type { IndexedGame } from '../../../shared/library/library-index';
import type { GameMetadata } from '../../../shared/library/model';
import {
  formatFileSize,
  formatReleaseDate,
  gameSubtitle,
  ratingStars,
  technicalRows,
} from './game-details';

function game(metadata: GameMetadata, overrides: Partial<IndexedGame> = {}): IndexedGame {
  return {
    system: 'gba',
    basename: 'Golden Sun (USA)',
    romPath: 'D:\\Roms\\gba\\Golden Sun (USA).gba',
    extension: '.gba',
    romSize: 8 * 1024 * 1024,
    romMtimeMs: 1000,
    media: {},
    mediaMtimeMs: {},
    metadata,
    scrapeState: 'scraped',
    ...overrides,
  };
}

describe('formatReleaseDate', () => {
  it('formats an ISO basic timestamp as a readable date', () => {
    // Locale-dependent wording, but the year and a month name must be present.
    const formatted = formatReleaseDate('20011101T000000');
    expect(formatted).toContain('2001');
    expect(formatted).toMatch(/nov/i);
  });

  it('handles a date-only legacy value', () => {
    expect(formatReleaseDate('19950101')).toContain('1995');
  });

  it('is undefined for junk rather than showing "Invalid Date"', () => {
    expect(formatReleaseDate(undefined)).toBeUndefined();
    expect(formatReleaseDate('')).toBeUndefined();
    expect(formatReleaseDate('notadate')).toBeUndefined();
    expect(formatReleaseDate('00000000T000000')).toBeUndefined();
  });
});

describe('ratingStars', () => {
  it('turns a 0..1 rating into whole and half stars out of five', () => {
    expect(ratingStars(1)).toEqual({ full: 5, half: false });
    expect(ratingStars(0.8)).toEqual({ full: 4, half: false });
    expect(ratingStars(0.7)).toEqual({ full: 3, half: true }); // 0.7 → 3.5 stars
    expect(ratingStars(0.5)).toEqual({ full: 2, half: true });
  });

  it('is undefined for no rating or zero', () => {
    expect(ratingStars(undefined)).toBeUndefined();
    expect(ratingStars(0)).toBeUndefined();
  });

  it('clamps a rating above one', () => {
    expect(ratingStars(2)).toEqual({ full: 5, half: false });
  });
});

describe('formatFileSize', () => {
  it('scales bytes to a sensible unit', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(8 * 1024 * 1024)).toBe('8.0 MB');
    expect(formatFileSize(1536)).toBe('1.5 KB');
  });
});

describe('gameSubtitle', () => {
  it('reads as genre · players — developer, year', () => {
    const subtitle = gameSubtitle(
      game({
        genre: 'RPG',
        players: '1',
        developer: 'Camelot',
        releasedate: '20011101T000000',
      }),
    );
    expect(subtitle).toBe('RPG · 1 player — Camelot, 2001');
  });

  it('pluralises players and drops empty parts', () => {
    expect(gameSubtitle(game({ players: '2' }))).toBe('2 players');
    expect(gameSubtitle(game({ developer: 'Nintendo' }))).toBe('Nintendo');
  });

  it('is undefined when there is nothing to say', () => {
    expect(gameSubtitle(game({}))).toBeUndefined();
  });
});

describe('technicalRows', () => {
  it('reports CRC32 as not computed until a hash pass runs', () => {
    const rows = technicalRows(game({}));
    const crc = rows.find((row) => row.label === 'CRC32');
    expect(crc?.value).toBe('Not computed');
  });

  it('shows an upper-case CRC32 once the index carries one', () => {
    const rows = technicalRows(game({}, { hashes: { crc32: 'a1b2c3d4' } }));
    expect(rows.find((row) => row.label === 'CRC32')?.value).toBe('A1B2C3D4');
  });

  it('labels the match state from the scrape state', () => {
    const rows = technicalRows(game({}, { scrapeState: 'unmatched' }));
    expect(rows.find((row) => row.label === 'Match')?.value).toBe('No match found');
  });
});
