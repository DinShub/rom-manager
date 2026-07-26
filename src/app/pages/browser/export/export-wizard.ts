import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { ProgressBarModule } from 'primeng/progressbar';
import { RadioButtonModule } from 'primeng/radiobutton';
import { TagModule } from 'primeng/tag';

import type { LibraryExportResult } from '../../../../shared/ipc/tasks';
import type { ExportScope } from '../../../../shared/library/export-plan';
import { fileNameOf } from '../../../../shared/library/paths';
import { formatFileSize } from '../../../core/library/game-details';
import type { TaskRun } from '../../../core/ipc/task.service';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { NotificationService } from '../../../core/ui/notification.service';

type ScopeKind = ExportScope['kind'];
type TargetKind = 'folder' | 'zip';

/**
 * The export wizard (§9, tasks 9.1, 9.4–9.7).
 *
 * Renders its own trigger in the header and a dialog that walks the three
 * choices §9 asks for: what to export (whole library, this system, or the
 * current selection), where it goes (a folder for an SD card / device, or a zip),
 * and whether to overwrite what is already there. It previews the plan live from
 * the held index — the same pure `planExport` the main process runs, so the game
 * and file counts are exact without a round trip — then runs the export as a
 * cancellable task, showing streamed progress and an end-of-run summary.
 *
 * The component only decides *when*; the planner decides *what* and the
 * main-process engine does the copying.
 */
@Component({
  selector: 'app-export-wizard',
  imports: [
    ButtonModule,
    CheckboxModule,
    DialogModule,
    FormsModule,
    ProgressBarModule,
    RadioButtonModule,
    TagModule,
  ],
  templateUrl: './export-wizard.html',
  styleUrl: './export-wizard.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExportWizard {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);
  /** Export goes over IPC, so it needs the desktop app. */
  readonly available = inject(MediaService).available;
  readonly loaded = this.#store.loaded;

  readonly open = signal(false);
  readonly scopeKind = signal<ScopeKind>('library');
  readonly targetKind = signal<TargetKind>('folder');
  readonly destination = signal<string | undefined>(undefined);
  readonly overwrite = signal(false);
  readonly includeBios = signal(false);
  readonly choosing = signal(false);

  /** BIOS can be carried only when the folder holds some (§10.7). */
  readonly hasBios = computed(() => (this.#store.bios()?.files.length ?? 0) > 0);

  /** The active export run, or the last finished one while its summary shows. */
  readonly run = signal<TaskRun | undefined>(undefined);

  readonly formatFileSize = formatFileSize;

  // --- Context the scope options are built from ------------------------------

  readonly selectedSystem = computed(() => this.#store.selectedSystem());
  readonly selectionCount = this.#store.selectionCount;
  readonly totalGames = this.#store.gameCount;

  readonly systemGameCount = computed(() => {
    const system = this.selectedSystem();
    return system === undefined ? 0 : this.#store.gamesFor(system.key).length;
  });

  /** The scope the current choice resolves to, or `undefined` if it cannot. */
  readonly scope = computed<ExportScope | undefined>(() => {
    switch (this.scopeKind()) {
      case 'library':
        return { kind: 'library' };
      case 'systems': {
        const system = this.selectedSystem();
        return system === undefined ? undefined : { kind: 'systems', systems: [system.key] };
      }
      case 'games': {
        const games = this.#store.selectedGames();
        return games.length === 0
          ? undefined
          : {
              kind: 'games',
              games: games.map((game) => ({
                system: game.system,
                basename: game.basename,
                romPath: game.romPath,
              })),
            };
      }
    }
  });

  /** The live preview of what would be exported (task 9.1). */
  readonly plan = computed(() => {
    const scope = this.scope();
    return scope === undefined
      ? undefined
      : this.#library.planExport(scope, { includeBios: this.includeBios() });
  });

  // --- Run state, derived from the task ---------------------------------------

  readonly status = computed(() => this.run()?.status());
  readonly running = computed(() => {
    const status = this.status();
    return status === 'starting' || status === 'running';
  });
  readonly percent = computed(() => this.run()?.percent());
  readonly progressMessage = computed(() => this.run()?.progress()?.message);
  readonly summary = computed<LibraryExportResult | undefined>(() =>
    this.status() === 'completed' ? (this.run()?.result() as LibraryExportResult) : undefined,
  );
  readonly failed = computed(() => this.status() === 'failed');

  readonly canExport = computed(
    () =>
      this.destination() !== undefined &&
      (this.plan()?.games ?? 0) > 0 &&
      !this.running() &&
      this.summary() === undefined,
  );

  /** A friendly default file name for the zip save dialog. */
  readonly suggestedArchiveName = computed(() => {
    switch (this.scopeKind()) {
      case 'systems':
        return `${this.selectedSystem()?.key ?? 'system'}.zip`;
      case 'games':
        return 'selection.zip';
      case 'library':
        return 'rom-library.zip';
    }
  });

  /** The chosen destination shown to the user — just the file/folder name. */
  readonly destinationName = computed(() => {
    const path = this.destination();
    return path === undefined ? undefined : fileNameOf(path);
  });

  show(): void {
    // Default the scope to whatever the user's current context implies: a
    // deliberate multi-selection means "these games", otherwise the whole library.
    this.scopeKind.set(this.selectionCount() > 1 ? 'games' : 'library');
    this.targetKind.set('folder');
    this.destination.set(undefined);
    this.overwrite.set(false);
    // Default the BIOS toggle on when there is a BIOS folder to draw from (§10.7).
    this.includeBios.set(this.hasBios());
    this.run.set(undefined);
    this.open.set(true);
  }

  hide(): void {
    // A running export owns the dialog until it finishes or is cancelled, so its
    // progress cannot be lost by an accidental dismissal.
    if (!this.running()) {
      this.open.set(false);
    }
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.hide();
    }
  }

  setScopeKind(kind: ScopeKind): void {
    this.scopeKind.set(kind);
    this.#reset();
  }

  setTargetKind(kind: TargetKind): void {
    if (kind !== this.targetKind()) {
      this.targetKind.set(kind);
      // A folder and a zip path are not interchangeable; make the user pick anew.
      this.destination.set(undefined);
      this.#reset();
    }
  }

  setOverwrite(value: boolean): void {
    this.overwrite.set(value);
    this.#reset();
  }

  setIncludeBios(value: boolean): void {
    this.includeBios.set(value);
    this.#reset();
  }

  async chooseDestination(): Promise<void> {
    this.choosing.set(true);
    try {
      const path =
        this.targetKind() === 'zip'
          ? await this.#library.chooseExportArchive(this.suggestedArchiveName())
          : await this.#library.chooseExportDirectory();
      if (path !== undefined) {
        this.destination.set(path);
        this.run.set(undefined);
      }
    } finally {
      this.choosing.set(false);
    }
  }

  start(): void {
    const scope = this.scope();
    const path = this.destination();
    if (scope === undefined || path === undefined || !this.canExport()) {
      return;
    }
    const run = this.#library.startExport(
      scope,
      { kind: this.targetKind(), path },
      this.overwrite(),
      { includeBios: this.includeBios() },
    );
    if (run !== undefined) {
      this.run.set(run);
      // The run's signals drive the UI; a rejection is already surfaced as a toast.
      run.completion.then(
        (result) => {
          const summary = result as LibraryExportResult;
          this.#notify.success(
            'Export finished',
            `${summary.games} games · ${summary.filesWritten} files · ${formatFileSize(summary.bytesWritten)}`,
          );
        },
        () => undefined,
      );
    }
  }

  cancel(): void {
    void this.run()?.cancel();
  }

  /** Clears a finished run's summary so the inputs are live again. */
  #reset(): void {
    if (!this.running()) {
      this.run.set(undefined);
    }
  }
}
