import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  output,
  viewChildren,
} from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';

import type { IndexedGame } from '../../../../shared/library/library-index';
import type { SystemEntry } from '../../../../shared/library/model';
import { CollectionsService } from '../../../core/library/collections.service';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';

/**
 * The left pane (§4.1, tasks 5.2, 5.3, 5.17).
 *
 * Only systems with at least one ROM reach here — the store's `systems()` is
 * already filtered (§4.1) — so this component just renders and selects. Each
 * row also carries a count of games that still need scraping, which is the
 * badge §4.1 asks for and the number that tells you where the work is.
 */
@Component({
  selector: 'app-system-list',
  imports: [HlmBadgeImports, NgIcon],
  templateUrl: './system-list.html',
  styleUrl: './system-list.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SystemList {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #collections = inject(CollectionsService);

  /** Arrow-right off the list hands focus to the grid (task 5.17). */
  readonly exitRight = output<void>();
  /** "Add to this system" — pre-resolves an import to this system (task 14.7). */
  readonly addToSystem = output<string>();

  readonly rowRefs = viewChildren<ElementRef<HTMLElement>>('row');

  readonly systems = this.#store.systems;

  /**
   * §22.7 (task 25.2): the collections, listed beside the systems. Selecting one
   * filters the grid; selecting a system clears it, because a game can be in any
   * number of collections and "both at once" would mean nothing in particular.
   */
  readonly collections = this.#collections.all;

  isActive(name: string): boolean {
    const active = this.#collections.active();
    return active !== undefined && active.toLowerCase() === name.toLowerCase();
  }

  selectCollection(name: string): void {
    this.#collections.select(this.isActive(name) ? undefined : name);
  }
  readonly selectedKey = this.#store.selectedSystemKey;
  readonly totalGames = this.#store.gameCount;

  /**
   * Unscraped counts per system, computed in one pass (task 5.3). A `partial`
   * game — art but no metadata, or the reverse — counts as needing attention,
   * because from the user's point of view it is not done.
   */
  readonly unscrapedByKey = computed(() => {
    const counts: Record<string, number> = {};
    for (const system of this.systems()) {
      counts[system.key] = this.#store
        .gamesFor(system.key)
        .reduce((total, game) => total + (needsScraping(game) ? 1 : 0), 0);
    }
    return counts;
  });

  unscrapedCount(system: SystemEntry): number {
    return this.unscrapedByKey()[system.key] ?? 0;
  }

  /** Called when focus crosses back into this pane from the grid (task 5.17). */
  focus(): void {
    const systems = this.systems();
    const selected = this.selectedKey();
    const index = Math.max(
      0,
      systems.findIndex((system) => system.key === selected),
    );
    this.rowRefs()[index]?.nativeElement.focus();
  }

  select(system: SystemEntry): void {
    // Picking a system clears a collection filter: a game may be in any number
    // of collections, so "this system *and* that collection" would mean nothing
    // in particular, and the grid must always show one clear thing.
    this.#collections.select(undefined);
    this.#store.selectSystem(system.key);
  }

  rescanSystem(system: SystemEntry, event: Event): void {
    event.stopPropagation();
    this.#library.rescanSystem(system.key);
  }

  addTo(system: SystemEntry, event: Event): void {
    event.stopPropagation();
    this.addToSystem.emit(system.key);
  }

  onKeydown(event: KeyboardEvent, index: number): void {
    // Keys pressed on the row's own buttons (add, rescan) are theirs: Enter
    // must press the button, not be swallowed as "go to the grid".
    if (event.target !== event.currentTarget) {
      return;
    }
    const systems = this.systems();
    const row = systems[index];
    if (event.key === ' ') {
      // A row reached with Tab is focused, not chosen; Space chooses it.
      event.preventDefault();
      if (row !== undefined) {
        this.select(row);
      }
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
      const system = systems[next];
      if (system !== undefined) {
        this.select(system);
        this.rowRefs()[next]?.nativeElement.focus();
      }
    } else if (event.key === 'ArrowRight' || event.key === 'Enter') {
      event.preventDefault();
      // Enter on a row reached with Tab opens *that* system, not the last one.
      if (event.key === 'Enter' && row !== undefined) {
        this.select(row);
      }
      this.exitRight.emit();
    }
  }
}

/** A game is "done" only when it is fully scraped; everything else is work. */
function needsScraping(game: IndexedGame): boolean {
  return game.scrapeState !== 'scraped';
}
