import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { deriveCollections, gamesInCollection } from '../../../shared/library/collections';
import type { IndexedGame } from '../../../shared/library/library-index';
import type { GameMetadata } from '../../../shared/library/model';
import { NotificationService } from '../ui/notification.service';
import { CollectionsService } from './collections.service';
import { LibraryService } from './library.service';
import { LibraryStore } from './library-store';

/**
 * Custom collections in the renderer (§22.7, task 25.2).
 *
 * The membership rules are pure and specced beside them. What this service owns
 * is the *write*, and it has two properties that are invisible from a type and
 * expensive to lose:
 *
 * **One batch, and only the games that change.** Adding forty games to a
 * collection is one `library:write-metadata-batch` — one index patch, one
 * gamelist pass (§8.6). Games already in the collection are filtered out before
 * the call, so a repeated batch writes nothing at all. Getting this wrong is not
 * a wrong answer, it is forty round trips and forty patches, which is the shape
 * of bug nobody notices until the library is large.
 *
 * **Every collection write is marked manual.** A collection is a deliberate
 * edit, so it rides `manualFields` (§8.1). Without that flag the next scrape
 * silently drops the user's collections — the exact class of data loss sprint S2
 * existed to stop.
 *
 * And one piece of state: renaming the collection the browser is *filtered by*
 * has to move the filter with it, or the grid is left showing an empty view of
 * a collection that no longer exists.
 */

class FakeNotify {
  readonly shown: { level: string; summary: string; detail?: string }[] = [];
  success = (summary: string, detail?: string): void => {
    this.shown.push({ level: 'success', summary, ...(detail === undefined ? {} : { detail }) });
  };
  info = (summary: string, detail?: string): void => {
    this.shown.push({ level: 'info', summary, ...(detail === undefined ? {} : { detail }) });
  };
  failure = (summary: string, detail?: string): void => {
    this.shown.push({ level: 'failure', summary, ...(detail === undefined ? {} : { detail }) });
  };
}

/** Records every batch the service asks for, and answers with the count. */
class FakeLibrary {
  readonly batches: {
    edits: readonly { game: IndexedGame; metadata: GameMetadata }[];
    options: { manual?: boolean };
  }[] = [];
  /** Set to `undefined` for the no-library-open answer the real service gives. */
  answers = true;

  saveMetadataBatch(
    edits: readonly { game: IndexedGame; metadata: GameMetadata }[],
    options: { manual?: boolean } = {},
  ): Promise<number | undefined> {
    this.batches.push({ edits, options });
    return Promise.resolve(this.answers ? edits.length : undefined);
  }
}

const game = (basename: string, collections?: string[]): IndexedGame =>
  ({
    system: 'gba',
    basename,
    romPath: `D:\\Emulators Stuff\\Roms\\gba\\${basename}.gba`,
    romSize: 1024,
    extension: '.gba',
    romMtimeMs: 1,
    media: {},
    mediaMtimeMs: {},
    scrapeState: 'none',
    metadata: collections === undefined ? {} : { collections },
  }) as unknown as IndexedGame;

describe('CollectionsService', () => {
  let notify: FakeNotify;
  let library: FakeLibrary;
  let games: ReturnType<typeof signal<IndexedGame[]>>;
  let active: ReturnType<typeof signal<string | undefined>>;
  let selected: (string | undefined)[];
  let collections: CollectionsService;

  beforeEach(() => {
    notify = new FakeNotify();
    library = new FakeLibrary();
    games = signal<IndexedGame[]>([]);
    active = signal<string | undefined>(undefined);
    selected = [];

    TestBed.configureTestingModule({
      providers: [
        { provide: NotificationService, useValue: notify },
        { provide: LibraryService, useValue: library },
        {
          provide: LibraryStore,
          useValue: {
            collections: () => deriveCollections(games()),
            activeCollection: active,
            gamesInCollection: (name: string) => gamesInCollection(games(), name),
            selectCollection: (name: string | undefined) => {
              selected.push(name);
              active.set(name);
            },
          },
        },
      ],
    });
    collections = TestBed.inject(CollectionsService);
  });

  // ── One write, and only what changed ───────────────────────────────────────

  describe('adding a selection', () => {
    it('writes every game in one batch, not one batch per game', async () => {
      const selection = [game('Golden Sun'), game('Advance Wars'), game('Metroid Fusion')];

      const written = await collections.add(selection, 'Beat these');

      expect(library.batches).toHaveLength(1);
      expect(library.batches[0]?.edits).toHaveLength(3);
      expect(written).toBe(3);
    });

    it('marks the write manual, so a re-scrape cannot drop it (§8.1)', async () => {
      await collections.add([game('Golden Sun')], 'Beat these');
      expect(library.batches[0]?.options).toEqual({ manual: true });
    });

    it('skips the games already in it, so a repeated batch costs nothing', async () => {
      const selection = [game('Golden Sun', ['Beat these']), game('Advance Wars')];

      const written = await collections.add(selection, 'Beat these');

      expect(written).toBe(1);
      expect(library.batches[0]?.edits.map((edit) => edit.game.basename)).toEqual(['Advance Wars']);
    });

    it('writes nothing at all when every game is already in it', async () => {
      const written = await collections.add([game('Golden Sun', ['Beat these'])], 'Beat these');

      expect(written).toBe(0);
      expect(library.batches).toHaveLength(0);
      // Nothing changed, so nothing is announced.
      expect(notify.shown).toHaveLength(0);
    });

    it('keeps the collections the game was already in', async () => {
      await collections.add([game('Golden Sun', ['Co-op night'])], 'Beat these');

      expect(library.batches[0]?.edits[0]?.metadata.collections).toEqual([
        'Co-op night',
        'Beat these',
      ]);
    });

    it('refuses a name that is only whitespace', async () => {
      expect(await collections.add([game('Golden Sun')], '   ')).toBe(0);
      expect(library.batches).toHaveLength(0);
    });

    it('refuses an empty selection', async () => {
      expect(await collections.add([], 'Beat these')).toBe(0);
      expect(library.batches).toHaveLength(0);
    });

    it('says how many games changed', async () => {
      await collections.add([game('Golden Sun'), game('Advance Wars')], 'Beat these');
      expect(notify.shown[0]).toMatchObject({
        summary: 'Added to “Beat these”',
        detail: '2 games',
      });
    });

    it('counts one game in the singular', async () => {
      await collections.add([game('Golden Sun')], 'Beat these');
      expect(notify.shown[0]?.detail).toBe('1 game');
    });
  });

  describe('removing a selection', () => {
    it('writes only the games actually in it, in one batch', async () => {
      const selection = [game('Golden Sun', ['Beat these']), game('Advance Wars')];

      const written = await collections.remove(selection, 'Beat these');

      expect(written).toBe(1);
      expect(library.batches).toHaveLength(1);
      expect(library.batches[0]?.edits[0]?.metadata.collections).toEqual([]);
    });

    it('is what a toggle does for a game that is in it', async () => {
      await collections.toggle(game('Golden Sun', ['Beat these']), 'Beat these');
      expect(library.batches[0]?.edits[0]?.metadata.collections).toEqual([]);
    });

    it('adds instead when the game is not in it', async () => {
      await collections.toggle(game('Golden Sun'), 'Beat these');
      expect(library.batches[0]?.edits[0]?.metadata.collections).toEqual(['Beat these']);
    });
  });

  // ── Renaming ───────────────────────────────────────────────────────────────

  describe('renaming a collection', () => {
    beforeEach(() => {
      games.set([game('Golden Sun', ['Beat these']), game('Advance Wars', ['Beat these'])]);
    });

    it('rewrites every member in one batch', async () => {
      const written = await collections.rename('Beat these', 'Finished');

      expect(written).toBe(2);
      expect(library.batches).toHaveLength(1);
      expect(library.batches[0]?.edits.map((edit) => edit.metadata.collections)).toEqual([
        ['Finished'],
        ['Finished'],
      ]);
    });

    it('moves the browser’s filter to the new name', async () => {
      active.set('Beat these');

      await collections.rename('Beat these', 'Finished');

      // Left behind, the grid shows an empty view of a collection that no
      // longer exists.
      expect(selected).toEqual(['Finished']);
    });

    it('leaves a filter on some other collection alone', async () => {
      active.set('Co-op night');

      await collections.rename('Beat these', 'Finished');

      expect(selected).toEqual([]);
      expect(collections.active()).toBe('Co-op night');
    });

    it('does nothing when the name has not really changed', async () => {
      expect(await collections.rename('Beat these', 'beat these')).toBe(0);
      expect(library.batches).toHaveLength(0);
    });

    it('does nothing for an unusable new name', async () => {
      expect(await collections.rename('Beat these', '  ')).toBe(0);
      expect(library.batches).toHaveLength(0);
    });

    it('announces nothing when no game was written', async () => {
      games.set([]);
      expect(await collections.rename('Beat these', 'Finished')).toBe(0);
      expect(notify.shown).toHaveLength(0);
    });
  });

  // ── Reading ────────────────────────────────────────────────────────────────

  describe('what the details pane reads', () => {
    it('matches a collection whatever the spelling', () => {
      const entry = game('Golden Sun', ['Beat These']);
      expect(collections.contains(entry, 'beat these')).toBe(true);
      expect(collections.contains(entry, 'Co-op night')).toBe(false);
    });

    it('says no for a game with nothing, and for no game at all', () => {
      expect(collections.contains(game('Golden Sun'), 'Beat these')).toBe(false);
      expect(collections.contains(undefined, 'Beat these')).toBe(false);
      expect(collections.namesFor(undefined)).toEqual([]);
    });

    it('lists the names as the user spelled them', () => {
      expect(collections.namesFor(game('Golden Sun', ['Beat These', 'Co-op night']))).toEqual([
        'Beat These',
        'Co-op night',
      ]);
    });

    it('derives the list from the games themselves', () => {
      games.set([game('Golden Sun', ['Beat these']), game('Advance Wars', ['Beat these'])]);

      expect(collections.all()).toEqual([
        { name: 'Beat these', key: 'beat these', gameCount: 2, systems: ['gba'] },
      ]);
      expect(collections.suggestions()).toEqual(['Beat these']);
    });

    it('loses the collection when the last game leaves it', () => {
      games.set([game('Golden Sun', ['Beat these'])]);
      expect(collections.all()).toHaveLength(1);

      games.set([game('Golden Sun')]);

      // There is no collections file — the games are the record.
      expect(collections.all()).toEqual([]);
    });

    it('summarises the active collection and its games', () => {
      games.set([game('Golden Sun', ['Beat these']), game('Advance Wars')]);
      active.set('Beat these');

      expect(collections.activeSummary()).toMatchObject({ name: 'Beat these', gameCount: 1 });
      expect(collections.activeGames().map((entry) => entry.basename)).toEqual(['Golden Sun']);
    });

    it('has no active summary or games with no filter set', () => {
      games.set([game('Golden Sun', ['Beat these'])]);

      expect(collections.activeSummary()).toBeUndefined();
      expect(collections.activeGames()).toEqual([]);
    });
  });

  describe('selecting a collection', () => {
    it('normalises the name before it becomes view state', () => {
      collections.select('  Beat   these  ');
      expect(selected).toEqual(['Beat these']);
    });

    it('clears the filter with no name', () => {
      collections.select(undefined);
      expect(selected).toEqual([undefined]);
    });
  });

  describe('summarising an arbitrary set', () => {
    it('rebuilds the derived list for a preview, without touching the store', () => {
      const preview = collections.summarise([
        game('Golden Sun', ['Beat these']),
        game('Advance Wars', ['Beat these', 'Co-op night']),
      ]);

      expect(preview.map((entry) => [entry.name, entry.gameCount])).toEqual([
        ['Beat these', 2],
        ['Co-op night', 1],
      ]);
      expect(library.batches).toHaveLength(0);
    });
  });

  describe('when the write itself could not run', () => {
    it('reports nothing written rather than a count it does not have', async () => {
      // `saveMetadataBatch` answers undefined with no library open — announcing
      // a success there would claim a write that never happened.
      library.answers = false;

      expect(await collections.add([game('Golden Sun')], 'Beat these')).toBe(0);
      expect(notify.shown).toHaveLength(0);
    });
  });
});
