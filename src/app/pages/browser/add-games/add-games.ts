import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmProgressImports } from '@spartan-ng/helm/progress';
import { HlmSelectImports } from '@spartan-ng/helm/select';

import type { LibraryImportResult } from '../../../../shared/ipc/tasks';
import {
  importSystemOptions,
  type CollisionMode,
  type ImportItem,
  type ImportOverride,
  type ImportPlan,
} from '../../../../shared/library/import-plan';
import type { TaskRun } from '../../../core/ipc/task.service';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { HoldOpenWhile } from '../../../core/ui/hold-open';
import { NotificationService } from '../../../core/ui/notification.service';

interface SystemOption {
  readonly label: string;
  readonly value: string;
}

/**
 * "Add games" — the ROM import UI (§8.5, task 14.7).
 *
 * Renders its own header trigger and a dialog that takes ROMs, archives, a
 * folder, or a drag-and-drop; previews the exact plan the main process will run
 * (system resolution, disc-set grouping, collisions and duplicates — §8.5.1–4);
 * lets the user resolve any ambiguous target system and choose the collision
 * rule; then runs the import as a cancellable task that fills the grid live
 * (§8.5.5). No scraping happens here — imports add `unscraped` games (§8.5).
 *
 * Unlike the export wizard, the plan comes over IPC: only the main process can
 * read an archive's contents, so the preview is fetched rather than computed.
 */
@Component({
  selector: 'app-add-games',
  imports: [
    FormsModule,
    NgIcon,
    HlmBadgeImports,
    HlmButtonImports,
    HlmDialogImports,
    HlmProgressImports,
    HlmSelectImports,
    HoldOpenWhile,
  ],
  templateUrl: './add-games.html',
  styleUrl: './add-games.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AddGames {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);
  /** Import goes over IPC, so it needs the desktop app. */
  readonly available = inject(MediaService).available;
  readonly loaded = this.#store.loaded;

  readonly open = signal(false);
  readonly choosing = signal(false);
  readonly planning = signal(false);
  readonly dragging = signal(false);

  /** The source files/folders chosen so far. */
  readonly paths = signal<readonly string[]>([]);
  /** Per-source target-system choices the user made in the preview. */
  readonly #systemOverrides = signal<Record<string, string>>({});
  readonly collision = signal<CollisionMode>('skip');
  /** Set by "Add to this system" — every game defaults to this system. */
  readonly #presetSystem = signal<string | undefined>(undefined);

  readonly plan = signal<ImportPlan | undefined>(undefined);
  readonly run = signal<TaskRun | undefined>(undefined);
  #planToken = 0;
  #presetApplied = false;

  readonly collisionOptions: SystemOption[] = [
    { label: 'Skip', value: 'skip' },
    { label: 'Rename to “(2)”', value: 'rename' },
    { label: 'Overwrite', value: 'overwrite' },
  ];

  /** Every library and known system, for the per-item target dropdown. */
  readonly systemOptions = computed<SystemOption[]>(() => {
    const index = this.#store.index();
    return index === undefined
      ? []
      : importSystemOptions(index).map((option) => ({
          label: option.inLibrary
            ? `${option.displayName} (${option.key})`
            : `${option.displayName} (${option.key}) — new`,
          value: option.key,
        }));
  });

  readonly items = computed<readonly ImportItem[]>(() => this.plan()?.items ?? []);
  readonly summary = computed(() => this.plan()?.summary);
  readonly systems = computed(() => this.plan()?.systems ?? []);

  // --- Run state, derived from the task ---------------------------------------

  readonly status = computed(() => this.run()?.status());
  readonly running = computed(() => {
    const status = this.status();
    // `cancelling` counts as running: the work has not stopped, so the
    // progress UI stays up rather than jumping to a terminal state early.
    return status === 'starting' || status === 'running' || status === 'cancelling';
  });
  readonly percent = computed(() => this.run()?.percent());
  readonly progressMessage = computed(() => this.run()?.progress()?.message);
  readonly result = computed<LibraryImportResult | undefined>(() =>
    this.status() === 'completed' ? (this.run()?.result() as LibraryImportResult) : undefined,
  );
  readonly failed = computed(() => this.status() === 'failed');

  readonly canImport = computed(
    () => (this.summary()?.ready ?? 0) > 0 && !this.running() && this.result() === undefined,
  );

  /** Opens the dialog from the header button (no preset system). */
  show(): void {
    if (this.#reattach()) {
      return;
    }
    this.#reset(undefined);
    this.open.set(true);
  }

  /** Opens pre-resolved to one system — the per-system "Add to this system" shortcut. */
  showForSystem(system: string): void {
    if (this.#reattach()) {
      return;
    }
    this.#reset(system);
    this.open.set(true);
  }

  /** Opens with files already dropped onto the grid (task 14.7). */
  openWith(paths: readonly string[]): void {
    if (paths.length === 0 || this.#reattach()) {
      return;
    }
    this.#reset(undefined);
    this.open.set(true);
    this.#addPaths(paths);
  }

  /**
   * A running import owns the dialog (M33): opening it again shows that
   * import's progress instead of resetting the form underneath it — a reset
   * would forget the run, and with it every guard against a second import.
   */
  #reattach(): boolean {
    if (!this.running()) {
      return false;
    }
    this.open.set(true);
    return true;
  }

  hide(): void {
    // A running import owns the dialog so its progress cannot be lost.
    if (!this.running()) {
      this.open.set(false);
    }
  }

  /**
   * The dialog has actually closed. It is held open while an import runs
   * (`holdOpenWhile` — a `disableClose` bound to `running()` is read once, at
   * open, and so never held anything), so `open` simply follows it.
   */
  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
    }
  }

  async chooseFiles(): Promise<void> {
    this.choosing.set(true);
    try {
      this.#addPaths(await this.#library.chooseImportFiles());
    } finally {
      this.choosing.set(false);
    }
  }

  async chooseFolder(): Promise<void> {
    this.choosing.set(true);
    try {
      const path = await this.#library.chooseImportFolder();
      if (path !== undefined) {
        this.#addPaths([path]);
      }
    } finally {
      this.choosing.set(false);
    }
  }

  // --- Drag and drop ----------------------------------------------------------

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (!this.running()) {
      this.dragging.set(true);
    }
  }

  onDragLeave(): void {
    this.dragging.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    this.#addPaths(this.#pathsFromDrop(event));
  }

  /** Reads dropped files into absolute paths and opens the dialog (grid drop). */
  handleDrop(event: DragEvent): void {
    const paths = this.#pathsFromDrop(event);
    if (paths.length > 0) {
      this.openWith(paths);
    }
  }

  #pathsFromDrop(event: DragEvent): string[] {
    const files = event.dataTransfer?.files;
    if (files === undefined) {
      return [];
    }
    const paths: string[] = [];
    for (const file of Array.from(files)) {
      const path = this.#library.pathForFile(file);
      if (path !== undefined) {
        paths.push(path);
      }
    }
    return paths;
  }

  // --- Per-item overrides -----------------------------------------------------

  systemFor(item: ImportItem): string | undefined {
    return this.#systemOverrides()[item.sourcePath] ?? item.system;
  }

  setSystem(item: ImportItem, system: string): void {
    this.#systemOverrides.update((current) => ({ ...current, [item.sourcePath]: system }));
    void this.#replan();
  }

  setCollision(mode: CollisionMode): void {
    this.collision.set(mode);
    void this.#replan();
  }

  clear(): void {
    if (this.running()) {
      return;
    }
    this.paths.set([]);
    this.#systemOverrides.set({});
    this.plan.set(undefined);
    this.run.set(undefined);
    this.#presetApplied = false;
    this.#dropPendingPlan();
  }

  start(): void {
    if (!this.canImport()) {
      return;
    }
    const run = this.#library.startImport(this.paths(), this.#buildOverrides(), this.collision());
    if (run !== undefined) {
      this.run.set(run);
      run.completion.then(
        (result) => {
          const summary = result as LibraryImportResult;
          this.#notify.success(
            summary.added === 1 ? 'Added 1 game' : `Added ${summary.added} games`,
            this.#resultDetail(summary),
          );
        },
        () => undefined,
      );
    }
  }

  cancel(): void {
    void this.run()?.cancel();
  }

  statusLabel(status: ImportItem['status']): string {
    switch (status) {
      case 'ready':
        return 'Ready';
      case 'skip-duplicate':
        return 'Duplicate';
      case 'skip-collision':
        return 'Collision';
      case 'needs-system':
        return 'Choose system';
      case 'unsupported':
        return 'Unsupported';
      case 'failed':
        return 'Failed';
    }
  }

  statusSeverity(
    status: ImportItem['status'],
  ): 'success' | 'info' | 'warn' | 'danger' | 'secondary' {
    switch (status) {
      case 'ready':
        return 'success';
      case 'skip-duplicate':
        return 'secondary';
      case 'skip-collision':
        return 'warn';
      case 'needs-system':
        return 'warn';
      case 'unsupported':
      case 'failed':
        return 'danger';
    }
  }

  #addPaths(incoming: readonly string[]): void {
    // While an import runs the sources are fixed: adding one would clear the
    // run (and its progress) and re-plan beside the import still writing (M33).
    if (incoming.length === 0 || this.running()) {
      return;
    }
    const merged = new Set(this.paths());
    for (const path of incoming) {
      merged.add(path);
    }
    this.paths.set([...merged]);
    this.run.set(undefined);
    void this.#replan();
  }

  /** Re-fetches the preview for the current paths, overrides and collision rule. */
  async #replan(): Promise<void> {
    const paths = this.paths();
    if (paths.length === 0) {
      this.plan.set(undefined);
      return;
    }
    const token = ++this.#planToken;
    this.planning.set(true);
    try {
      const plan = await this.#library.planImport(paths, this.#buildOverrides(), this.collision());
      if (token !== this.#planToken) {
        return; // a newer request superseded this one
      }
      this.plan.set(plan);
      // Apply the "Add to this system" preset once the item paths are known.
      if (plan !== undefined && this.#presetSystem() !== undefined && !this.#presetApplied) {
        this.#presetApplied = true;
        this.#applyPreset(plan);
      }
    } finally {
      if (token === this.#planToken) {
        this.planning.set(false);
      }
    }
  }

  /** Fills a target-system override for every item, then re-plans (preset). */
  #applyPreset(plan: ImportPlan): void {
    const system = this.#presetSystem();
    if (system === undefined) {
      return;
    }
    const overrides: Record<string, string> = { ...this.#systemOverrides() };
    for (const item of plan.items) {
      overrides[item.sourcePath] ??= system;
    }
    this.#systemOverrides.set(overrides);
    void this.#replan();
  }

  #buildOverrides(): ImportOverride[] {
    const overrides = this.#systemOverrides();
    return Object.entries(overrides).map(([path, system]) => ({ path, system }));
  }

  #resultDetail(summary: LibraryImportResult): string {
    const parts: string[] = [];
    if (summary.skippedDuplicate > 0) {
      parts.push(`${summary.skippedDuplicate} duplicate`);
    }
    if (summary.skippedCollision > 0) {
      parts.push(`${summary.skippedCollision} skipped`);
    }
    if (summary.failed > 0) {
      parts.push(`${summary.failed} failed`);
    }
    const systems = summary.systems.length;
    const across = systems > 0 ? `across ${systems} ${systems === 1 ? 'system' : 'systems'}` : '';
    return parts.length > 0 ? `${across} · ${parts.join(', ')}`.trim() : across;
  }

  #reset(presetSystem: string | undefined): void {
    this.paths.set([]);
    this.#systemOverrides.set({});
    this.collision.set('skip');
    this.plan.set(undefined);
    this.run.set(undefined);
    this.#presetSystem.set(presetSystem);
    this.#presetApplied = false;
    this.dragging.set(false);
    this.#dropPendingPlan();
  }

  /**
   * Forgets a preview still on its way. Without this, the plan for the
   * sources just cleared lands after the reset and fills the emptied form —
   * with Import enabled for files the user no longer has listed (M33).
   */
  #dropPendingPlan(): void {
    this.#planToken++;
    this.planning.set(false);
  }
}
