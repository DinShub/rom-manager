import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmInputGroupImports } from '@spartan-ng/helm/input-group';
import { HlmSelectImports } from '@spartan-ng/helm/select';

import { gameKey } from '../../../../shared/library/library-index';
import type { IndexedGame } from '../../../../shared/library/library-index';
import { TILE_MEDIA_TYPES } from '../../../../shared/library/media';
import type { TileMediaType } from '../../../../shared/library/media';
import {
  GAME_FILTERS,
  GAME_FILTER_LABELS,
  GAME_SORTS,
  GAME_SORT_LABELS,
  queryGames,
} from '../../../core/library/game-view';
import type { GameFilter, GameSort } from '../../../core/library/game-view';
import { LibraryStore } from '../../../core/library/library-store';
import { ViewPreferencesService } from '../../../core/ui/view-preferences';
import { GameCard } from './game-card/game-card';
import { gridGeometry, moveIndex, scrollToIndex, visibleRange } from './grid-layout';
import type { GridMetrics } from './grid-layout';

/**
 * The centre pane (§4.2, tasks 5.4, 5.7–5.11, 5.16, 5.17).
 *
 * Only the rows on screen are in the DOM — see `grid-layout.ts` for why and for
 * the arithmetic. Everything else here is the toolbar and the selection model.
 */

/** Tile geometry. `tileHeight` must match the card's own height exactly. */
const GRID_METRICS: GridMetrics = { minTileWidth: 152, tileHeight: 226, gap: 14 };

/** Thumbnails are cut at 2× the tile so they stay sharp on a HiDPI display. */
const THUMBNAIL_SIZE = 320;

type MoveKey = Parameters<typeof moveIndex>[1];

const MOVE_KEYS: Readonly<Record<string, MoveKey>> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
  Home: 'home',
  End: 'end',
  PageUp: 'page-up',
  PageDown: 'page-down',
};

@Component({
  selector: 'app-game-grid',
  imports: [
    FormsModule,
    GameCard,
    HlmButtonImports,
    HlmInputGroupImports,
    HlmSelectImports,
    NgIcon,
  ],
  templateUrl: './game-grid.html',
  styleUrl: './game-grid.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GameGrid {
  readonly #store = inject(LibraryStore);
  readonly #preferences = inject(ViewPreferencesService);

  /** Arrow-left off the first column, and Enter, hand focus to the neighbours. */
  readonly exitLeft = output<void>();
  readonly openDetails = output<void>();

  readonly scrollRef = viewChild.required<ElementRef<HTMLElement>>('scroll');
  readonly searchRef = viewChild<ElementRef<HTMLInputElement>>('searchInput');

  readonly search = signal('');
  /**
   * The game under the keyboard cursor, by key rather than by position: a
   * search, filter, sort or library patch reorders the list, and an index kept
   * across that pointed at whichever game moved into its slot — so Space
   * toggled, and Enter opened, a game the user never moved to. A focused game
   * the list no longer shows has no position (-1) until it comes back.
   */
  readonly #focusedKey = signal<string | undefined>(undefined);
  readonly focusedIndex = computed(() => this.#indexOf(this.#focusedKey()));

  readonly #viewportWidth = signal(0);
  readonly #viewportHeight = signal(0);
  readonly #scrollTop = signal(0);
  /**
   * Where a shift-click measures from — by key, for the same reason as the
   * cursor. Not a signal: nothing renders from it.
   */
  #anchorKey: string | undefined;
  /** Per system, so switching back to a console returns to where you were (3.6). */
  readonly #scrollBySystem = new Map<string, number>();

  readonly system = this.#store.selectedSystem;
  readonly systemKey = this.#store.selectedSystemKey;
  /**
   * The active collection, when one is the filter (§22.7).
   *
   * The grid's empty states used to ask `system()` alone, so picking a
   * collection with no system selected — which is the ordinary way to use one —
   * answered "Pick a system on the left", the one thing the user had just
   * decided not to do. What the empty state has to describe is the active
   * *scope*, and the scope is one of these two.
   */
  readonly collection = this.#store.activeCollection;
  readonly selectionCount = this.#store.selectionCount;

  readonly artType = computed(() => this.#preferences.artTypeFor(this.systemKey()));
  readonly sort = this.#preferences.sort;
  readonly filters = this.#preferences.filters;
  readonly filtered = computed(() => this.search() !== '' || this.filters().length > 0);

  readonly allGames = this.#store.games;
  /** Search → filter → sort. Pure, and tested as such (`game-view.spec.ts`). */
  readonly games = computed(() =>
    queryGames(this.allGames(), {
      search: this.search(),
      filters: this.filters(),
      sort: this.sort(),
      artType: this.artType(),
    }),
  );

  readonly geometry = computed(() =>
    gridGeometry(this.#viewportWidth(), this.games().length, GRID_METRICS),
  );
  readonly range = computed(() =>
    visibleRange(this.#scrollTop(), this.#viewportHeight(), this.games().length, this.geometry()),
  );

  /** The rows that exist right now, each carrying its games' absolute indexes. */
  readonly rows = computed(() => {
    const games = this.games();
    const { columns } = this.geometry();
    const { firstRow, lastRow } = this.range();

    const rows: { index: number; games: { game: IndexedGame; index: number }[] }[] = [];
    for (let row = firstRow; row < lastRow; row++) {
      const start = row * columns;
      if (start >= games.length) {
        break;
      }
      rows.push({
        index: row,
        games: games
          .slice(start, start + columns)
          .map((game, offset) => ({ game, index: start + offset })),
      });
    }
    return rows;
  });

  readonly tileHeight = GRID_METRICS.tileHeight;
  readonly gap = GRID_METRICS.gap;
  readonly thumbnailSize = THUMBNAIL_SIZE;

  readonly artOptions = TILE_MEDIA_TYPES.map((type) => ({ label: labelFor(type), value: type }));
  readonly sortOptions = GAME_SORTS.map((sort) => ({ label: GAME_SORT_LABELS[sort], value: sort }));
  readonly filterOptions = GAME_FILTERS.map((filter) => ({
    label: GAME_FILTER_LABELS[filter],
    value: filter,
  }));

  constructor() {
    const destroyRef = inject(DestroyRef);

    afterNextRender(() => {
      const element = this.scrollRef().nativeElement;
      // The column count follows the pane's width, so a resize is a re-layout.
      const observer = new ResizeObserver(([entry]) => {
        if (entry !== undefined) {
          this.#viewportWidth.set(entry.contentRect.width);
          this.#viewportHeight.set(entry.contentRect.height);
        }
      });
      observer.observe(element);
      destroyRef.onDestroy(() => observer.disconnect());
    });

    // A new system starts at the top unless this one has been visited before.
    effect(() => {
      const key = this.systemKey();
      this.search.set('');
      this.#focusedKey.set(undefined);
      this.#anchorKey = undefined;
      queueMicrotask(() => {
        const element = this.scrollRef().nativeElement;
        const remembered = key === undefined ? 0 : (this.#scrollBySystem.get(key) ?? 0);
        element.scrollTop = remembered;
        this.#scrollTop.set(remembered);
      });
    });
  }

  /** Called by the shell when keyboard navigation moves into this pane. */
  focus(): void {
    this.scrollRef().nativeElement.focus();
    if (this.focusedIndex() < 0 && this.games().length > 0) {
      this.#moveTo(0, false);
    }
  }

  focusSearch(): void {
    this.searchRef()?.nativeElement.focus();
  }

  onScroll(): void {
    const element = this.scrollRef().nativeElement;
    this.#scrollTop.set(element.scrollTop);
    const key = this.systemKey();
    if (key !== undefined) {
      this.#scrollBySystem.set(key, element.scrollTop);
    }
  }

  isSelected(game: IndexedGame): boolean {
    return this.#store.isSelected(game);
  }

  isStale(game: IndexedGame): boolean {
    return this.#store.isStale(game);
  }

  setArtType(type: TileMediaType): void {
    this.#preferences.setArtType(this.systemKey(), type);
  }

  setSort(sort: GameSort): void {
    this.#preferences.setSort(sort);
  }

  toggleFilter(filter: GameFilter): void {
    this.#preferences.toggleFilter(filter);
  }

  isFilterActive(filter: GameFilter): boolean {
    return this.filters().includes(filter);
  }

  clearQuery(): void {
    this.search.set('');
    this.#preferences.clearFilters();
  }

  /** Plain click selects; ctrl adds; shift extends from the last plain click. */
  onCardClick(index: number, event: MouseEvent): void {
    const games = this.games();
    const game = games[index];
    if (game === undefined) {
      return;
    }

    const anchor = this.#indexOf(this.#anchorKey);
    if (event.shiftKey && anchor >= 0) {
      this.#selectRange(anchor, index);
    } else if (event.ctrlKey || event.metaKey) {
      this.#store.toggleGame(game);
      this.#anchorKey = gameKey(game);
    } else {
      this.#store.selectGame(game);
      this.#anchorKey = gameKey(game);
    }
    this.#focusedKey.set(gameKey(game));
  }

  onKeydown(event: KeyboardEvent): void {
    const games = this.games();

    if (event.key === 'a' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.#store.selectGames(games);
      const [first, last] = [games.at(0), games.at(-1)];
      this.#focusedKey.set(last === undefined ? undefined : gameKey(last));
      this.#anchorKey = first === undefined ? undefined : gameKey(first);
      return;
    }

    const move = MOVE_KEYS[event.key];
    if (move !== undefined) {
      if (games.length === 0) {
        return;
      }
      // Off the left edge is a request for the pane to the left, not a no-op.
      if (move === 'left' && this.focusedIndex() % this.geometry().columns === 0) {
        event.preventDefault();
        this.exitLeft.emit();
        return;
      }
      event.preventDefault();
      this.#moveTo(
        moveIndex(this.focusedIndex(), move, games.length, this.geometry(), this.#viewportHeight()),
        event.shiftKey,
      );
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      this.openDetails.emit();
      return;
    }
    if (event.key === ' ') {
      const game = games[this.focusedIndex()];
      if (game !== undefined) {
        event.preventDefault();
        this.#store.toggleGame(game);
      }
      return;
    }
    if (event.key === 'Escape' && this.filtered()) {
      event.preventDefault();
      this.clearQuery();
    }
  }

  #moveTo(index: number, extend: boolean): void {
    const games = this.games();
    const game = games[index];
    if (game === undefined) {
      return;
    }

    this.#focusedKey.set(gameKey(game));
    const anchor = this.#indexOf(this.#anchorKey);
    if (extend && anchor >= 0) {
      this.#selectRange(anchor, index);
    } else {
      this.#store.selectGame(game);
      this.#anchorKey = gameKey(game);
    }

    const element = this.scrollRef().nativeElement;
    const target = scrollToIndex(index, element.scrollTop, element.clientHeight, this.geometry());
    if (target !== undefined) {
      element.scrollTop = target;
      this.#scrollTop.set(target);
    }
  }

  /** Where `key` sits in the list as it is now; -1 if it is not shown. */
  #indexOf(key: string | undefined): number {
    return key === undefined ? -1 : this.games().findIndex((game) => gameKey(game) === key);
  }

  #selectRange(from: number, to: number): void {
    const games = this.games();
    const [start, end] = from <= to ? [from, to] : [to, from];
    this.#store.selectGames(games.slice(start, end + 1), games[to]);
  }
}

/** `3dboxes` → `3D boxes`; the rest read well enough with a capital. */
function labelFor(type: TileMediaType): string {
  return type === '3dboxes' ? '3D boxes' : type.charAt(0).toUpperCase() + type.slice(1);
}
