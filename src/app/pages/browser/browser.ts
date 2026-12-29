import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmProgressImports } from '@spartan-ng/helm/progress';

import { LibraryService } from '../../core/library/library.service';
import { LibraryStore } from '../../core/library/library-store';
import { ScraperService } from '../../core/scrape/scraper.service';
import { PANE_LIMITS, ViewPreferencesService, fitPaneWidths } from '../../core/ui/view-preferences';
import { AboutDialog } from './about-dialog/about-dialog';
import { AddGames } from './add-games/add-games';
import { BiosPanel } from './bios/bios-panel';
import { DetailsPane } from './details-pane/details-pane';
import { ExportWizard } from './export/export-wizard';
import { FirstRun } from './first-run/first-run';
import { GameGrid } from './game-grid/game-grid';
import { GlobalTasks } from './global-tasks/global-tasks';
import { NeedsAttention } from './needs-attention/needs-attention';
import { CollectionBatch } from './collection-batch/collection-batch';
import { NormalizeNames } from './normalize-names/normalize-names';
import { OrphanCleanup } from './orphan-cleanup/orphan-cleanup';
import { PaneResizer } from './pane-resizer/pane-resizer';
import { ScrapeBatch } from './scrape-batch/scrape-batch';
import { SettingsDialog } from './settings-dialog/settings-dialog';
import { SystemList } from './system-list/system-list';
import { SyncthingTab } from './syncthing/syncthing-tab';
import { UpdateBanner } from './update-banner/update-banner';

/**
 * The three-pane browser (§4, Phase 5).
 *
 * This is the shell: a resizable split holding the three panes (task 5.1), a
 * header carrying the library-wide actions the old panel had, and the wiring
 * that lets focus cross from one pane to the next (task 5.17). Everything that
 * makes a decision about *data* lives in `LibraryStore` and the pure view
 * helpers; this component only lays things out and passes focus around.
 */
@Component({
  selector: 'app-browser',
  imports: [
    AboutDialog,
    AddGames,
    BiosPanel,
    DetailsPane,
    ExportWizard,
    FirstRun,
    GameGrid,
    GlobalTasks,
    HlmBadgeImports,
    HlmButtonImports,
    HlmProgressImports,
    NeedsAttention,
    NormalizeNames,
    CollectionBatch,
    NgIcon,
    OrphanCleanup,
    PaneResizer,
    ScrapeBatch,
    SettingsDialog,
    SyncthingTab,
    SystemList,
    UpdateBanner,
  ],
  templateUrl: './browser.html',
  styleUrl: './browser.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    // Re-fit the panes as the window changes, so a window dragged narrow
    // squeezes them rather than pushing the details pane off the edge.
    '(window:resize)': 'onWindowResize()',
  },
})
export default class Browser {
  readonly library = inject(LibraryService);
  readonly store = inject(LibraryStore);
  readonly #scraper = inject(ScraperService);
  readonly #preferences = inject(ViewPreferencesService);

  /**
   * Which tab is showing. The library is hidden rather than removed behind the
   * other one, so coming back finds the same scroll position and selection.
   */
  readonly tab = signal<'library' | 'syncthing'>('library');

  readonly grid = viewChild<GameGrid>(GameGrid);
  readonly systemList = viewChild<SystemList>(SystemList);
  readonly addGames = viewChild<AddGames>(AddGames);

  constructor() {
    // §5.4: read settings, render the stored index, then rescan behind it. Safe
    // to call more than once — the service no-ops when a scan is already live.
    void this.library.load();
    // Read the stored ScreenScraper credential status so the scraper actions
    // know whether they are enabled (§7.3) — no secrets cross, only presence.
    void this.#scraper.loadStatus();
  }

  /**
   * The window's width, tracked so the panes can be fitted to it.
   *
   * Stored preferences are clamped against each pane's own limits, which say
   * nothing about how much room there is: 480 + 720 of side panes does not fit
   * the 900 px minimum window, and the details pane clipped.
   */
  readonly #windowWidth = signal(
    typeof window === 'undefined' ? Number.POSITIVE_INFINITY : window.innerWidth,
  );

  readonly #fitted = computed(() =>
    fitPaneWidths(
      { left: this.#preferences.leftPaneWidth(), right: this.#preferences.rightPaneWidth() },
      this.#windowWidth(),
    ),
  );
  readonly leftWidth = computed(() => this.#fitted().left);
  readonly rightWidth = computed(() => this.#fitted().right);

  readonly hasLibrary = computed(
    () => this.library.currentRoot() !== undefined || this.store.loaded(),
  );
  readonly rescan = this.library.lastRescan;

  readonly scanRun = this.library.scan;
  readonly firstScan = this.library.firstScan;
  readonly scanning = this.library.scanning;

  /** A subtle spinner for a background rescan, a real bar only for a first scan (3.7). */
  readonly showProgressBar = computed(() => this.firstScan());
  readonly showSpinner = computed(() => this.scanning() && !this.firstScan());

  /** The "what changed" line, only worth showing when something did (3.7). */
  readonly changeSummary = computed(() => {
    const report = this.rescan();
    return report === undefined || !report.summary.changed ? undefined : report.description;
  });

  // Deltas are applied straight to the current width, which the preferences
  // service clamps. Dragging past a limit simply pins there and releases on the
  // first move back — no hidden accumulator to unwind, which is what a resizer
  // that tracks the pointer is supposed to feel like.
  onWindowResize(): void {
    this.#windowWidth.set(window.innerWidth);
  }

  resizeLeft(delta: number): void {
    this.#preferences.setPaneWidths({ left: this.leftWidth() + delta });
  }

  resizeRight(delta: number): void {
    this.#preferences.setPaneWidths({ right: this.rightWidth() + delta });
  }

  resetLeft(): void {
    this.#preferences.setPaneWidths({ left: PANE_LIMITS.left.initial });
  }

  resetRight(): void {
    this.#preferences.setPaneWidths({ right: PANE_LIMITS.right.initial });
  }

  focusGrid(): void {
    this.grid()?.focus();
  }

  focusSystems(): void {
    this.systemList()?.focus();
  }

  runRescan(): void {
    this.library.rescan();
  }

  rebuild(): void {
    this.library.rebuild();
  }

  cancel(): void {
    this.library.cancelScan();
  }

  /** Allows a ROM drag onto the grid to become an import (task 14.7). */
  onPanesDragOver(event: DragEvent): void {
    if (event.dataTransfer?.types.includes('Files') === true) {
      event.preventDefault();
    }
  }

  onPanesDrop(event: DragEvent): void {
    if (event.dataTransfer?.types.includes('Files') !== true) {
      return;
    }
    event.preventDefault();
    this.addGames()?.handleDrop(event);
  }

  /** The per-system "Add to this system" shortcut opens the dialog pre-resolved. */
  openAddForSystem(system: string): void {
    this.addGames()?.showForSystem(system);
  }
}
