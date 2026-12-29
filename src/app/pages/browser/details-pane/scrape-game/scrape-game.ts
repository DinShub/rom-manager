import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCheckboxImports } from '@spartan-ng/helm/checkbox';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';
import { HlmToggleGroupImports } from '@spartan-ng/helm/toggle-group';
import { HlmTooltipImports } from '@spartan-ng/helm/tooltip';

import { gameKey } from '../../../../../shared/library/library-index';
import type { IndexedGame } from '../../../../../shared/library/library-index';
import { MEDIA_TYPES } from '../../../../../shared/library/media';
import type { MediaType } from '../../../../../shared/library/media';
import { stemOf } from '../../../../../shared/library/paths';
import type { ScrapeMode } from '../../../../../shared/scrape/scrape-merge';
import type { ScrapeMatchResult } from '../../../../../shared/scrape/scrape-flow';
import { LibraryStore } from '../../../../core/library/library-store';
import { ManualSearch } from '../../../../core/scrape/manual-search';
import { ScraperService } from '../../../../core/scrape/scraper.service';
import { HoldOpenWhile } from '../../../../core/ui/hold-open';
import { ViewPreferencesService } from '../../../../core/ui/view-preferences';

type Phase = 'loading' | 'matched' | 'unmatched' | 'unsupported' | 'error' | 'applying' | 'done';

/**
 * The single-game scrape flow (§7.4, tasks 7.16/7.18).
 *
 * It matches the selected game, shows exactly what ScreenScraper offers, lets the
 * user pick which media to download (remembered per system and globally, task
 * 7.12), and applies fill-gaps by default with an explicit overwrite (§7.5, task
 * 7.15). A miss drops into an inline manual search — the per-game half of the
 * needs-attention flow (7.18). The store updates itself from the index patch the
 * apply triggers, so nothing here has to reload.
 */
@Component({
  selector: 'app-scrape-game',
  imports: [
    FormsModule,
    NgIcon,
    HlmBadgeImports,
    HlmButtonImports,
    HlmCheckboxImports,
    HlmDialogImports,
    HlmInputImports,
    HlmToggleGroupImports,
    HlmTooltipImports,
    HoldOpenWhile,
  ],
  templateUrl: './scrape-game.html',
  styleUrl: './scrape-game.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScrapeGame {
  readonly #store = inject(LibraryStore);
  readonly #scraper = inject(ScraperService);
  readonly #preferences = inject(ViewPreferencesService);

  readonly game = this.#store.selectedGame;
  readonly configured = this.#scraper.configured;

  /** Whether the selected game's system can be scraped at all (7.3). */
  readonly canScrape = computed(() => {
    const game = this.game();
    const system = this.#store.systems().find((entry) => entry.key === game?.system);
    return system !== undefined && this.#scraper.canScrape(system);
  });

  readonly open = signal(false);
  readonly phase = signal<Phase>('loading');
  readonly match = signal<ScrapeMatchResult | undefined>(undefined);
  readonly selected = signal<readonly MediaType[]>([]);
  readonly mode = signal<ScrapeMode>('fill-gaps');
  readonly message = signal<string>('');

  readonly searchTerm = signal('');

  /**
   * The game this dialog was opened for. Every answer — the match, a search —
   * is checked against it before it is shown or written: one that arrives
   * after a close and reopen on another game is that other game's no longer
   * (H4).
   */
  readonly #subject = signal<string | undefined>(undefined);
  /** Bumped by every open and close, so a match still in flight knows it is stale. */
  #lookup = 0;
  readonly #search = new ManualSearch();
  readonly searching = this.#search.searching;
  readonly candidates = computed(() => this.#search.candidatesFor(this.#subject()));

  readonly result = signal<
    { filled: readonly string[]; downloaded: readonly MediaType[] } | undefined
  >(undefined);

  readonly modeOptions = [
    { label: 'Fill gaps', value: 'fill-gaps' as ScrapeMode },
    { label: 'Overwrite', value: 'overwrite' as ScrapeMode },
  ];

  /** The media offered by the match, or all types on the manual-search path. */
  readonly mediaChoices = computed<readonly MediaType[]>(() => {
    const offered = this.match()?.offered;
    return offered !== undefined && offered.length > 0 ? offered : MEDIA_TYPES;
  });

  readonly existing = computed(() => new Set(this.match()?.existingMedia ?? []));

  async show(): Promise<void> {
    const game = this.game();
    if (game === undefined) {
      return;
    }
    if (this.phase() === 'applying') {
      // A scrape still writing owns the dialog; reopening shows it.
      this.open.set(true);
      return;
    }
    const lookup = ++this.#lookup;
    this.#subject.set(gameKey(game));
    this.#search.reset();
    this.open.set(true);
    this.phase.set('loading');
    this.match.set(undefined);
    this.result.set(undefined);
    this.searchTerm.set(cleanName(game.basename));

    const outcome = await this.#scraper.match(game);
    if (lookup !== this.#lookup) {
      return; // closed, or reopened on another game, while this was asked
    }
    if (outcome === undefined) {
      this.phase.set('error');
      this.message.set('The lookup failed.');
      return;
    }
    this.match.set(outcome);
    this.message.set(outcome.message ?? '');
    this.#seedSelection(game, outcome);
    this.phase.set(outcome.outcome === 'matched' ? 'matched' : outcome.outcome);
  }

  /**
   * Closed — or asked to. While a scrape writes, the dialog is held open
   * (`holdOpenWhile`; a `disableClose` bound to the phase is read once, at
   * open, and so held nothing) and this refuses; otherwise whatever is still
   * in flight for this game is dropped with it.
   */
  onVisible(visible: boolean): void {
    if (!visible && this.phase() !== 'applying') {
      this.open.set(false);
      this.#lookup++;
      this.#search.reset();
    }
  }

  isSelected(type: MediaType): boolean {
    return this.selected().includes(type);
  }

  toggle(type: MediaType): void {
    this.selected.update((current) =>
      current.includes(type) ? current.filter((item) => item !== type) : [...current, type],
    );
  }

  async apply(gameId?: number): Promise<void> {
    const game = this.game();
    if (game === undefined || this.phase() === 'applying') {
      return;
    }
    const key = gameKey(game);
    if (key !== this.#subject()) {
      // The selection moved under the open dialog: what it shows is for
      // another game, so nothing here may be written to this one.
      this.phase.set('error');
      this.message.set('The selected game changed. Open Scrape again for this one.');
      return;
    }
    if (gameId !== undefined && !this.#search.offers(key, gameId)) {
      return; // an id that was not offered for this game (H4)
    }
    this.phase.set('applying');
    // Remember the selection for this system and as the new default (7.12).
    this.#preferences.setScrapeMediaTypes(game.system, this.selected());

    const outcome = await this.#scraper.apply(game, {
      mediaTypes: this.selected(),
      mode: this.mode(),
      ...(gameId === undefined ? {} : { gameId }),
    });
    if (outcome === undefined || !outcome.matched) {
      this.phase.set('error');
      this.message.set(outcome?.message ?? 'The scrape could not be applied.');
      return;
    }
    this.result.set({ filled: outcome.filledFields, downloaded: outcome.downloaded });
    this.phase.set('done');
  }

  async runSearch(): Promise<void> {
    const game = this.game();
    const term = this.searchTerm().trim();
    if (game === undefined || term === '' || gameKey(game) !== this.#subject()) {
      return;
    }
    // Refused while one is in flight (Enter is not stopped by the disabled
    // button), and dropped if the dialog closes before it answers.
    const outcome = await this.#search.run(gameKey(game), () => this.#scraper.search(game, term));
    if (outcome?.message !== undefined) {
      this.message.set(outcome.message);
    }
  }

  #seedSelection(game: IndexedGame, outcome: ScrapeMatchResult): void {
    const remembered = this.#preferences.scrapeMediaTypesFor(game.system);
    const offered = outcome.offered ?? [];
    const choices = offered.length > 0 ? offered : MEDIA_TYPES;
    // Pre-check the remembered set, limited to what is on offer; if none overlap
    // but the game does offer media, fall back to whatever it offers.
    const within = remembered.filter((type) => choices.includes(type));
    this.selected.set(within.length > 0 ? within : offered);
  }
}

/** Strips the region/version tags so a manual search starts from the plain title. */
function cleanName(basename: string): string {
  return stemOf(basename)
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
