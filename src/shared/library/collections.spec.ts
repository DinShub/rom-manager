import {
  addToCollection,
  deriveCollections,
  gamesInCollection,
  inCollection,
  normaliseCollectionName,
  normaliseCollections,
  parseCollections,
  removeFromCollection,
  sameCollection,
  serialiseCollections,
} from './collections';
import type { GameEntry } from './model';

describe('custom collections (§22.7, task 25.1)', () => {
  describe('the stored form', () => {
    it('round-trips a list of names', () => {
      const names = ['Beat these', 'Co-op night', 'Rainy Sunday'];
      expect(parseCollections(serialiseCollections(names))).toEqual(names);
    });

    it('round-trips a name containing a comma, rather than stripping it', () => {
      // The storage format is comma-separated, so the comma is escaped. Silently
      // mangling a name the user typed is the one behaviour this must not have.
      const names = ['Beat these, someday', 'Co-op night'];
      const stored = serialiseCollections(names);
      expect(stored).toBe('Beat these\\, someday,Co-op night');
      expect(parseCollections(stored)).toEqual(names);
    });

    it('round-trips a name containing a backslash', () => {
      const names = ['A\\B', 'C\\'];
      expect(parseCollections(serialiseCollections(names))).toEqual(names);
    });

    it('reads an empty or absent element as no collections', () => {
      expect(parseCollections(undefined)).toEqual([]);
      expect(parseCollections('')).toEqual([]);
      expect(parseCollections('   ')).toEqual([]);
      expect(serialiseCollections(undefined)).toBe('');
      expect(serialiseCollections([])).toBe('');
    });

    it('drops empty entries rather than inventing a nameless collection', () => {
      expect(parseCollections('Beat these,,  ,Co-op night')).toEqual(['Beat these', 'Co-op night']);
    });

    it('keeps a truncated escape as a character instead of losing it', () => {
      expect(parseCollections('Beat these\\')).toEqual(['Beat these\\']);
    });
  });

  describe('names', () => {
    it('trims, collapses whitespace and bounds the length', () => {
      expect(normaliseCollectionName('  Beat   these  ')).toBe('Beat these');
      expect(normaliseCollectionName('   ')).toBeUndefined();
      expect(normaliseCollectionName(42)).toBeUndefined();
      expect(normaliseCollectionName('x'.repeat(200))).toHaveLength(64);
    });

    it('folds duplicates case-insensitively, keeping the first spelling', () => {
      expect(normaliseCollections(['Beat These', 'beat these', 'BEAT THESE'])).toEqual([
        'Beat These',
      ]);
      expect(sameCollection('Beat These', ' beat these ')).toBe(true);
      expect(sameCollection('Beat these', 'Beat those')).toBe(false);
    });
  });

  describe('membership edits', () => {
    const metadata = { collections: ['Beat these'] };

    it('adds a game to a collection', () => {
      expect(addToCollection(metadata, 'Co-op night')).toEqual({
        collections: ['Beat these', 'Co-op night'],
      });
      expect(addToCollection(undefined, 'Co-op night')).toEqual({ collections: ['Co-op night'] });
    });

    it('returns nothing when the game is already in it — a batch skips no-ops', () => {
      expect(addToCollection(metadata, 'Beat these')).toBeUndefined();
      expect(addToCollection(metadata, 'BEAT THESE')).toBeUndefined();
      expect(addToCollection(metadata, '   ')).toBeUndefined();
    });

    it('removes a game, whatever the spelling', () => {
      expect(removeFromCollection(metadata, 'beat these')).toEqual({ collections: [] });
      expect(removeFromCollection(metadata, 'Co-op night')).toBeUndefined();
    });

    it('answers membership case-insensitively', () => {
      expect(inCollection(metadata, 'BEAT THESE')).toBe(true);
      expect(inCollection(metadata, 'Co-op night')).toBe(false);
      expect(inCollection(undefined, 'Beat these')).toBe(false);
    });
  });

  describe('derivation — the games are the only record', () => {
    const game = (system: string, basename: string, collections?: string[]): GameEntry =>
      ({
        system,
        basename,
        romPath: `D:\\Roms\\${system}\\${basename}.rom`,
        romSize: 1,
        media: {},
        scrapeState: 'unscraped',
        metadata: collections === undefined ? {} : { collections },
      }) as GameEntry;

    const games = [
      game('gba', 'Golden Sun', ['Beat these', 'Co-op night']),
      game('snes', 'Chrono Trigger', ['beat these']),
      game('gba', 'Metroid Fusion'),
    ];

    it('lists every collection with its count and systems', () => {
      expect(deriveCollections(games)).toEqual([
        { name: 'Beat these', key: 'beat these', gameCount: 2, systems: ['gba', 'snes'] },
        { name: 'Co-op night', key: 'co-op night', gameCount: 1, systems: ['gba'] },
      ]);
    });

    it('has no collections at all when no game claims one', () => {
      // A collection exists exactly as long as a game says it is in one — the
      // last game leaving takes it with them, and there is no orphan list.
      expect(deriveCollections([game('gba', 'Metroid Fusion')])).toEqual([]);
      expect(deriveCollections([])).toEqual([]);
    });

    it('finds a collection’s games across systems', () => {
      expect(gamesInCollection(games, 'BEAT THESE').map((entry) => entry.basename)).toEqual([
        'Golden Sun',
        'Chrono Trigger',
      ]);
      expect(gamesInCollection(games, 'nothing')).toEqual([]);
    });
  });
});
