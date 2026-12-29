import { TestBed } from '@angular/core/testing';

import { diffIndexes } from '../../../shared/library/diff';
import { mergeScan } from '../../../shared/library/library-index';
import type { IndexedGame, LibraryIndex } from '../../../shared/library/library-index';
import { scanLibrary } from '../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../shared/library/testing/fixture-library';
import { MemoryFs } from '../../../shared/library/testing/memory-fs';
import { LibraryStore } from './library-store';

async function indexOf(
  fs: MemoryFs,
  revision: string,
  previous?: LibraryIndex,
): Promise<LibraryIndex> {
  const scan = await scanLibrary(fs, {
    rootPath: FIXTURE_ROOT,
    now: () => new Date('2026-07-22T12:00:00.000Z'),
  });
  return mergeScan(previous, scan, { revision });
}

function game(store: LibraryStore, basename: string): IndexedGame {
  const found = store.games().find((entry) => entry.basename === basename);
  if (found === undefined) {
    throw new Error(`${basename} is not in the store`);
  }
  return found;
}

describe('LibraryStore', () => {
  let store: LibraryStore;
  let fs: MemoryFs;
  let index: LibraryIndex;

  beforeEach(async () => {
    TestBed.configureTestingModule({});
    store = TestBed.inject(LibraryStore);
    fs = createFixtureLibrary();
    index = await indexOf(fs, 'r1');
    store.setIndex(index);
  });

  it('exposes the index as the single source of truth for the panes', () => {
    expect(store.loaded()).toBe(true);
    expect(store.rootPath()).toBe(FIXTURE_ROOT);
    expect(store.revision()).toBe('r1');
    expect(store.systems()).toHaveLength(6);
    expect(store.gameCount()).toBe(10);
    expect(store.gamesFor('snes').map((entry) => entry.basename)).toEqual([
      'Chrono Trigger (USA)',
      'Super Mario World (USA)',
    ]);
    // Nothing is selected until something is, and the centre pane is empty.
    expect(store.games()).toEqual([]);
  });

  it('keeps the selection across a rescan that leaves it in place (§5.4)', async () => {
    store.selectSystem('gba');
    store.selectGame(game(store, 'Golden Sun (USA, Europe)'));

    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`, { size: 32, mtimeMs: 1 });
    const next = await indexOf(fs, 'r2', index);

    expect(store.applyDiff(diffIndexes(index, next))).toBe(true);
    expect(store.revision()).toBe('r2');
    expect(store.selectedSystem()?.key).toBe('gba');
    expect(store.selectedGame()?.basename).toBe('Golden Sun (USA, Europe)');
    expect(store.games().map((entry) => entry.basename)).toContain('Mother 3 (Japan)');
  });

  it('drops a selection whose game the rescan removed', async () => {
    store.selectSystem('gba');
    store.selectGame(game(store, 'Homebrew Demo'));

    fs.removeFile(`${FIXTURE_ROOT}/Roms/gba/Homebrew Demo.zip`);
    store.applyDiff(diffIndexes(index, await indexOf(fs, 'r2', index)));

    expect(store.selectedGame()).toBeUndefined();
    // The system it lived in is still perfectly good, so it stays selected.
    expect(store.selectedSystem()?.key).toBe('gba');
  });

  it('drops a selection whose system the rescan removed', async () => {
    store.selectSystem('snes');
    store.selectGame(game(store, 'Chrono Trigger (USA)'));

    for (const name of ['Super Mario World (USA).sfc', 'Chrono Trigger (USA).smc']) {
      fs.removeFile(`${FIXTURE_ROOT}/Roms/snes/${name}`);
    }
    store.applyDiff(diffIndexes(index, await indexOf(fs, 'r2', index)));

    expect(store.selectedSystemKey()).toBeUndefined();
    expect(store.selectedGame()).toBeUndefined();
  });

  it('refuses a diff built against a revision it does not hold', async () => {
    const diff = diffIndexes(index, await indexOf(fs, 'r2', index));
    store.setIndex({ ...index, revision: 'somewhere else' });

    expect(store.applyDiff(diff)).toBe(false);
    expect(store.revision()).toBe('somewhere else');
  });

  it('applies an app-initiated patch with no rescan (task 3.10)', () => {
    store.selectSystem('gba');
    const scraped: IndexedGame = {
      ...game(store, 'Advance Wars (USA)'),
      metadata: { name: 'Advance Wars' },
      scrapeState: 'scraped',
    };

    store.patch({ upsertGames: [scraped] }, 'r2');

    expect(store.revision()).toBe('r2');
    expect(game(store, 'Advance Wars (USA)').metadata).toEqual({ name: 'Advance Wars' });
    expect(store.gameCount()).toBe(10);
  });

  it('flags entries that disagreed with the disk until a rescan settles them', async () => {
    store.selectSystem('gba');
    const golden = game(store, 'Golden Sun (USA, Europe)');
    const chrono = store.gamesFor('snes')[0];

    store.markStale(golden);
    store.markStale(chrono!);
    expect(store.isStale(golden)).toBe(true);

    // A per-system rescan only settles the system it covered.
    store.clearStale(['gba']);
    expect(store.isStale(golden)).toBe(false);
    expect(store.isStale(chrono!)).toBe(true);

    store.clearStale();
    expect(store.staleGames().size).toBe(0);
  });

  it('forgets everything when the library is closed', () => {
    store.selectSystem('gba');
    store.clear();

    expect(store.loaded()).toBe(false);
    expect(store.systems()).toEqual([]);
    expect(store.selectedSystemKey()).toBeUndefined();
  });

  describe('the collection filter (§22.7)', () => {
    function inCollection(name: string): LibraryIndex {
      const games = Object.fromEntries(
        Object.entries(index.games).map(([system, list]) => [
          system,
          list.map((entry) =>
            entry.basename === 'Golden Sun (USA, Europe)'
              ? { ...entry, metadata: { ...entry.metadata, collections: [name] } }
              : entry,
          ),
        ]),
      );
      return { ...index, games };
    }

    it('is forgotten with the library, not carried into the next one', () => {
      store.setIndex(inCollection('Beat these'));
      store.selectCollection('Beat these');

      store.clear();
      // The next library happens to have a collection of the same name.
      store.setIndex(inCollection('Beat these'));

      expect(store.activeCollection()).toBeUndefined();
    });

    it('is dropped when the collection it names no longer exists', () => {
      store.setIndex(inCollection('Beat these'));
      store.selectCollection('Beat these');
      expect(store.games()).toHaveLength(1);

      // The last game left it: there is no such collection any more.
      store.setIndex(index);

      expect(store.activeCollection()).toBeUndefined();
    });

    it('survives a patch that leaves the collection in place', () => {
      store.setIndex(inCollection('Beat these'));
      store.selectCollection('Beat these');

      store.setIndex({ ...inCollection('Beat these'), revision: 'r2' });

      expect(store.activeCollection()).toBe('Beat these');
    });
  });

  describe('multi-selection (task 5.11)', () => {
    beforeEach(() => store.selectSystem('snes'));

    it('a plain selection is one game, and the focus', () => {
      const chrono = game(store, 'Chrono Trigger (USA)');
      store.selectGame(chrono);

      expect(store.selectionCount()).toBe(1);
      expect(store.selectedGames().map((g) => g.basename)).toEqual(['Chrono Trigger (USA)']);
      expect(store.selectedGame()?.basename).toBe('Chrono Trigger (USA)');
    });

    it('toggles a game into and out of the selection', () => {
      const chrono = game(store, 'Chrono Trigger (USA)');
      const mario = game(store, 'Super Mario World (USA)');
      store.selectGame(chrono);
      store.toggleGame(mario);

      expect(store.selectionCount()).toBe(2);
      expect(store.isSelected(mario)).toBe(true);

      store.toggleGame(mario);
      expect(store.selectionCount()).toBe(1);
      expect(store.isSelected(mario)).toBe(false);
      // The focus moved off the de-selected game onto what remains.
      expect(store.selectedGame()?.basename).toBe('Chrono Trigger (USA)');
    });

    it('selects a range and remembers which one is focused', () => {
      const games = store.games();
      store.selectGames(games, games[0]);

      expect(store.selectionCount()).toBe(games.length);
      expect(store.selectedGame()?.basename).toBe(games[0]!.basename);
    });

    it('a new system clears the multi-selection', () => {
      store.selectGames(store.games());
      expect(store.selectionCount()).toBeGreaterThan(0);

      store.selectSystem('gba');
      expect(store.selectionCount()).toBe(0);
    });

    it('keeps the rest of a multi-selection when a rescan removes one of them', async () => {
      store.selectSystem('gba');
      const games = store.games();
      store.selectGames(games);
      const before = store.selectionCount();

      fs.removeFile(`${FIXTURE_ROOT}/Roms/gba/Homebrew Demo.zip`);
      store.applyDiff(diffIndexes(index, await indexOf(fs, 'r2', index)));

      expect(store.selectionCount()).toBe(before - 1);
      expect(store.selectedGames().some((g) => g.basename === 'Homebrew Demo')).toBe(false);
    });
  });
});
