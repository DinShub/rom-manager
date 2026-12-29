import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';

import type { BiosCoverage, BiosEntryStatus } from '../../../../shared/bios/bios-coverage';
import { fileNameOf } from '../../../../shared/library/paths';
import { describeSystem } from '../../../../shared/library/system-table';
import { BiosService } from '../../../core/bios/bios.service';
import { formatFileSize } from '../../../core/library/game-details';
import { LibraryStore } from '../../../core/library/library-store';
import { HoldOpenWhile } from '../../../core/ui/hold-open';
import { NotificationService } from '../../../core/ui/notification.service';

interface SystemCoverageView {
  readonly key: string;
  readonly name: string;
  readonly status: SystemStatus;
  readonly coverage: BiosCoverage;
}

type SystemStatus = 'ready' | 'optional' | 'partial' | 'missing';

/**
 * The BIOS maintenance view (§10.6, task 12.7).
 *
 * A library-wide dashboard, not a per-game panel: a header action badged with
 * the count of systems whose required BIOS are unsatisfied (the affordance
 * pattern of orphan cleanup, §8.4), opening a dialog that lists coverage per
 * system and the files matching nothing. Everything that decides a state lives
 * in the pure `src/shared/bios` logic and reaches here through `BiosService`;
 * this component only lays it out and drives the non-destructive-by-default
 * actions — reveal, import, fix a name, and (behind an inline confirm) delete an
 * unknown or bad file.
 */
@Component({
  selector: 'app-bios-panel',
  imports: [HlmBadgeImports, HlmButtonImports, HlmDialogImports, HoldOpenWhile, NgIcon],
  templateUrl: './bios-panel.html',
  styleUrl: './bios-panel.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BiosPanel {
  readonly #bios = inject(BiosService);
  readonly #store = inject(LibraryStore);
  readonly #notify = inject(NotificationService);

  readonly available = this.#bios.available;
  readonly loaded = this.#store.loaded;
  readonly scanning = this.#bios.scanning;
  readonly unsatisfiedCount = this.#bios.unsatisfiedCount;

  readonly open = signal(false);
  readonly busy = signal(false);
  /** The path awaiting an inline delete confirmation, naming the exact file (§10.6). */
  readonly confirming = signal<string | undefined>(undefined);

  readonly biosPath = computed(() => this.#bios.inventory()?.biosPath);

  /**
   * A duplicate's location, relative to the BIOS folder — `psx\scph5501.bin`
   * or just the file name for the flat copy. The full path is the `title`.
   */
  shortPath(path: string): string {
    const root = this.biosPath();
    if (root === undefined || !path.toLowerCase().startsWith(root.toLowerCase())) {
      return fileNameOf(path);
    }
    return path.slice(root.length).replace(/^[\/]+/, '');
  }
  readonly hasInventory = computed(() => this.#bios.inventory() !== undefined);
  readonly unknownFiles = this.#bios.unknownFiles;
  /** §22.6: the same image in the flat folder and a per-system one. */
  readonly duplicates = this.#bios.duplicates;

  readonly systems = computed<SystemCoverageView[]>(() =>
    this.#bios.coverage().map((coverage) => ({
      key: coverage.system,
      name: describeSystem(coverage.system).displayName,
      status: systemStatus(coverage),
      coverage,
    })),
  );

  readonly formatFileSize = formatFileSize;

  constructor() {
    // Refresh the inventory behind the view once a library's index is available
    // (§5.4 for BIOS). Deferred out of the effect so the task start does not
    // write signals during change detection.
    effect(() => {
      const root = this.#store.rootPath();
      if (root !== undefined) {
        queueMicrotask(() => this.#bios.autoScan());
      }
    });
  }

  show(): void {
    this.confirming.set(undefined);
    this.open.set(true);
    // Opening the view is a good moment to make sure it is current.
    this.#bios.rescan();
  }

  /** The Close button: an action in flight keeps the dialog. */
  hide(): void {
    if (!this.busy()) {
      this.open.set(false);
    }
  }

  /**
   * The dialog has actually closed. It is held open while busy
   * (`holdOpenWhile`), so this is never mid-action — and `open` must follow it,
   * or the header button sets a signal that is already true and the dialog
   * never comes back (M34).
   */
  onClosed(): void {
    this.open.set(false);
    this.confirming.set(undefined);
  }

  rescan(): void {
    this.#bios.rescan();
  }

  async importFile(): Promise<void> {
    this.busy.set(true);
    try {
      const result = await this.#bios.importFile();
      if (result !== undefined) {
        this.#notify.success(
          'BIOS imported',
          `${result.requirement.filename} (${result.requirement.description ?? result.requirement.system})`,
        );
      }
    } finally {
      this.busy.set(false);
    }
  }

  async fixName(path: string, canonicalName: string): Promise<void> {
    this.busy.set(true);
    try {
      const result = await this.#bios.fixName(path);
      if (result !== undefined) {
        this.#notify.success('Placed a correctly-named copy', canonicalName);
      }
    } finally {
      this.busy.set(false);
    }
  }

  askDelete(path: string): void {
    this.confirming.set(path);
  }

  cancelDelete(): void {
    this.confirming.set(undefined);
  }

  async confirmDelete(path: string): Promise<void> {
    this.busy.set(true);
    try {
      const result = await this.#bios.delete(path);
      if (result !== undefined) {
        this.#notify.success('Deleted', fileName(path));
      }
    } finally {
      this.busy.set(false);
      this.confirming.set(undefined);
    }
  }

  reveal(path: string): void {
    void this.#bios.reveal(path);
  }

  // --- View helpers -----------------------------------------------------------

  statusLabel(status: SystemStatus): string {
    switch (status) {
      case 'ready':
        return 'Ready';
      case 'optional':
        return 'Optional';
      case 'partial':
        return 'Partial';
      case 'missing':
        return 'Missing';
    }
  }

  statusSeverity(status: SystemStatus): 'success' | 'secondary' | 'warn' | 'danger' {
    switch (status) {
      case 'ready':
        return 'success';
      case 'optional':
        return 'secondary';
      case 'partial':
        return 'warn';
      case 'missing':
        return 'danger';
    }
  }

  entryLabel(status: BiosEntryStatus): string {
    return status === 'present'
      ? 'Present'
      : status === 'misnamed'
        ? 'Misnamed'
        : status === 'bad'
          ? 'Bad'
          : 'Missing';
  }

  entrySeverity(status: BiosEntryStatus): 'success' | 'secondary' | 'warn' | 'danger' {
    return status === 'present'
      ? 'success'
      : status === 'misnamed'
        ? 'warn'
        : status === 'bad'
          ? 'danger'
          : 'secondary';
  }
}

function systemStatus(coverage: BiosCoverage): SystemStatus {
  const hasBytes = coverage.entries.some(
    (entry) => entry.status === 'present' || entry.status === 'misnamed',
  );
  if (coverage.satisfied) {
    return hasBytes ? 'ready' : 'optional';
  }
  return hasBytes ? 'partial' : 'missing';
}

function fileName(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index === -1 ? path : path.slice(index + 1);
}
