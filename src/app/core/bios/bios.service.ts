import { Injectable, computed, inject, signal } from '@angular/core';

import { deriveBiosCoverage, unsatisfiedBiosSystemCount } from '../../../shared/bios/bios-coverage';
import { duplicateBiosFiles, identifyInventory } from '../../../shared/bios/bios-inventory';
import type { BiosChangeResult, BiosImportResult } from '../../../shared/ipc/contract';
import { IpcCallError } from '../../../shared/ipc/errors';
import { samePath } from '../../../shared/library/paths';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryStore } from '../library/library-store';
import { MediaService } from '../media/media.service';

/**
 * Drives BIOS inventory and coverage (§10, tasks 12.3, 12.6–12.7).
 *
 * The inventory itself lives in the library index and reaches the renderer as an
 * ordinary patch, so this service holds no copy of it — it derives coverage from
 * `LibraryStore.bios()` with the same pure table lookup the main process uses,
 * kicks the BIOS scan as a cancellable task, and drives the three write actions.
 * A BIOS change on disk (`library:bios-changed`) triggers a rescan, the same way
 * a library change does (task 12.4).
 */
@Injectable({ providedIn: 'root' })
export class BiosService {
  readonly #ipc = inject(IpcService);
  readonly #tasks = inject(TaskService);
  readonly #errors = inject(AppErrorService);
  readonly #store = inject(LibraryStore);
  /** BIOS actions go over IPC, so they need the desktop app. */
  readonly available = inject(MediaService).available;

  readonly inventory = this.#store.bios;
  /** Every file in the folder, identified against the table (§10.4). */
  readonly files = computed(() => identifyInventory(this.#store.bios()));
  /** Per-system coverage for the view (§10.5). */
  readonly coverage = computed(() => deriveBiosCoverage(this.#store.bios()));
  /** Files matching no known BIOS — the "unknown files" section (§10.6). */
  readonly unknownFiles = computed(() => this.files().filter((file) => file.state === 'unknown'));

  /**
   * The same BIOS held in more than one place (§22.6) — normal once
   * `BIOS/<system>/` folders are accepted beside the flat layout. Reported so
   * the user knows, never resolved for them: warn, never filter.
   */
  readonly duplicates = computed(() => duplicateBiosFiles(this.files()));
  /** Systems whose required BIOS are unsatisfied — the header badge count (§10.6). */
  readonly unsatisfiedCount = computed(() => unsatisfiedBiosSystemCount(this.coverage()));

  readonly scan = signal<TaskRun | undefined>(undefined);
  readonly scanning = computed(() => {
    const run = this.scan();
    return run !== undefined && !run.finished();
  });

  /** The root a background BIOS scan has already been kicked for, so it runs once. */
  #autoScanned: string | undefined;

  /**
   * The library a BIOS change arrived for while a scan was already running.
   * That scan may have passed the file before it changed, so one more runs
   * when it finishes — rather than the change being dropped until something
   * else happens to rescan (review 2026-12).
   */
  #changedDuringScan: string | undefined;
  /** The library the running scan is for. */
  #scanRoot: string | undefined;

  constructor() {
    // A BIOS file dropped in behind the app's back triggers a rescan (task 12.4).
    this.#ipc.listen('library:bios-changed', (notice) => {
      if (!this.#isOpen(notice.rootPath)) {
        return;
      }
      if (this.scanning()) {
        this.#changedDuringScan = notice.rootPath;
        return;
      }
      this.rescan();
    });
  }

  /**
   * Kicks one background BIOS scan the first time a library's index is available
   * (§5.4 for BIOS): the stored inventory renders instantly, and this refreshes
   * it behind the view. Called from the always-present BIOS panel.
   */
  autoScan(): void {
    const rootPath = this.#store.rootPath();
    if (rootPath !== undefined && !samePath(rootPath, this.#autoScanned ?? '')) {
      this.#autoScanned = rootPath;
      this.rescan();
    }
  }

  /** Rescans the BIOS folder as a cancellable task (task 12.3). */
  rescan(): void {
    const rootPath = this.#store.rootPath();
    if (rootPath === undefined) {
      return;
    }
    if (this.scanning()) {
      // One at a time; the store patches itself from the task's `library:patched`.
      if (samePath(this.#scanRoot ?? '', rootPath)) {
        // Asked for again — the BIOS folder may have been changed meanwhile, and
        // the running scan is still reading the old one.
        this.#changedDuringScan = rootPath;
        return;
      }
      void this.scan()?.cancel(); // another library's: nobody is waiting for it
    }
    this.#scanRoot = rootPath;
    const run = this.#tasks.start('library:scan-bios', { rootPath });
    this.scan.set(run);
    this.#changedDuringScan = undefined;
    // A failure surfaces as the task's own error toast; nothing to do here
    // beyond picking up a change that arrived while it ran.
    // Not after a cancel: the user asked for scanning to stop.
    const settled = (): void => {
      const changed = this.#changedDuringScan;
      if (
        this.scan() === run &&
        run.status() !== 'cancelled' &&
        changed !== undefined &&
        this.#isOpen(changed)
      ) {
        this.rescan();
      }
    };
    run.completion.then(settled, settled);
  }

  cancelScan(): void {
    void this.scan()?.cancel();
  }

  /** Picks a file and imports it under its canonical name (§10.6, task 12.6). */
  async importFile(): Promise<BiosImportResult | undefined> {
    const rootPath = this.#store.rootPath();
    if (rootPath === undefined) {
      return undefined;
    }
    let sourcePath: string | undefined;
    try {
      sourcePath = (await this.#ipc.invoke('bios:choose-file', undefined)).path;
    } catch (cause) {
      this.#report('Could not open the file picker', cause);
      return undefined;
    }
    if (sourcePath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('bios:import', { rootPath, sourcePath });
    } catch (cause) {
      this.#report('Could not import that BIOS file', cause);
      return undefined;
    }
  }

  /** Places a correctly-named copy of a misnamed file (§10.6, task 12.6). */
  async fixName(path: string, removeOriginal = false): Promise<BiosChangeResult | undefined> {
    const rootPath = this.#store.rootPath();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('bios:fix-name', {
        rootPath,
        path,
        ...(removeOriginal ? { removeOriginal: true } : {}),
      });
    } catch (cause) {
      this.#report('Could not fix that BIOS file name', cause);
      return undefined;
    }
  }

  /** Deletes an unknown or bad file (§10.6, task 12.6). */
  async delete(path: string): Promise<BiosChangeResult | undefined> {
    const rootPath = this.#store.rootPath();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('bios:delete', { rootPath, path });
    } catch (cause) {
      this.#report('Could not delete that file', cause);
      return undefined;
    }
  }

  /** Reveals a BIOS file in the OS file manager (§10.6, reuses task 8.7). */
  async reveal(path: string): Promise<void> {
    try {
      await this.#ipc.invoke('shell:reveal', { path });
    } catch (cause) {
      this.#report('Could not reveal that file', cause);
    }
  }

  #isOpen(rootPath: string): boolean {
    const open = this.#store.rootPath();
    return open !== undefined && samePath(open, rootPath);
  }

  #report(summary: string, cause: unknown): void {
    this.#errors.report(
      summary,
      cause instanceof IpcCallError
        ? cause.toIpcError()
        : { code: 'unknown', message: 'Unexpected failure.' },
    );
  }
}
