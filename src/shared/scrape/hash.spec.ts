import type { IndexedGame, LibraryIndex } from '../library/library-index';
import { hashUpserts } from './hash';

/**
 * Recording CRCs at the end of a hashing pass (review, Low: `hash-task.ts`).
 * The pass takes minutes; the upsert used to be the snapshot taken when it
 * started, so anything written to those games in the meantime was reverted.
 */

function game(basename: string, over: Partial<IndexedGame> = {}): IndexedGame {
  return {
    system: 'gba',
    basename,
    romPath: `D:/lib/Roms/gba/${basename}.gba`,
    romSize: 100,
    extension: '.gba',
    romMtimeMs: 7,
    metadata: {},
    media: {},
    mediaMtimeMs: {},
    scrapeState: 'unscraped',
    ...over,
  };
}

/** `findGame` reads only `games`, which is all this needs to stand up. */
function indexOf(...games: IndexedGame[]): LibraryIndex {
  return { games: { gba: games } } as unknown as LibraryIndex;
}

const computed = (target: IndexedGame, crc32 = 'abcd1234') => ({
  system: target.system,
  romPath: target.romPath,
  romSize: target.romSize,
  romMtimeMs: target.romMtimeMs,
  crc32,
});

describe('hashUpserts', () => {
  it('patches only the hash onto the game as it is now', () => {
    const atStart = game('Golden Sun');
    // Scraped while the hasher ran.
    const now = game('Golden Sun', {
      metadata: { name: 'Golden Sun', desc: 'Isaac sets out.' },
      media: { covers: 'D:/lib/Data/gba/covers/Golden Sun.png' },
      scrapeState: 'scraped',
    });

    const [upsert] = hashUpserts(indexOf(now), [computed(atStart)]);

    expect(upsert?.hashes?.crc32).toBe('abcd1234');
    expect(upsert?.metadata.desc).toBe('Isaac sets out.');
    expect(upsert?.media.covers).toBeDefined();
    expect(upsert?.scrapeState).toBe('scraped');
  });

  it('does not bring back a game that left the index during the pass', () => {
    const removed = game('Deleted');
    expect(hashUpserts(indexOf(game('Other')), [computed(removed)])).toEqual([]);
  });

  it('drops a CRC taken over bytes that have since been replaced', () => {
    const atStart = game('Golden Sun');
    const rewritten = game('Golden Sun', { romSize: 200, romMtimeMs: 9 });
    expect(hashUpserts(indexOf(rewritten), [computed(atStart)])).toEqual([]);
  });

  it('keeps hashes the entry already had alongside the new CRC', () => {
    const current = game('Golden Sun', { hashes: { crc32: 'old', md5: 'm' } });
    const [upsert] = hashUpserts(indexOf(current), [computed(current, 'new')]);
    expect(upsert?.hashes).toEqual({ crc32: 'new', md5: 'm' });
  });
});
