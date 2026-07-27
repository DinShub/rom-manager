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
  readonly searching = signal(false);
  readonly applyingKey = signal<string | undefined>(undefined);
  readonly candidates = signal<readonly ScrapeCandidate[]>([]);

  keyOf(game: IndexedGame): string {
    return gameKey(game);
  }

  show(): void {
    this.activeKey.set(undefined);
    this.candidates.set([]);
    this.open.set(true);
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
    }
  }

  openRow(game: IndexedGame): void {
    this.activeKey.set(gameKey(game));
    this.term.set(cleanName(game.basename));
    this.candidates.set([]);
  }

  async search(game: IndexedGame): Promise<void> {
    if (this.term().trim() === '') {
      return;
    }
    this.searching.set(true);
    const outcome = await this.#scraper.search(game, this.term().trim());
    this.searching.set(false);
    this.candidates.set(outcome?.candidates ?? []);
  }

  async use(game: IndexedGame, candidate: ScrapeCandidate): Promise<void> {
    this.applyingKey.set(gameKey(game));
    await this.#scraper.apply(game, {
      mediaTypes: this.#preferences.scrapeMediaTypesFor(game.system),
      gameId: candidate.gameId,
    });
    this.applyingKey.set(undefined);
    // The apply patches the index; the game leaves the `unmatched` list on its own.
    this.activeKey.set(undefined);
    this.candidates.set([]);
  }
}

function cleanName(basename: string): string {
  return stemOf(basename)
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
