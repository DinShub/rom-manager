import { Injectable, computed, inject, signal } from '@angular/core';

import { IpcCallError, isIpcError } from '../../../shared/ipc/errors';
import type {
  OrphanCleanupRequest,
  OrphanCleanupResult,
  ScanExportTargetResult,
} from '../../../shared/ipc/contract';
import type {
  LibraryScanMode,
  LibraryScanOutcome,
  LibraryScanResult,
} from '../../../shared/ipc/tasks';
import type {
  LibraryExportPayload,
  LibraryImportPayload,
  MuosExportPayloadOptions,
} from '../../../shared/ipc/tasks';
import { describeChanges } from '../../../shared/library/diff';
import type { LibraryChangeSummary } from '../../../shared/library/diff';
import { planExport } from '../../../shared/library/export-plan';
import type {
  ExportFormat,
  ExportOptions,
  ExportPlan,
  ExportScope,
  ExportTarget,
} from '../../../shared/library/export-plan';
import { planMuosExport } from '../../../shared/muos/muos-plan';
import type { MuosExportOptions } from '../../../shared/muos/muos-plan';
import type {
  CollisionMode,
  ImportOverride,
  ImportPlan,
} from '../../../shared/library/import-plan';
import { planRomOperation } from '../../../shared/library/file-ops';
import type { RomOperationPlan, RomOperationRequest } from '../../../shared/library/file-ops';
import type { GamelistLocation } from '../../../shared/library/layout';
import { gameKey } from '../../../shared/library/library-index';
import type { GameRef, IndexedGame } from '../../../shared/library/library-index';
import { markManualFields } from '../../../shared/library/gamelist';
import type { MediaType } from '../../../shared/library/media';
import type { GameMetadata, LibraryRoot } from '../../../shared/library/model';
import { samePath } from '../../../shared/library/paths';
import type { GameFreshness } from '../../../shared/library/staleness';
import { defaultSettings } from '../../../shared/settings/settings';
import type { AppSettings, SettingsPatch } from '../../../shared/settings/settings';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryStore } from './library-store';
import { applyMetadataPatch, diffMetadata } from './metadata-patch';

/**
 * A change to one game's metadata, applied to that metadata as it stands when
 * the write runs (M3). It must be a patch — set these fields, add to that list —
 * so that applying it to a copy that already has it changes nothing.
 */
export type MetadataUpdate = (current: GameMetadata) => GameMetadata;

/** One game's part of a batch write: the new state as the caller saw it, or a change. */
export type MetadataEdit =
  | { readonly game: IndexedGame | GameRef; readonly metadata: GameMetadata }
  | { readonly game: IndexedGame | GameRef; readonly update: MetadataUpdate };

/**
 * Turns "the new state, as I saw it" into a change: the fields that differ
 * from the game's metadata as the caller had it. A bare `GameRef` carries no
 * metadata to compare with, so for one the given state is taken whole, as the
 * write contract always said.
 */
function updateTowards(game: IndexedGame | GameRef, metadata: GameMetadata): MetadataUpdate {
  if (!('metadata' in game)) {
    return () => metadata;
  }
  const patch = diffMetadata(game.metadata, metadata);
  return (current) => applyMetadataPatch(current, patch);
}

/**
 * A hand edit as the main process will store it: with the fields it changed
 * marked as set by hand. The next write in a burst is built on this, and without
 * the marks an undo in the same burst would write them away.
 */
function withManualMarks(update: MetadataUpdate): MetadataUpdate {
  return (current) => {
    const next = { ...update(current) };
    const marks = markManualFields(current, next);
    if (marks === undefined) {
      delete next.manualFields;
    } else {
      next.manualFields = marks;
    }
    return next;
  };
}

/** The full set of choices for starting an export — the ES-DE and muOS options together. */
export interface StartExportOptions extends ExportOptions {
  /** Which layout to write; defaults to ES-DE (§18.12). */
  readonly format?: ExportFormat;
  /** muOS-only options, carried only when `format` is `muos`. */
  readonly muos?: MuosExportPayloadOptions;
}

function push<T>(lists: Map<string, T[]>, key: string, value: T): void {
  const list = lists.get(key);
  if (list === undefined) {
    lists.set(key, [value]);
  } else {
    list.push(value);
  }
}

function drop<T>(lists: Map<string, T[]>, key: string, value: T): void {
  const rest = (lists.get(key) ?? []).filter((entry) => entry !== value);
  if (rest.length === 0) {
    lists.delete(key);
  } else {
    lists.set(key, rest);
  }
}

/** What a finished rescan reports, for the indicator in the UI (task 3.7). */
export interface RescanReport {
  readonly outcome: LibraryScanOutcome;
  readonly summary: LibraryChangeSummary;
  readonly description: string;
  readonly durationMs: number;
  readonly scannedAt: string;
}

/**
 * Drives the library: opening a root, the startup flow, and every rescan
 * (§5.4–§5.6, tasks 3.6–3.9, 3.12).
 *
 * The order in §5.4 is the whole design: render from the index *first*, then
 * rescan in the background, then patch. The user sees their library in the time
 * it takes to parse one JSON file, and never waits on a directory walk again.
 */
@Injectable({ providedIn: 'root' })
export class LibraryService {
  readonly #ipc = inject(IpcService);
  readonly #tasks = inject(TaskService);
  readonly #errors = inject(AppErrorService);
  readonly store = inject(LibraryStore);

  readonly settings = signal<AppSettings>(defaultSettings());
  readonly root = signal<LibraryRoot | undefined>(undefined);
  readonly scan = signal<TaskRun | undefined>(undefined);
  readonly lastRescan = signal<RescanReport | undefined>(undefined);
  /** True while a root is being opened — the dialog and validation round trip. */
  readonly opening = signal(false);
  /** True while the index is being read, before anything can be rendered. */
  readonly loading = signal(false);

  readonly libraryRoot = computed(() => this.settings().libraryRoot);
  readonly recentRoots = computed(() => this.settings().recentRoots);
  /** The open library, whether or not its index has been read yet. */
  readonly currentRoot = computed(
    () => this.root()?.path ?? this.store.rootPath() ?? this.libraryRoot(),
  );
  readonly scanning = computed(() => {
    const run = this.scan();
    return run !== undefined && !run.finished();
  });
  /** A first scan blocks the UI; a rescan is background work (§5.4). */
  readonly firstScan = computed(() => this.scanning() && !this.store.loaded());

  /** The scope of the running scan, so its completion can settle the right rows. */
  #scanScope: readonly string[] | undefined;
  /** The library the running scan walks — a result for any other is not ours to apply. */
  #scanRoot: string | undefined;
  /** A rescan asked for while one was running; always incremental. */
  #pendingRescan: readonly string[] | undefined;
  #watching = false;

  /** The tail of the metadata write queue (M3): one write in flight at a time. */
  #metadataQueue: Promise<unknown> = Promise.resolve();
  /** Writes queued or running; the sent log below is dropped when this reaches 0. */
  #metadataWrites = 0;
  /** Updates written since the queue last went idle, per game, re-applied to each later write. */
  readonly #metadataSent = new Map<string, MetadataUpdate[]>();
  /** Updates still waiting their turn, per game — ahead of the disk, but already made. */
  readonly #metadataWaiting = new Map<string, MetadataUpdate[]>();

  /** Reads settings, renders the stored index, then rescans (§5.4). */
  async load(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    this.#watchForChanges();
    try {
      this.settings.set(await this.#ipc.invoke('settings:read', undefined));
    } catch (cause) {
      this.#report('Could not read your settings', cause);
      return;
    }

    const rootPath = this.libraryRoot();
    if (rootPath !== undefined) {
      await this.#openIndexed(rootPath);
    }
  }

  /** Native folder picker → validate → persist → index → scan (§5.3 steps 1–3). */
  async chooseRoot(): Promise<void> {
    this.opening.set(true);
    try {
      const { path } = await this.#ipc.invoke('library:choose-root', undefined);
      if (path !== undefined) {
        await this.#open(path);
      }
    } catch (cause) {
      this.#report('Could not open the folder picker', cause);
    } finally {
      this.opening.set(false);
    }
  }

  /** Re-opens a remembered library. */
  async openRoot(path: string): Promise<void> {
    this.opening.set(true);
    try {
      await this.#open(path);
    } finally {
      this.opening.set(false);
    }
  }

  async forgetRoot(path: string): Promise<void> {
    try {
      const open = this.currentRoot();
      const settings = await this.#ipc.invoke('library:forget-root', { path });
      this.settings.set(settings);
      if (open !== undefined && samePath(open, path)) {
        // A scan of a library the app no longer has open would only land its
        // result on whatever is opened next (M1).
        this.#cancelScanUnless(undefined);
        this.#pendingRescan = undefined;
        this.root.set(undefined);
        this.store.clear();
        this.lastRescan.set(undefined);
      }
    } catch (cause) {
      this.#report('Could not update your recent libraries', cause);
    }
  }

  /** The **Rescan** action (task 3.8) — incremental, reusing the index. */
  rescan(): void {
    this.#startScan({ mode: 'incremental' });
  }

  /** The **Rebuild index** action (task 3.8) — from scratch, trusting nothing. */
  rebuild(): void {
    this.#startScan({ mode: 'rebuild' });
  }

  /** Per-system rescan (task 3.9) — leaves every other system untouched. */
  rescanSystem(systemKey: string): void {
    this.#startScan({ mode: 'incremental', systems: [systemKey] });
  }

  cancelScan(): void {
    void this.scan()?.cancel();
  }

  /**
   * Writes one game's metadata to `gamelist.xml` (§6, tasks 4.3 and 4.6) —
   * the seam Phase 6's inline editing and Phase 7's scraper both write through.
   *
   * `metadata` is the game's new state as the caller saw it: a field left out
   * of it that `game.metadata` had is cleared. Only the fields that differ
   * from `game.metadata` are written, on top of the game's metadata as it
   * stands when the write runs — see {@link updateMetadata}. Set `manual` when
   * a person typed it, so a later scrape leaves it alone. The store updates
   * itself from the `library:patched` event the write triggers, so nothing here
   * has to rescan.
   */
  async saveMetadata(
    game: IndexedGame | GameRef,
    metadata: GameMetadata,
    options: { manual?: boolean } = {},
  ): Promise<IndexedGame | undefined> {
    return this.updateMetadata(game, updateTowards(game, metadata), options);
  }

  /**
   * Writes one game's metadata as a change to whatever it is when the write
   * runs (review 2026-12, M3).
   *
   * The main process replaces a game's metadata wholesale, so a write built
   * from a stale copy drops every change made since — and two quick clicks
   * (star, then Kids) are enough to make the copy stale. So metadata writes go
   * out one at a time, and each is built when its turn comes: from the store's
   * metadata for the game, with every write already sent since the queue last
   * went idle applied over it again. That last part covers the store not yet
   * having caught up with a write it is about to hear about; every update is a
   * patch (set this, add that), so applying one twice changes nothing.
   */
  async updateMetadata(
    game: IndexedGame | GameRef,
    update: MetadataUpdate,
    options: { manual?: boolean } = {},
  ): Promise<IndexedGame | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }

    const key = gameKey(game);
    const landed = options.manual === true ? withManualMarks(update) : update;
    push(this.#metadataWaiting, key, landed);
    return this.#serialiseMetadata(async () => {
      try {
        const result = await this.#ipc.invoke('library:write-metadata', {
          rootPath,
          system: game.system,
          romPath: game.romPath,
          metadata: update(this.#latestMetadata(game)),
          ...(options.manual === true ? { manual: true } : {}),
        });
        push(this.#metadataSent, key, landed);
        return result.game;
      } catch (cause) {
        this.#report('Could not save those details', cause);
        return undefined;
      } finally {
        drop(this.#metadataWaiting, key, landed);
      }
    });
  }

  /**
   * Writes several games' metadata in one call, patching the index once (§8.6,
   * task 17.7) — the batch seam Normalize uses so a whole-library pass does not
   * rewrite the index per game. Returns how many were written (games the index
   * still knows), or `undefined` on failure. Like every edit, the store patches
   * the index and the `library:patched` event settles the store, so no rescan.
   *
   * Queued and composed exactly like {@link updateMetadata}: an edit is either
   * the new state as the caller saw it (`metadata`) or a change to apply to the
   * state as it then is (`update`) — the second is what a list field such as
   * `collections` needs, where two quick additions must both survive.
   */
  async saveMetadataBatch(
    edits: readonly MetadataEdit[],
    options: { manual?: boolean } = {},
  ): Promise<number | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    if (edits.length === 0) {
      return 0;
    }
    const updates = edits.map((edit) => {
      const update = 'update' in edit ? edit.update : updateTowards(edit.game, edit.metadata);
      return {
        game: edit.game,
        update,
        landed: options.manual === true ? withManualMarks(update) : update,
      };
    });
    for (const { game, landed } of updates) {
      push(this.#metadataWaiting, gameKey(game), landed);
    }

    return this.#serialiseMetadata(async () => {
      try {
        const result = await this.#ipc.invoke('library:write-metadata-batch', {
          rootPath,
          edits: updates.map(({ game, update }) => ({
            system: game.system,
            romPath: game.romPath,
            metadata: update(this.#latestMetadata(game)),
            ...(options.manual === true ? { manual: true } : {}),
          })),
        });
        for (const { game, landed } of updates) {
          push(this.#metadataSent, gameKey(game), landed);
        }
        return result.written;
      } catch (cause) {
        this.#report('Could not save those names', cause);
        return undefined;
      } finally {
        for (const { game, landed } of updates) {
          drop(this.#metadataWaiting, gameKey(game), landed);
        }
      }
    });
  }

  /**
   * Opens the native picker for a local artwork/video/manual file (§8.3, task
   * 6.5). Returns the chosen path, or `undefined` when the user cancelled — the
   * copy is a deliberate, confirmable second step, never a side effect of
   * picking.
   */
  async chooseMediaFile(type: MediaType): Promise<string | undefined> {
    try {
      const { path } = await this.#ipc.invoke('library:choose-media-file', { type });
      return path;
    } catch (cause) {
      this.#report('Could not open the file picker', cause);
      return undefined;
    }
  }

  /**
   * Copies a local file into a game's media slot (§8.3, task 6.5). Like every
   * edit, the store updates itself from the `library:patched` event the write
   * triggers, so nothing here has to rescan.
   */
  async replaceMedia(
    game: IndexedGame | GameRef,
    type: MediaType,
    sourcePath: string,
  ): Promise<IndexedGame | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      const result = await this.#ipc.invoke('library:replace-media', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        type,
        sourcePath,
      });
      return result.game;
    } catch (cause) {
      this.#report('Could not import that artwork', cause);
      return undefined;
    }
  }

  /** Deletes one media file for a game (§8.3, task 6.6). */
  async deleteMedia(
    game: IndexedGame | GameRef,
    type: MediaType,
  ): Promise<IndexedGame | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      const result = await this.#ipc.invoke('library:delete-media', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        type,
      });
      return result.game;
    } catch (cause) {
      this.#report('Could not delete that file', cause);
      return undefined;
    }
  }

  /**
   * Previews a ROM file operation against the held index (§8.4, task 8.5).
   *
   * The plan is pure and computed from the same code the main process runs, so
   * the confirmation dialog lists exactly the files that will change without a
   * round trip — and a name collision or a bad target is caught here, before
   * anything is confirmed. `error` carries the reason a plan could not be built.
   */
  planOperation(operation: RomOperationRequest): { plan?: RomOperationPlan; error?: string } {
    const index = this.store.index();
    if (index === undefined) {
      return { error: 'No library is open.' };
    }
    try {
      return { plan: planRomOperation(index, operation) };
    } catch (cause) {
      return { error: isIpcError(cause) ? cause.message : 'That change is not possible.' };
    }
  }

  /** Renames a ROM and every file joined to it (§8.4, task 8.2). */
  async renameRom(game: IndexedGame | GameRef, newName: string): Promise<IndexedGame | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      const result = await this.#ipc.invoke('library:rename-rom', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        newName,
      });
      return result.game;
    } catch (cause) {
      this.#report('Could not rename that ROM', cause);
      return undefined;
    }
  }

  /** Moves a ROM — with its media and gamelist entry — to another system (task 8.3). */
  async moveRom(
    game: IndexedGame | GameRef,
    targetSystem: string,
  ): Promise<IndexedGame | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      const result = await this.#ipc.invoke('library:move-rom', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        targetSystem,
      });
      return result.game;
    } catch (cause) {
      this.#report('Could not move that ROM', cause);
      return undefined;
    }
  }

  /** Deletes a ROM, optionally with its media and gamelist entry (task 8.4). */
  async deleteRom(
    game: IndexedGame | GameRef,
    options: { deleteMedia: boolean; deleteGamelistEntry: boolean },
  ): Promise<boolean> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return false;
    }
    try {
      await this.#ipc.invoke('library:delete-rom', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        deleteMedia: options.deleteMedia,
        deleteGamelistEntry: options.deleteGamelistEntry,
      });
      return true;
    } catch (cause) {
      this.#report('Could not delete that ROM', cause);
      return false;
    }
  }

  /** Removes the orphan media and gamelist entries the user chose (task 8.6). */
  async cleanupOrphans(
    selection: Omit<OrphanCleanupRequest, 'rootPath'>,
  ): Promise<OrphanCleanupResult | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('library:cleanup-orphans', { rootPath, ...selection });
    } catch (cause) {
      this.#report('Could not clean up those files', cause);
      return undefined;
    }
  }

  /** Shows a file in the OS file manager — Reveal in Explorer (§8.4, task 8.7). */
  async reveal(path: string): Promise<void> {
    try {
      await this.#ipc.invoke('shell:reveal', { path });
    } catch (cause) {
      this.#report('Could not reveal that file', cause);
    }
  }

  /**
   * Previews an ES-DE export against the held index (§9, task 9.1). Pure and
   * computed from the same code the main process runs, so the wizard can show the
   * exact game and file counts without a round trip — the plan it shows is the
   * plan that will run.
   */
  planExport(scope: ExportScope, options: ExportOptions = {}): ExportPlan | undefined {
    const index = this.store.index();
    return index === undefined ? undefined : planExport(index, scope, options);
  }

  /**
   * Previews a muOS export against the held index (§18, task 16.5), the same pure
   * plan the main process runs — so the wizard shows the exact counts *and* the
   * preflight (§18.9) with no round trip.
   */
  planMuosExport(scope: ExportScope, options: MuosExportOptions = {}): ExportPlan | undefined {
    const index = this.store.index();
    return index === undefined ? undefined : planMuosExport(index, scope, options);
  }

  /**
   * Scans a card an export would sync into, resolving this scope's plan against
   * it for the confirmation (§19.2, §19.5). Bounded and fast — an invoke, not a
   * task — so the wizard can preview the resolved paths and the new/present diff
   * before committing. The returned profile is overwrite-independent, so the
   * wizard re-derives the diff for either overwrite without re-scanning.
   */
  async scanExportTarget(
    path: string,
    format: ExportFormat,
    scope: ExportScope,
    options: { overwrite?: boolean; includeBios?: boolean; muos?: MuosExportPayloadOptions } = {},
  ): Promise<ScanExportTargetResult | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('export:scan-target', {
        rootPath,
        path,
        format,
        scope,
        overwrite: options.overwrite === true,
        ...(options.includeBios ? { includeBios: true } : {}),
        ...(options.muos ? { muos: options.muos } : {}),
      });
    } catch (cause) {
      this.#report('Could not scan the card', cause);
      return undefined;
    }
  }

  /** Native folder picker for a direct-copy export target (§9, task 9.4). */
  async chooseExportDirectory(): Promise<string | undefined> {
    try {
      const { path } = await this.#ipc.invoke('export:choose-directory', undefined);
      return path;
    } catch (cause) {
      this.#report('Could not open the folder picker', cause);
      return undefined;
    }
  }

  /** Native save dialog for a zip export target (§9, task 9.5). */
  async chooseExportArchive(suggestedName?: string): Promise<string | undefined> {
    try {
      const { path } = await this.#ipc.invoke(
        'export:choose-archive',
        suggestedName === undefined ? {} : { suggestedName },
      );
      return path;
    } catch (cause) {
      this.#report('Could not open the save dialog', cause);
      return undefined;
    }
  }

  /**
   * Starts an export as a cancellable task (§9, tasks 9.4–9.7). Returns the run
   * so the wizard can show streamed progress and the end-of-run summary, exactly
   * as the scan flow does — the work runs in the main process, never on the UI
   * thread. `undefined` when no library is open.
   */
  startExport(
    scope: ExportScope,
    target: ExportTarget,
    overwrite: boolean,
    options: StartExportOptions = {},
  ): TaskRun | undefined {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    const payload: LibraryExportPayload = {
      rootPath,
      scope,
      target,
      overwrite,
      ...(options.format ? { format: options.format } : {}),
      ...(options.includeBios ? { includeBios: true } : {}),
      ...(options.includeUnidentifiedBios ? { includeUnidentifiedBios: true } : {}),
      ...(options.format === 'muos' && options.muos ? { muos: options.muos } : {}),
    };
    return this.#tasks.start('library:export', payload);
  }

  // ── Adding games — import (§8.5, tasks 14.7) ──────────────────────────────

  /** Multi-select native picker for ROMs/archives to import. */
  async chooseImportFiles(): Promise<string[]> {
    try {
      const { paths } = await this.#ipc.invoke('library:choose-import', undefined);
      return [...paths];
    } catch (cause) {
      this.#report('Could not open the file picker', cause);
      return [];
    }
  }

  /** Native folder picker for a folder of ROMs to import (recursed). */
  async chooseImportFolder(): Promise<string | undefined> {
    try {
      const { path } = await this.#ipc.invoke('library:choose-import-folder', undefined);
      return path;
    } catch (cause) {
      this.#report('Could not open the folder picker', cause);
      return undefined;
    }
  }

  /**
   * Peeks the chosen files (listing each archive in the main process) and returns
   * the import preview plan (§8.5). Unlike the export/rename plans, this needs a
   * round trip because only the main process can read an archive's contents.
   */
  async planImport(
    paths: readonly string[],
    overrides: readonly ImportOverride[] = [],
    defaultCollision: CollisionMode = 'skip',
  ): Promise<ImportPlan | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined || paths.length === 0) {
      return undefined;
    }
    try {
      const { plan } = await this.#ipc.invoke('library:plan-import', {
        rootPath,
        paths,
        overrides,
        defaultCollision,
      });
      return plan;
    } catch (cause) {
      this.#report('Could not read those files', cause);
      return undefined;
    }
  }

  /**
   * Runs the import as a cancellable task (§8.5, task 14.6). The main process
   * re-plans with these overrides and places each game, patching the index as it
   * goes (§8.5.5), so the grid fills live. `undefined` when no library is open.
   */
  startImport(
    paths: readonly string[],
    overrides: readonly ImportOverride[] = [],
    defaultCollision: CollisionMode = 'skip',
  ): TaskRun | undefined {
    const rootPath = this.currentRoot();
    if (rootPath === undefined || paths.length === 0) {
      return undefined;
    }
    const payload: LibraryImportPayload = { rootPath, paths, overrides, defaultCollision };
    return this.#tasks.start('library:import', payload);
  }

  /** The absolute path of a dropped file, for drag-and-drop import (task 14.7). */
  pathForFile(file: File): string | undefined {
    return this.#ipc.pathForFile(file);
  }

  /**
   * Points the app at a different gamelist folder (§6, task 4.5), then rescans
   * — the metadata every pane shows comes from the files that folder holds.
   */
  async setGamelistLocation(location: GamelistLocation): Promise<boolean> {
    try {
      this.settings.set(await this.#ipc.invoke('settings:set-gamelist-location', location));
      this.rescan();
      return true;
    } catch (cause) {
      this.#report('Could not change where gamelists are kept', cause);
      return false;
    }
  }

  /**
   * Applies a settings-page change — library watching, the region chain, the
   * thumbnail cache folder (task 10.1). Returns true on success so the settings
   * view can confirm. None of these need a rescan: a scrape reads the region
   * chain fresh, and the cache reconfigures itself in the main process.
   */
  async updateSettings(patch: SettingsPatch): Promise<boolean> {
    try {
      this.settings.set(await this.#ipc.invoke('settings:update', patch));
      return true;
    } catch (cause) {
      this.#report('Could not save that setting', cause);
      return false;
    }
  }

  /** Native folder picker for a settings path — the thumbnail cache folder (10.1). */
  async chooseDirectory(title?: string): Promise<string | undefined> {
    try {
      const { path } = await this.#ipc.invoke(
        'settings:choose-directory',
        title === undefined ? {} : { title },
      );
      return path;
    } catch (cause) {
      this.#report('Could not open the folder picker', cause);
      return undefined;
    }
  }

  /** Empties the on-disk thumbnail cache (task 10.1). Returns files removed. */
  async clearThumbnailCache(): Promise<number | undefined> {
    try {
      const { cleared } = await this.#ipc.invoke('settings:clear-thumbnail-cache', undefined);
      return cleared;
    } catch (cause) {
      this.#report('Could not clear the thumbnail cache', cause);
      return undefined;
    }
  }

  /**
   * Re-stats a game before the app acts on it (§5.6, task 3.12).
   *
   * A game that no longer matches its index entry is flagged in the store and
   * its system is rescanned, so the mismatch is corrected rather than merely
   * reported. The caller still gets the truth to act on immediately.
   */
  async verify(game: IndexedGame | GameRef): Promise<GameFreshness | undefined> {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }

    try {
      const { freshness } = await this.#ipc.invoke('library:check-game', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
      });
      if (freshness.stale) {
        this.store.markStale(game);
        this.#ipc.log('info', 'Index entry is out of date; rescanning its system', {
          system: game.system,
          romPath: game.romPath,
          state: freshness.state,
        });
        this.rescanSystem(game.system);
      }
      return freshness;
    } catch (cause) {
      this.#report('Could not check that file', cause);
      return undefined;
    }
  }

  async #open(path: string): Promise<void> {
    try {
      const { root, settings } = await this.#ipc.invoke('library:open-root', { path });
      this.root.set(root);
      this.settings.set(settings);
      await this.#openIndexed(root.path);
    } catch (cause) {
      this.#report('That folder is not a ROM library', cause);
    }
  }

  /** §5.4 steps 1–2: render whatever is stored, then rescan behind it. */
  async #openIndexed(rootPath: string): Promise<void> {
    const held = this.store.rootPath();
    if (held !== undefined && !samePath(held, rootPath)) {
      this.store.clear();
      // Its systems are not this library's, which gets a scan of its own below.
      this.#pendingRescan = undefined;
    }
    // The previous library's scan is still walking its tree; stop it, and the
    // new library's scan below queues behind it and starts once it has (M1).
    this.#cancelScanUnless(rootPath);
    this.lastRescan.set(undefined);
    this.loading.set(true);
    try {
      const { index } = await this.#ipc.invoke('library:read-index', { path: rootPath });
      // The user may have moved on to another library while this was read.
      if (this.#isOpen(rootPath)) {
        this.store.setIndex(index);
      }
    } catch (cause) {
      // No index is a normal state, not a failure — the scan below covers it.
      this.#ipc.log('warn', 'Could not read the library index', { cause: String(cause) });
    } finally {
      this.loading.set(false);
    }

    if (this.#isOpen(rootPath)) {
      this.#startScan({ mode: 'incremental' });
    }
  }

  /** Cancels the running scan unless it walks `keep` — any scan, with nothing to keep (M1). */
  #cancelScanUnless(keep: string | undefined): void {
    const scanned = this.#scanRoot;
    if (
      this.scanning() &&
      scanned !== undefined &&
      (keep === undefined || !samePath(scanned, keep))
    ) {
      void this.scan()?.cancel();
    }
  }

  #startScan(options: { mode: LibraryScanMode; systems?: readonly string[] }): void {
    const rootPath = this.currentRoot();
    if (rootPath === undefined) {
      return;
    }
    if (this.scanning()) {
      // One scan at a time: a second walk of the same tree would only slow the
      // first one down. Watcher-driven scopes are merged into a follow-up.
      this.#pendingRescan = mergeScopes(this.#pendingRescan, options.systems);
      return;
    }

    this.#scanScope = options.systems;
    this.#scanRoot = rootPath;
    const run = this.#tasks.start('library:scan', {
      rootPath,
      mode: options.mode,
      ...(options.systems === undefined ? {} : { systems: options.systems }),
      ...(this.store.revision() === undefined ? {} : { baseRevision: this.store.revision() }),
    });
    this.scan.set(run);

    run.completion.then(
      (result) => {
        void this.#applyScan(result as LibraryScanResult).catch((cause: unknown) => {
          this.#report('Could not apply the scan result', cause);
        });
      },
      (cause: unknown) => {
        // Cancellation is a normal outcome; the run's own signals carry it.
        if (!(cause instanceof IpcCallError) || cause.code !== 'cancelled') {
          this.#ipc.log('warn', 'Library scan did not finish', { cause: String(cause) });
        }
        this.#scanScope = undefined;
        this.#runPending();
      },
    );
  }

  /** §5.4 step 3 — patch in place, or take the whole index when told to. */
  async #applyScan(result: LibraryScanResult): Promise<void> {
    const scope = this.#scanScope;
    this.#scanScope = undefined;

    if (!this.#isOpen(result.rootPath)) {
      // A scan of the library the user has since left: its index or diff
      // describes another tree, and applied here it would put library A's games
      // under library B's header (M1). The queue still moves on.
      this.#ipc.log('info', 'Ignoring a scan result for a library that is no longer open', {
        rootPath: result.rootPath,
      });
      this.#runPending();
      return;
    }

    if (result.index !== undefined) {
      this.store.setIndex(result.index);
    } else if (result.diff === undefined || !this.store.applyDiff(result.diff)) {
      // The renderer's base drifted from the main process's; rather than patch
      // the wrong thing, ask for the index as it now stands.
      this.#ipc.log('info', 'Reloading the library index after a revision mismatch', {
        held: this.store.revision(),
        expected: result.diff?.baseRevision,
      });
      await this.#reloadIndex(result.rootPath);
    }

    // The reload above is a round trip, long enough to have switched libraries in.
    if (this.#isOpen(result.rootPath)) {
      this.store.clearStale(scope);
      this.lastRescan.set({
        outcome: result.outcome,
        summary: result.summary,
        description: describeChanges(result.summary),
        durationMs: result.durationMs,
        scannedAt: result.scannedAt,
      });
    }
    this.#runPending();
  }

  async #reloadIndex(rootPath: string): Promise<void> {
    try {
      const { index } = await this.#ipc.invoke('library:read-index', { path: rootPath });
      // The answer can arrive after the user moved to another library; one
      // library's index must never be adopted under another's header (M1).
      if (this.#isOpen(rootPath)) {
        this.store.setIndex(index);
      }
    } catch (cause) {
      this.#report('Could not read the library index', cause);
    }
  }

  /** Runs one metadata write after every write queued before it has settled (M3). */
  #serialiseMetadata<T>(write: () => Promise<T>): Promise<T> {
    this.#metadataWrites++;
    const run = this.#metadataQueue.then(write);
    const settled = (): void => {
      this.#metadataWrites--;
      if (this.#metadataWrites === 0) {
        // Idle: everything sent has long since come back as a patch, so the
        // store is the whole truth again.
        this.#metadataSent.clear();
      }
    };
    this.#metadataQueue = run.then(settled, settled);
    return run;
  }

  /**
   * A game's metadata as the next write should start from: the store's copy,
   * with the writes already sent in this burst applied over it again (M3).
   */
  #latestMetadata(game: IndexedGame | GameRef): GameMetadata {
    const key = gameKey(game);
    const stored =
      this.store.gamesFor(game.system).find((entry) => gameKey(entry) === key)?.metadata ??
      ('metadata' in game ? game.metadata : {});
    return (this.#metadataSent.get(key) ?? []).reduce(
      (metadata, update) => update(metadata),
      stored,
    );
  }

  /**
   * A game's metadata with every edit made so far, whether or not it has reached
   * the disk yet. What a new edit should be compared with, since the store only
   * catches up once each write has been answered.
   */
  currentMetadata(game: IndexedGame | GameRef): GameMetadata {
    return (this.#metadataWaiting.get(gameKey(game)) ?? []).reduce(
      (metadata, update) => update(metadata),
      this.#latestMetadata(game),
    );
  }

  /** Task 3.13 — the library changed on disk while the app was open. */
  #watchForChanges(): void {
    if (this.#watching) {
      return;
    }
    this.#watching = true;
    this.#ipc.listen('library:changed', (notice) => {
      if (!this.#isOpen(notice.rootPath)) {
        return;
      }
      this.#startScan({
        mode: 'incremental',
        ...(notice.systems.length === 0 ? {} : { systems: notice.systems }),
      });
    });

    // Task 3.10 — a write the app made, already applied to the stored index.
    this.#ipc.listen('library:patched', (notice) => {
      if (this.#isOpen(notice.rootPath) && !this.store.applyDiff(notice.diff)) {
        void this.#reloadIndex(notice.rootPath);
      }
    });
  }

  #isOpen(rootPath: string): boolean {
    const open = this.currentRoot();
    return open !== undefined && samePath(open, rootPath);
  }

  #runPending(): void {
    const systems = this.#pendingRescan;
    if (systems === undefined) {
      return;
    }
    this.#pendingRescan = undefined;
    this.#startScan({ mode: 'incremental', ...(systems.length === 0 ? {} : { systems }) });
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

/**
 * Folds a scan request into whatever is already queued. An empty list means
 * "the whole library", so it swallows any narrower scope rather than losing it.
 */
function mergeScopes(
  pending: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): readonly string[] {
  const next = incoming ?? [];
  if (pending === undefined) {
    return next;
  }
  return pending.length === 0 || next.length === 0 ? [] : [...new Set([...pending, ...next])];
}
