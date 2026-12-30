import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCheckboxImports } from '@spartan-ng/helm/checkbox';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmToggleGroupImports } from '@spartan-ng/helm/toggle-group';

import { gameKey } from '../../../../shared/library/library-index';
import type { IndexedGame } from '../../../../shared/library/library-index';
import { planNameNormalization } from '../../../../shared/library/normalize-name';
import { IpcService } from '../../../core/ipc/ipc.service';
import { applyEdit } from '../../../core/library/metadata-edit';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { HoldOpenWhile } from '../../../core/ui/hold-open';
import { NotificationService } from '../../../core/ui/notification.service';

type Scope = 'selected' | 'system' | 'library';

/**
 * Batch **Normalize names** (§8.6, tasks 17.5–17.6).
 *
 * The scaled form of the details-pane action: pick a scope, preview every game's
 * `current → proposed` title, and apply the ones you keep ticked. It mirrors the
 * batch-scrape dialog — same scope select, same header affordance — but writes
 * through the metadata seam rather than the network. The pass *annotates* the
 * selection (unchanged rows are excluded and counted, each changing row is opt-out
 * with a duplicate warning) rather than silently rewriting it — the "warn, never
 * filter" rule the bundled tables follow. Everything it decides is
 * `planNameNormalization`; this only draws it and calls `saveMetadataBatch`.
 */
@Component({
  selector: 'app-normalize-names',
  imports: [
    FormsModule,
    NgIcon,
    HlmBadgeImports,
    HlmButtonImports,
    HlmCheckboxImports,
    HlmDialogImports,
    HlmToggleGroupImports,
    HoldOpenWhile,
  ],
  templateUrl: './normalize-names.html',
  styleUrl: './normalize-names.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NormalizeNames {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);

  readonly available = inject(IpcService).available;

  readonly open = signal(false);
  readonly scope = signal<Scope>('library');
  readonly preserveMarkers = signal(true);
  readonly applying = signal(false);
  /** Changing rows the user unticked, by game key — opt-out from "all changed". */
  readonly #excluded = signal<ReadonlySet<string>>(new Set<string>());
  readonly summary = signal<{ renamed: number; unchanged: number } | undefined>(undefined);
  /** Why the apply did not happen. A failure with nothing said is not a failure. */
  readonly error = signal<string | undefined>(undefined);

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

  readonly rows = computed(() =>
    planNameNormalization(this.scopeGames(), { preserveMultipartMarkers: this.preserveMarkers() }),
  );
  /** Only the rows that would change — what the preview lists and apply writes. */
  readonly changedRows = computed(() => this.rows().filter((row) => row.changed));
  readonly unchangedCount = computed(() => this.rows().length - this.changedRows().length);
  readonly includedCount = computed(
    () => this.changedRows().filter((row) => !this.#excluded().has(gameKey(row.game))).length,
  );

  show(): void {
    // Default to the most specific scope the context implies, like batch-scrape.
    const scope: Scope =
      this.selectionCount() > 1
        ? 'selected'
        : this.selectedSystem() !== undefined
          ? 'system'
          : 'library';
    this.scope.set(scope);
    this.#excluded.set(new Set<string>());
    this.summary.set(undefined);
    this.open.set(true);
  }

  onVisible(visible: boolean): void {
    if (!visible && !this.applying()) {
      this.open.set(false);
    }
  }

  /** Changing the scope or the marker option re-includes everything the new
   * preview shows — the exclusions belonged to the old list. */
  setScope(scope: Scope): void {
    this.scope.set(scope);
    this.#excluded.set(new Set<string>());
  }

  setPreserveMarkers(preserve: boolean): void {
    this.preserveMarkers.set(preserve);
    this.#excluded.set(new Set<string>());
  }

  isIncluded(game: IndexedGame): boolean {
    return !this.#excluded().has(gameKey(game));
  }

  toggle(game: IndexedGame): void {
    const key = gameKey(game);
    this.#excluded.update((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  async apply(): Promise<void> {
    const edits = this.changedRows()
      .filter((row) => !this.#excluded().has(gameKey(row.game)))
      .map((row) => ({
        game: row.game,
        metadata: applyEdit(row.game.metadata, 'name', row.proposed),
      }));
    if (edits.length === 0) {
      return;
    }

    const unchanged = this.unchangedCount();
    this.applying.set(true);
    this.error.set(undefined);
    try {
      // A hand-chosen title, so it is marked manual and protected from a later
      // overwrite-scrape (§8.1), exactly as the single-game action does.
      const written = await this.#library.saveMetadataBatch(edits, { manual: true });
      if (written === undefined) {
        // The write did not happen, and this branch used to be empty: the
        // dialog sat there with the button re-enabled and nothing said, which
        // reads as "nothing was worth doing" rather than "that did not work".
        this.error.set(
          `Those ${edits.length} name${edits.length === 1 ? '' : 's'} could not be written. ` +
            'Nothing was changed — check the library is still connected and try again.',
        );
        return;
      }
      this.summary.set({ renamed: written, unchanged });
      this.#notify.success('Names normalized', `${written} renamed · ${unchanged} unchanged`);
    } finally {
      this.applying.set(false);
    }
  }
}
