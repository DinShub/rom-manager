import { Injectable, computed, inject } from '@angular/core';

import {
  addToCollection,
  collectionKey,
  deriveCollections,
  normaliseCollectionName,
  removeFromCollection,
  sameCollection,
} from '../../../shared/library/collections';
import type { CollectionSummary } from '../../../shared/library/collections';
import type { GameMetadata } from '../../../shared/library/model';
import type { IndexedGame } from '../../../shared/library/library-index';
import { LibraryService } from './library.service';
import type { MetadataEdit } from './library.service';
import { LibraryStore } from './library-store';
import { NotificationService } from '../ui/notification.service';

/**
 * Custom collections in the renderer (§22.7, task 25.2).
 *
 * Thin, like every other feature service: the membership rules are pure
 * (`src/shared/library/collections.ts`), the list of collections is derived from
 * the held index, and every write goes through `library:write-metadata-batch`
 * (§8.6) — so adding a hundred games to a collection is **one** index patch, not
 * a hundred.
 *
 * There is no collections *file*: a collection exists exactly as long as some
 * game says it is in one, which is why removing the last game removes the
 * collection and why nothing here has to be kept in step with anything.
 */
@Injectable({ providedIn: 'root' })
export class CollectionsService {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);

  /** Every collection in the library, alphabetical, with its counts. */
  readonly all = this.#store.collections;

  /**
   * The collection the browser is filtered by. The signal lives in the store
   * beside the selected system, because it is the same kind of view state and
   * the grid reads it directly.
   */
  readonly active = this.#store.activeCollection;

  readonly activeSummary = computed<CollectionSummary | undefined>(() => {
    const name = this.active();
    return name === undefined
      ? undefined
      : this.all().find((entry) => sameCollection(entry.name, name));
  });

  /** The games in the active collection, across every system it draws from. */
  readonly activeGames = computed<readonly IndexedGame[]>(() => {
    const name = this.active();
    return name === undefined ? [] : this.#store.gamesInCollection(name);
  });

  /** Filters the browser to one collection, or clears the filter. */
  select(name: string | undefined): void {
    this.#store.selectCollection(name === undefined ? undefined : normaliseCollectionName(name));
  }

  /** True when this game is in that collection — the details pane's toggle state. */
  contains(game: Pick<IndexedGame, 'metadata'> | undefined, name: string): boolean {
    const key = collectionKey(name);
    return (game?.metadata.collections ?? []).some((entry) => collectionKey(entry) === key);
  }

  /**
   * Adds every game that is not already in the collection, in one write.
   * Returns how many changed — games already in it are not rewritten, so a
   * repeated batch costs nothing.
   */
  async add(games: readonly IndexedGame[], name: string): Promise<number> {
    return this.#apply(games, name, addToCollection, 'Added to');
  }

  /** Removes every game that is in the collection, in one write. */
  async remove(games: readonly IndexedGame[], name: string): Promise<number> {
    return this.#apply(games, name, removeFromCollection, 'Removed from');
  }

  /** Adds or removes one game — the details pane's per-collection toggle. */
  async toggle(game: IndexedGame, name: string): Promise<number> {
    return this.contains(game, name) ? this.remove([game], name) : this.add([game], name);
  }

  /**
   * Renames a collection everywhere it appears, in one write. The name is the
   * only identity a collection has, so this is what "rename" can mean.
   */
  async rename(from: string, to: string): Promise<number> {
    const target = normaliseCollectionName(to);
    if (target === undefined || sameCollection(from, target)) {
      return 0;
    }
    // Read before the write: its patch can land first, and the store drops a
    // filter on a collection that no longer exists.
    const following = sameCollection(this.active() ?? '', from);
    const rename = (metadata: GameMetadata): { collections: string[] } | undefined => {
      const without = removeFromCollection(metadata, from);
      // A game already in the target still has to leave the old collection.
      return addToCollection({ ...metadata, ...without }, target) ?? without;
    };
    const games = this.#store.gamesInCollection(from);
    const edits = games.flatMap((game) =>
      rename(game.metadata) === undefined
        ? []
        : [{ game, update: (current: GameMetadata) => ({ ...current, ...rename(current) }) }],
    );
    const written = await this.#write(edits);
    if (written > 0) {
      if (following) {
        this.select(target);
      }
      this.#notify.success(
        `Renamed to “${target}”`,
        `${written} ${written === 1 ? 'game' : 'games'}`,
      );
    }
    return written;
  }

  /** The names this game is in, as stored — for the details pane's chips. */
  namesFor(game: Pick<IndexedGame, 'metadata'> | undefined): readonly string[] {
    return game?.metadata.collections ?? [];
  }

  /** Every collection name, plus any this selection is already in. */
  readonly suggestions = computed(() => this.all().map((entry) => entry.name));

  async #apply(
    games: readonly IndexedGame[],
    name: string,
    edit: (
      metadata: GameMetadata | undefined,
      name: string,
    ) => { collections: string[] } | undefined,
    verb: string,
  ): Promise<number> {
    const target = normaliseCollectionName(name);
    if (target === undefined || games.length === 0) {
      return 0;
    }
    // Which games change is decided from what the user is looking at; the
    // change itself is applied to each game's metadata as it is when the write
    // runs, so adding a game to two collections in quick succession keeps both
    // rather than the second write rebuilding the list without the first (M3).
    const edits = games.flatMap((game) =>
      edit(game.metadata, target) === undefined
        ? []
        : [{ game, update: (current: GameMetadata) => ({ ...current, ...edit(current, target) }) }],
    );
    const written = await this.#write(edits);
    if (written > 0) {
      this.#notify.success(`${verb} “${target}”`, `${written} ${written === 1 ? 'game' : 'games'}`);
    }
    return written;
  }

  async #write(edits: readonly MetadataEdit[]): Promise<number> {
    if (edits.length === 0) {
      return 0;
    }
    // Collections are a deliberate edit, so they are marked manual like any
    // other hand-set field — a re-scrape must not quietly drop them (§8.1).
    return (await this.#library.saveMetadataBatch(edits, { manual: true })) ?? 0;
  }

  /** Rebuilds the derived list from an arbitrary set of games — for previews. */
  summarise(games: readonly IndexedGame[]): readonly CollectionSummary[] {
    return deriveCollections(games);
  }
}
