import { matchGame } from './match';
import type { GameLookup } from './match';
import type { ScrapedGame, ScraperError } from './screenscraper';

const GAME: ScrapedGame = {
  gameId: '1',
  names: [{ region: 'us', text: 'Golden Sun' }],
  synopsis: [],
  releaseDates: [],
  genres: [],
  media: [],
};

const NOT_FOUND: ScraperError = { kind: 'not-found', message: 'no match', retryable: false };
const QUOTA: ScraperError = { kind: 'quota', message: 'quota spent', retryable: false };

describe('matchGame (§7.2, task 7.10)', () => {
  it('matches on the hash and never issues the filename query', async () => {
    const calls: string[] = [];
    const lookup: GameLookup = async (q) => {
      calls.push(q.crc !== undefined ? 'hash' : 'name');
      return { game: GAME };
    };
    const outcome = await matchGame({ systemId: 12, romName: 'g.gba', crc: 'abcd1234' }, lookup);
    expect(outcome).toMatchObject({ kind: 'matched', via: 'hash' });
    expect(calls).toEqual(['hash']);
  });

  it('falls back to the filename when the hash misses', async () => {
    const lookup: GameLookup = async (q) =>
      q.crc !== undefined ? { error: NOT_FOUND } : { game: GAME };
    const outcome = await matchGame({ systemId: 12, romName: 'g.gba', crc: 'abcd1234' }, lookup);
    expect(outcome).toMatchObject({ kind: 'matched', via: 'filename' });
  });

  it('reports unmatched only after both the hash and the filename miss', async () => {
    const lookup: GameLookup = async () => ({ error: NOT_FOUND });
    const outcome = await matchGame({ systemId: 12, romName: 'g.gba', crc: 'abcd1234' }, lookup);
    expect(outcome).toEqual({
      kind: 'unmatched',
      reason: 'No ScreenScraper match by hash or filename.',
    });
  });

  it('goes straight to the filename when there is no hash', async () => {
    const calls: string[] = [];
    const lookup: GameLookup = async (q) => {
      calls.push(q.crc !== undefined ? 'hash' : 'name');
      return { game: GAME };
    };
    const outcome = await matchGame({ systemId: 12, romName: 'g.gba' }, lookup);
    expect(outcome).toMatchObject({ kind: 'matched', via: 'filename' });
    expect(calls).toEqual(['name']);
  });

  it('short-circuits to error on a fatal failure rather than falling back', async () => {
    const calls: string[] = [];
    const lookup: GameLookup = async (q) => {
      calls.push(q.crc !== undefined ? 'hash' : 'name');
      return { error: QUOTA };
    };
    const outcome = await matchGame({ systemId: 12, romName: 'g.gba', crc: 'abcd' }, lookup);
    expect(outcome).toEqual({ kind: 'error', error: QUOTA });
    expect(calls).toEqual(['hash']); // never tried the filename
  });
});
