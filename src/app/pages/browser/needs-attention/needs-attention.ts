import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';

import { gameKey } from '../../../../shared/library/library-index';
import type { IndexedGame } from '../../../../shared/library/library-index';
import { stemOf } from '../../../../shared/library/paths';
import type { ScrapeCandidate } from '../../../../shared/scrape/scrape-flow';
import { IpcService } from '../../../core/ipc/ipc.service';
import { LibraryStore } from '../../../core/library/library-store';
import { ManualSearch } from '../../../core/scrape/manual-search';
import { ScraperService } from '../../../core/scrape/scraper.service';
import { ViewPreferencesService } from '../../../core/ui/view-preferences';

/**
 * The needs-attention view (task 7.18).
 *
 * Games the scraper could not match are flagged `unmatched` in the index (a
 * verdict a rescan preserves, §7.2); this lists them and lets the user search
 * ScreenScraper by hand and pick the right game. A successful pick clears the
 * verdict, so the row simply drops off the list — the computed re-evaluates from
 * the same store every other pane reads.
 */
@Component({
  selector: 'app-needs-attention',
  imports: [FormsModule, HlmButtonImports, HlmDialogImports, HlmInputImports, NgIcon],
  templateUrl: './needs-attention.html',
  styleUrl: './needs-attention.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NeedsAttention {
  readonly #store = inject(LibraryStore);
  readonly #scraper = inject(ScraperService);
  readonly #preferences = inject(ViewPreferencesService);

  readonly available = inject(IpcService).available;
  readonly configured = this.#scraper.configured;

  readonly unmatched = computed<readonly IndexedGame[]>(() =>
    this.#store
      .systems()
      .flatMap((system) => this.#store.gamesFor(system.key))
      .filter((game) => game.scrapeState === 'unmatched'),
  );
  readonly count = computed(() => this.unmatched().length);

  readonly open = signal(false);
  readonly activeKey = signal<string | undefined>(undefined);
  readonly term = signal('');
  /** Games whose pick is being written, so each row's **Use** knows its own state. */
  readonly #applying = signal<ReadonlySet<string>>(new Set());

  /** Answers land under the row they were asked for, or nowhere (H4). */
  readonly #search = new ManualSearch();
  readonly searching = this.#search.searching;
  readonly candidates = computed(() => this.#search.candidatesFor(this.activeKey()));

  keyOf(game: IndexedGame): string {
    return gameKey(game);
  }

  isApplying(game: IndexedGame): boolean {
    return this.#applying().has(gameKey(game));
  }

  show(): void {
    this.activeKey.set(undefined);
    this.#search.reset();
    this.open.set(true);
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
      this.activeKey.set(undefined);
      this.#search.reset();
    }
  }

  openRow(game: IndexedGame): void {
    this.activeKey.set(gameKey(game));
    this.term.set(cleanName(game.basename));
    // The last row's search, answered or not, belongs to the last row.
    this.#search.reset();
  }

  async search(game: IndexedGame): Promise<void> {
    const key = gameKey(game);
    const term = this.term().trim();
    if (term === '' || key !== this.activeKey()) {
      return;
    }
    await this.#search.run(key, () => this.#scraper.search(game, term));
  }

  async use(game: IndexedGame, candidate: ScrapeCandidate): Promise<void> {
    const key = gameKey(game);
    // Only an id this game's own search offered — never one found for another
    // row (H4) — and only once: a double click would scrape it twice.
    if (this.#applying().has(key) || !this.#search.offers(key, candidate.gameId)) {
      return;
    }
    this.#applying.update((keys) => new Set(keys).add(key));
    let applied: unknown;
    try {
      applied = await this.#scraper.apply(game, {
        mediaTypes: this.#preferences.scrapeMediaTypesFor(game.system),
        gameId: candidate.gameId,
      });
    } finally {
      this.#applying.update((keys) => {
        const next = new Set(keys);
        next.delete(key);
        return next;
      });
    }
    // The apply patches the index; the game leaves the `unmatched` list on its
    // own. The user may have opened another row meanwhile — that one stays.
    // A failed apply was reported; its results stay, so another can be tried.
    if (applied !== undefined && this.activeKey() === key) {
      this.activeKey.set(undefined);
      this.#search.reset();
    }
  }
}

function cleanName(basename: string): string {
  return stemOf(basename)
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
