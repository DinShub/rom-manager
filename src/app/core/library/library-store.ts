import { Injectable, computed, signal } from '@angular/core';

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
  readonly warnings = computed(() => this.#index()?.warnings ?? []);

  readonly selectedSystemKey = this.#selectedSystem.asReadonly();
  readonly selectedSystem = computed(() =>
    this.systems().find((system) => system.key === this.#selectedSystem()),
  );
  /** The games of the selected system — the centre pane's list (§4.2). */
  readonly games = computed<readonly IndexedGame[]>(() => {
    const key = this.#selectedSystem();
    return key === undefined ? [] : this.gamesFor(key);
  });
  readonly selectedGame = computed(() => {
    const key = this.#selectedGame();
    return key === undefined ? undefined : this.games().find((game) => gameKey(game) === key);
  });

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
    if (systemKey !== this.#selectedSystem()) {
      this.#selectedSystem.set(systemKey);
      this.#selectedGame.set(undefined);
    }
  }

  selectGame(game: IndexedGame | GameRef | undefined): void {
    this.#selectedGame.set(game === undefined ? undefined : gameKey(game));
  }

  clear(): void {
    this.#index.set(undefined);
    this.#selectedSystem.set(undefined);
    this.#selectedGame.set(undefined);
    this.#stale.set(new Set<string>());
  }

  /**
   * Selection is by key, so it survives every patch that leaves the entry in
   * place. When the entry itself is gone, the key goes with it rather than
   * lingering as a selection of nothing.
   */
  #reconcileSelection(): void {
    if (this.#selectedSystem() !== undefined && this.selectedSystem() === undefined) {
      this.#selectedSystem.set(undefined);
      this.#selectedGame.set(undefined);
      return;
    }
    if (this.#selectedGame() !== undefined && this.selectedGame() === undefined) {
      this.#selectedGame.set(undefined);
    }
  }
}
