import { Injectable, computed, signal } from '@angular/core';

import {
  deriveCollections,
  gamesInCollection as collectionGames,
} from '../../../shared/library/collections';
import { applyDiff } from '../../../shared/library/diff';
import type { LibraryDiff } from '../../../shared/library/diff';
import { gameKey, patchIndex } from '../../../shared/library/library-index';
import type {
  GameRef,
  IndexPatch,
  IndexedGame,
  LibraryIndex,
} from '../../../shared/library/library-index';
import type { SystemEntry } from '../../../shared/library/model';

/**
 * The renderer's single source of truth (task 3.11).
 *
 * Everything the three panes will read comes from here, and everything here
 * comes from the persisted index — the UI never reads the filesystem (§5).
 * Updates arrive as diffs and are applied in place, so a background rescan
 * that changes nothing changes nothing on screen: no reload, no flicker, and
 * the user's selection survives (§5.4).
 */
@Injectable({ providedIn: 'root' })
export class LibraryStore {
  readonly #index = signal<LibraryIndex | undefined>(undefined);
  readonly #selectedSystem = signal<string | undefined>(undefined);
  readonly #selectedGame = signal<string | undefined>(undefined);
  readonly #selectedGames = signal<ReadonlySet<string>>(new Set<string>());
  readonly #stale = signal<ReadonlySet<string>>(new Set<string>());

  readonly index = this.#index.asReadonly();
  readonly loaded = computed(() => this.#index() !== undefined);
  readonly rootPath = computed(() => this.#index()?.rootPath);
  readonly revision = computed(() => this.#index()?.revision);
  readonly scannedAt = computed(() => this.#index()?.scannedAt);

  readonly systems = computed<readonly SystemEntry[]>(() => this.#index()?.systems ?? []);
  readonly gameCount = computed(() => this.#index()?.gameCount ?? 0);
  readonly emptySystems = computed(() => this.#index()?.emptySystems ?? []);
  readonly mediaOnlySystems = computed(() => this.#index()?.mediaOnlySystems ?? []);
  readonly orphanMedia = computed(() => this.#index()?.orphans.media ?? []);
  readonly orphanGamelistEntries = computed(() => this.#index()?.orphans.gamelistEntries ?? []);
  readonly warnings = computed(() => this.#index()?.warnings ?? []);
  /** The BIOS folder inventory (§10.5), or undefined until a BIOS scan has run. */
  readonly bios = computed(() => this.#index()?.bios);

  /**
   * The custom collections in this library (§22.7), derived from the games
   * themselves — there is no separate list to fall out of step, so a collection
   * exists exactly as long as a game says it is in one.
   */
  readonly collections = computed(() =>
    deriveCollections(Object.values(this.#index()?.games ?? {}).flat()),
  );

  /** The games in one collection, across every system it draws from (§22.7). */
  gamesInCollection(name: string): readonly IndexedGame[] {
    return collectionGames(Object.values(this.#index()?.games ?? {}).flat(), name);
  }

  /**
   * The collection the browser is filtered by — view state, like the selected
   * system, which is why it lives here rather than in `CollectionsService`.
   */
  readonly #activeCollection = signal<string | undefined>(undefined);
  readonly activeCollection = this.#activeCollection.asReadonly();

  selectCollection(name: string | undefined): void {
    this.#activeCollection.set(name);
    // The previously selected game may not be in the new view.
    this.#selectedGame.set(undefined);
    this.#selectedGames.set(new Set<string>());
  }

  readonly selectedSystemKey = this.#selectedSystem.asReadonly();
  readonly selectedSystem = computed(() =>
    this.systems().find((system) => system.key === this.#selectedSystem()),
  );
  /**
   * The centre pane's list (§4.2): the selected system's games, or — when a
   * collection is the active filter (§22.7) — that collection's games across
   * every system it draws from. One or the other, never both: a game may be in
   * any number of collections, so an intersection would mean nothing in
   * particular and the grid must always show one clear thing.
   */
  readonly games = computed<readonly IndexedGame[]>(() => {
    const collection = this.#activeCollection();
    if (collection !== undefined) {
      return this.gamesInCollection(collection);
    }
    const key = this.#selectedSystem();
    return key === undefined ? [] : this.gamesFor(key);
  });
  readonly selectedGame = computed(() => {
    const key = this.#selectedGame();
    return key === undefined ? undefined : this.games().find((game) => gameKey(game) === key);
  });

  /**
   * Multi-selection (task 5.11), which the batch actions of Phases 7 and 9 act
   * on. `selectedGame` remains the one the details pane shows: a selection of
   * forty games still has exactly one of them under the cursor.
   */
  readonly selectedGameKeys = this.#selectedGames.asReadonly();
  readonly selectedGames = computed<readonly IndexedGame[]>(() => {
    const keys = this.#selectedGames();
    return keys.size === 0 ? [] : this.games().filter((game) => keys.has(gameKey(game)));
  });
  readonly selectionCount = computed(() => this.#selectedGames().size);

  /** Games known to disagree with the disk, until a rescan settles it (§5.6). */
  readonly staleGames = this.#stale.asReadonly();

  gamesFor(systemKey: string): readonly IndexedGame[] {
    return this.#index()?.games[systemKey] ?? [];
  }

  isStale(game: IndexedGame | GameRef): boolean {
    return this.#stale().has(gameKey(game));
  }

  /** Adopts a whole index — a first load, or a fallback when a diff cannot apply. */
  setIndex(index: LibraryIndex | undefined): void {
    this.#index.set(index);
    this.#stale.set(new Set<string>());
    this.#reconcileSelection();
  }

  /**
   * Applies a rescan's patch (§5.4 step 3). Returns false when the diff was
   * built against a different revision — the caller should reload the index
   * rather than guess.
   */
  applyDiff(diff: LibraryDiff): boolean {
    const current = this.#index();
    if (current === undefined) {
      return false;
    }
    const next = applyDiff(current, diff);
    if (next === undefined) {
      return false;
    }

    this.#index.set(next);
    this.#reconcileSelection();
    return true;
  }

  /** Applies a change the app made itself, with no rescan involved (task 3.10). */
  patch(patch: IndexPatch, revision: string): void {
    const current = this.#index();
    if (current !== undefined) {
      this.#index.set(patchIndex(current, patch, revision));
      this.#reconcileSelection();
    }
  }

  /** Records that a file did not match its index entry (§5.6). */
  markStale(game: IndexedGame | GameRef): void {
    this.#stale.update((stale) => new Set(stale).add(gameKey(game)));
  }

  /**
   * A finished rescan is the authority on what is on disk, so it clears the
   * flags for everything it looked at — whether or not anything had changed.
   * `systemKeys` is the scope it ran with; omit it for a whole-library rescan.
   */
  clearStale(systemKeys?: readonly string[]): void {
    if (this.#stale().size === 0) {
      return;
    }
    if (systemKeys === undefined) {
      this.#stale.set(new Set<string>());
      return;
    }

    // A flag survives only if its game still exists *and* the rescan did not
    // cover it — anything the rescan deleted stops being anyone's problem.
    const scope = new Set(systemKeys.map((key) => key.toLowerCase()));
    const untouched = new Set<string>();
    for (const system of this.systems()) {
      if (!scope.has(system.key.toLowerCase())) {
        for (const game of this.gamesFor(system.key)) {
          untouched.add(gameKey(game));
        }
      }
    }
    this.#stale.update((stale) => new Set([...stale].filter((key) => untouched.has(key))));
  }

  selectSystem(systemKey: string | undefined): void {
    // Picking a system leaves a collection view (§22.7) — see `games` above.
    const leavingCollection = this.#activeCollection() !== undefined;
    if (leavingCollection) {
      this.#activeCollection.set(undefined);
    }
    if (systemKey !== this.#selectedSystem() || leavingCollection) {
      this.#selectedSystem.set(systemKey);
      this.#selectedGame.set(undefined);
      this.#selectedGames.set(new Set<string>());
    }
  }

  /** A plain click: this game alone, and the anchor for a later shift-click. */
  selectGame(game: IndexedGame | GameRef | undefined): void {
    if (game === undefined) {
      this.#selectedGame.set(undefined);
      this.#selectedGames.set(new Set<string>());
      return;
    }
    const key = gameKey(game);
    this.#selectedGame.set(key);
    this.#selectedGames.set(new Set([key]));
  }

  /** Ctrl-click: adds to or removes from the selection, and takes the focus. */
  toggleGame(game: IndexedGame | GameRef): void {
    const key = gameKey(game);
    const next = new Set(this.#selectedGames());
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    this.#selectedGames.set(next);
    // Removing the focused game leaves the pane showing whatever is still
    // selected, rather than details for something no longer in the selection.
    this.#selectedGame.set(next.has(key) ? key : [...next].at(-1));
  }

  /**
   * Shift-click and Ctrl+A: the caller supplies the games, because only the
   * grid knows what the current search and sort made contiguous.
   */
  selectGames(games: readonly (IndexedGame | GameRef)[], focused?: IndexedGame | GameRef): void {
    this.#selectedGames.set(new Set(games.map(gameKey)));
    const focus = focused ?? games.at(-1);
    this.#selectedGame.set(focus === undefined ? undefined : gameKey(focus));
  }

  isSelected(game: IndexedGame | GameRef): boolean {
    return this.#selectedGames().has(gameKey(game));
  }

  clear(): void {
    this.#index.set(undefined);
    // A collection filter is a view of *this* library; carried into the next
    // one it would show an empty grid under a name that library never had.
    this.#activeCollection.set(undefined);
    this.#selectedSystem.set(undefined);
    this.#selectedGame.set(undefined);
    this.#selectedGames.set(new Set<string>());
    this.#stale.set(new Set<string>());
  }

  /**
   * Selection is by key, so it survives every patch that leaves the entry in
   * place. When the entry itself is gone, the key goes with it rather than
   * lingering as a selection of nothing.
   */
  #reconcileSelection(): void {
    // A collection exists only while some game is in it (§22.7), so the last
    // game leaving it — or a whole new index — can take the filter's subject
    // away. Left set, the grid shows an empty view of nothing.
    const collection = this.#activeCollection();
    if (collection !== undefined && this.gamesInCollection(collection).length === 0) {
      this.#activeCollection.set(undefined);
      this.#selectedGame.set(undefined);
      this.#selectedGames.set(new Set<string>());
    }
    if (this.#selectedSystem() !== undefined && this.selectedSystem() === undefined) {
      this.#selectedSystem.set(undefined);
      this.#selectedGame.set(undefined);
      this.#selectedGames.set(new Set<string>());
      return;
    }
    if (this.#selectedGame() !== undefined && this.selectedGame() === undefined) {
      this.#selectedGame.set(undefined);
    }

    // A multi-selection loses only the entries that were actually removed —
    // a rescan that deletes one game of forty must not clear the other 39.
    const selected = this.#selectedGames();
    if (selected.size > 0) {
      const present = new Set(this.games().map(gameKey));
      if ([...selected].some((key) => !present.has(key))) {
        this.#selectedGames.set(new Set([...selected].filter((key) => present.has(key))));
      }
    }
  }
}
