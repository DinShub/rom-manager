import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCheckboxImports } from '@spartan-ng/helm/checkbox';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmProgressImports } from '@spartan-ng/helm/progress';
import { HlmToggleGroupImports } from '@spartan-ng/helm/toggle-group';

import type { LibraryScrapeResult } from '../../../../shared/ipc/tasks';
import type { GameRef, IndexedGame } from '../../../../shared/library/library-index';
import { MEDIA_TYPES } from '../../../../shared/library/media';
import type { MediaType } from '../../../../shared/library/media';
import type { ScrapeMode } from '../../../../shared/scrape/scrape-merge';
import { IpcService } from '../../../core/ipc/ipc.service';
import type { TaskRun } from '../../../core/ipc/task.service';
import { LibraryStore } from '../../../core/library/library-store';
import { ScraperService } from '../../../core/scrape/scraper.service';
import { NotificationService } from '../../../core/ui/notification.service';
import { ViewPreferencesService } from '../../../core/ui/view-preferences';

type Scope = 'selected' | 'system' | 'library';

/**
 * The batch scrape (§7.6, task 7.17).
 *
 * A self-contained feature dialog like the export wizard, and it borrows its
 * task-progress shape: pick a scope and a media preset (remembered per system
 * and globally, 7.12), start a cancellable `library:scrape` task, and watch the
 * per-game progress stream to an end-of-run summary — scraped / skipped /
 * unmatched / failed (§7.6). The unmatched games are left flagged in the index
 * for the needs-attention view (7.18).
 */
@Component({
  selector: 'app-scrape-batch',
  imports: [
    FormsModule,
    NgIcon,
    HlmButtonImports,
    HlmCheckboxImports,
    HlmDialogImports,
    HlmProgressImports,
    HlmToggleGroupImports,
  ],
  templateUrl: './scrape-batch.html',
  styleUrl: './scrape-batch.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScrapeBatch {
  readonly #store = inject(LibraryStore);
  readonly #scraper = inject(ScraperService);
  readonly #preferences = inject(ViewPreferencesService);
  readonly #notify = inject(NotificationService);

  readonly available = inject(IpcService).available;
  readonly configured = this.#scraper.configured;

  readonly open = signal(false);
  readonly scope = signal<Scope>('library');
  readonly selected = signal<readonly MediaType[]>([]);
  readonly mode = signal<ScrapeMode>('fill-gaps');
  readonly run = signal<TaskRun | undefined>(undefined);

  readonly mediaChoices = MEDIA_TYPES;
  readonly modeOptions = [
    { label: 'Fill gaps', value: 'fill-gaps' as ScrapeMode },
    { label: 'Overwrite', value: 'overwrite' as ScrapeMode },
  ];

  readonly selectionCount = this.#store.selectionCount;
  readonly selectedSystem = this.#store.selectedSystem;

  readonly scopeOptions = computed(() => {
    const options: { label: string; value: Scope }[] = [];
    if (this.selectionCount() > 0) {
      options.push({ label: `Selected (${this.selectionCount()})`, value: 'selected' });
    }
    const system = this.selectedSystem();
    if (system !== undefined) {
      options.push({ label: system.displayName, value: 'system' });
    }
    options.push({ label: 'Whole library', value: 'library' });
    return options;
  });

  readonly scopeGames = computed<readonly IndexedGame[]>(() => {
    switch (this.scope()) {
      case 'selected':
        return this.#store.selectedGames();
      case 'system': {
        const key = this.#store.selectedSystemKey();
        return key === undefined ? [] : this.#store.gamesFor(key);
      }
      default:
        return this.#store.systems().flatMap((system) => this.#store.gamesFor(system.key));
    }
  });
  readonly scopeCount = computed(() => this.scopeGames().length);

  // --- task view state (mirrors the export wizard) --------------------------
  readonly status = computed(() => this.run()?.status());
  readonly running = computed(() => {
    const status = this.status();
    return status === 'starting' || status === 'running';
  });
  readonly percent = computed(() => this.run()?.percent());
  readonly progressMessage = computed(() => this.run()?.progress()?.message);
  readonly summary = computed(() =>
    this.status() === 'completed'
      ? (this.run()?.result() as LibraryScrapeResult | undefined)
      : undefined,
  );
  readonly failed = computed(() => this.status() === 'failed');

  show(): void {
    // Default to the most specific scope the context implies.
    const scope: Scope =
      this.selectionCount() > 1
        ? 'selected'
        : this.selectedSystem() !== undefined
          ? 'system'
          : 'library';
    this.scope.set(scope);
    this.selected.set([...this.#preferences.scrapeMediaTypesFor(this.#store.selectedSystemKey())]);
    this.run.set(undefined);
    this.open.set(true);
  }

  onVisible(visible: boolean): void {
    if (!visible && !this.running()) {
      this.open.set(false);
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

  start(): void {
    const games: GameRef[] = this.scopeGames().map((game) => ({
      system: game.system,
      basename: game.basename,
      romPath: game.romPath,
    }));
    if (games.length === 0) {
      return;
    }
    // Remember the media set for the system in scope and as the new default (7.12).
    this.#preferences.setScrapeMediaTypes(this.#store.selectedSystemKey(), this.selected());
    const run = this.#scraper.startScrape(games, this.selected(), this.mode());
    if (run !== undefined) {
      this.run.set(run);
      run.completion.then(
        (result) => this.#announce(result as LibraryScrapeResult),
        () => undefined, // cancellation, or a failure a toast already reported
      );
    }
  }

  /** A completion toast too, so a long run reports even if the dialog was left. */
  #announce(result: LibraryScrapeResult): void {
    const parts = [`${result.scraped} scraped`];
    if (result.unmatched > 0) {
      parts.push(`${result.unmatched} unmatched`);
    }
    if (result.failed > 0) {
      parts.push(`${result.failed} failed`);
    }
    this.#notify.success('Scrape finished', parts.join(' · '));
  }

  cancel(): void {
    void this.run()?.cancel();
  }
}
