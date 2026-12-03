import { Injectable, computed, inject, signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import { pathKey } from '../../../shared/library/paths';
import { describeCoreMismatch, describeGameSaves } from '../../../shared/sync/save-layout';
import type { GameSaves } from '../../../shared/sync/save-layout';
import type { MigrateSavesResult, SaveScanResult, SyncStatus } from '../../../shared/sync/sync-ipc';
import type { SyncSettingsPatch } from '../../../shared/sync/sync-settings';
import { describePresence, describeSaveConflict } from '../../../shared/sync/sync-status';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { LibraryService } from '../library/library.service';
import { NotificationService } from '../ui/notification.service';

/**
 * The renderer's window onto save syncing (§23.14, task 27.8).
 *
 * Thin, like `UpdateService`: it holds what the main process answered, renders
 * the pure descriptions in `src/shared/sync/` rather than repeating them, and
 * drives the invokes. Nothing here decides anything — including whether a
 * missing Syncthing is a problem, which it is not (§23.1).
 *
 * Deliberately **not** loaded eagerly. Probing means filesystem reads and an
 * HTTP call, and the overwhelming majority of sessions never open this panel, so
 * the first `refresh()` is the one the user asks for by opening Settings.
 */
@Injectable({ providedIn: 'root' })
export class SyncService {
  readonly #ipc = inject(IpcService);
  readonly #errors = inject(AppErrorService);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);

  readonly #status = signal<SyncStatus | undefined>(undefined);
  readonly status = this.#status.asReadonly();
  readonly #busy = signal(false);
  readonly busy = this.#busy.asReadonly();
  readonly #saves = signal<SaveScanResult | undefined>(undefined);
  readonly saves = this.#saves.asReadonly();

  /** The persisted block, shared with Settings so the two cannot disagree. */
  readonly settings = computed(() => this.#library.settings().sync);

  readonly presence = computed(() => this.#status()?.presence);
  readonly presenceLine = computed(() => {
    const presence = this.presence();
    return presence === undefined ? '' : describePresence(presence);
  });
  readonly ready = computed(() => this.presence()?.status === 'ready');
  readonly notInstalled = computed(() => this.presence()?.status === 'not-installed');
  /** Where the app looked, so "not installed" is a next step rather than a dead end. */
  readonly searchedPaths = computed(() => {
    const presence = this.presence();
    return presence?.status === 'not-installed' ? presence.searched : [];
  });
  /** This PC's device id — shown monospace with a copy button (§23.11). */
  readonly myId = computed(() => {
    const presence = this.presence();
    return presence?.status === 'ready' ? presence.myId : undefined;
  });
  readonly sharedSavesPath = computed(() => this.#status()?.sharedSavesPath);
  /** Where saves and savestates go right now — two directories, always. */
  readonly saveDir = computed(() => this.#status()?.saveDir);
  readonly stateDir = computed(() => this.#status()?.stateDir);
  /** True when those are folders the user already had rather than ones the app made. */
  readonly adopted = computed(() => this.#status()?.adopted === true);
  readonly folder = computed(() => this.#status()?.folder);
  readonly folderProblems = computed(() => this.#status()?.folderProblems ?? []);
  readonly transfer = computed(() => this.#status()?.transfer);
  readonly peers = computed(() => this.#status()?.peers ?? []);
  /** Q31's offer: saves made before §23.3, with a preview and no automatic move. */
  readonly migration = computed(() => this.#status()?.migration);
  /**
   * A Syncthing setup the user already has that holds their saves (task 27.12).
   * When this is present it is the *only* thing the panel should offer — creating
   * a second folder beside a working one is never the better answer.
   */
  readonly adoption = computed(() => this.#status()?.adoption);
  /** True once the app is actually deciding where saves go. */
  readonly configured = computed(() => this.#status()?.configured === true);

  /** §23.9's maintenance views. */
  readonly orphanSaves = computed(() => this.#saves()?.orphans ?? []);
  readonly coreMismatches = computed(() => this.#saves()?.coreMismatches ?? []);
  readonly conflicts = computed(() => this.#saves()?.conflicts ?? []);

  /** `romPath` → what that game has, for the details pane (§23.9). */
  readonly savesByGame = computed(() => {
    const index = new Map<string, GameSaves>();
    for (const entry of this.#saves()?.matched ?? []) {
      index.set(pathKey(entry.romPath), entry);
    }
    return index;
  });

  /** The details pane's one line, or `undefined` for a game with nothing. */
  savesLineFor(romPath: string): string | undefined {
    return describeGameSaves(this.savesByGame().get(pathKey(romPath)));
  }

  readonly describeConflict = describeSaveConflict;
  readonly describeMismatch = describeCoreMismatch;

  constructor() {
    // §23.11's push: the whole status, because a discontinuity in Syncthing's
    // event ids resolves to one full re-read rather than a patched number.
    this.#ipc.listen('sync:changed', (status) => this.#status.set(status));
  }

  /**
   * Starts the event long poll while the panel is on screen, and stops it when
   * it leaves. Watching a folder nobody is looking at would be an open
   * connection kept for no reason.
   */
  async startWatching(): Promise<void> {
    const rootPath = this.#rootPath();
    if (rootPath === undefined) {
      return;
    }
    try {
      await this.#ipc.invoke('sync:watch', { rootPath });
    } catch {
      // A poll that could not start costs the panel its liveness and nothing
      // else — Check still works, and that is the whole fallback.
    }
  }

  async stopWatching(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      await this.#ipc.invoke('sync:unwatch', undefined);
    } catch {
      // Nothing to recover: the poll ends with the window regardless.
    }
  }

  /** Re-probes and re-reads everything the panel shows. */
  async refresh(): Promise<void> {
    const rootPath = this.#library.libraryRoot();
    if (rootPath === undefined || !this.#ipc.available()) {
      return;
    }
    this.#busy.set(true);
    try {
      this.#status.set(await this.#ipc.invoke('sync:status', { rootPath }));
    } catch (cause) {
      this.#report('Could not check Syncthing', cause);
    } finally {
      this.#busy.set(false);
    }
  }

  /** §23.9's bounded pass over the saves folder, joined to the library. */
  async scanSaves(): Promise<void> {
    const rootPath = this.#library.libraryRoot();
    if (rootPath === undefined || !this.#ipc.available()) {
      return;
    }
    try {
      this.#saves.set(await this.#ipc.invoke('sync:scan-saves', { rootPath }));
    } catch (cause) {
      this.#report('Could not read the saves folder', cause);
    }
  }

  /** Creates the saves folder, or adopts the one already covering the path. */
  async configureFolder(): Promise<void> {
    const rootPath = this.#rootPath();
    if (rootPath === undefined) {
      return;
    }
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('sync:configure-folder', { rootPath });
      if (result.ok) {
        this.#notify.success(result.message);
      } else {
        this.#notify.failure('Could not set up the saves folder', result.message);
      }
      for (const problem of result.problems) {
        // Reported, never corrected: an adopted folder belongs to whoever made it.
        this.#notify.info('The folder Syncthing already has', problem);
      }
      await this.refresh();
    } catch (cause) {
      this.#report('Could not set up the saves folder', cause);
    } finally {
      this.#busy.set(false);
    }
  }

  /** Takes the user's existing folders as the app's own — nothing moves. */
  async adopt(): Promise<void> {
    const rootPath = this.#rootPath();
    if (rootPath === undefined) {
      return;
    }
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('sync:adopt', { rootPath });
      if (result.ok) {
        this.#notify.success('Using your existing Syncthing folders', result.message);
        for (const problem of result.problems) {
          this.#notify.info('Worth knowing about that folder', problem);
        }
      } else {
        this.#notify.failure('Could not use the existing folders', result.message);
      }
      await this.refresh();
      await this.scanSaves();
    } catch (cause) {
      this.#report('Could not use the existing folders', cause);
    } finally {
      this.#busy.set(false);
    }
  }

  /** Writes the fenced ignore block, preserving the user's own lines (§23.8). */
  async writeIgnores(): Promise<void> {
    const rootPath = this.#rootPath();
    if (rootPath === undefined) {
      return;
    }
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('sync:write-ignores', { rootPath });
      if (result.ok) {
        this.#notify.success(result.message);
      } else {
        this.#notify.failure('Could not write the ignore patterns', result.message);
      }
      await this.refresh();
    } catch (cause) {
      this.#report('Could not write the ignore patterns', cause);
    } finally {
      this.#busy.set(false);
    }
  }

  /**
   * Adds the handheld and shares the folder — PC first (§23.11). Either from a
   * card in a reader, or from an id the user pasted off the device's screen.
   */
  async pair(request: { cardRoot?: string; deviceId?: string; name?: string }): Promise<void> {
    const rootPath = this.#rootPath();
    if (rootPath === undefined) {
      return;
    }
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('sync:pair', { rootPath, ...request });
      if (result.ok) {
        this.#notify.success('Paired with the handheld', result.message);
        if (result.check === 'mismatch') {
          // Honest about which id was used, since the derived one was wrong.
          this.#notify.info(
            'Used the id from the card’s own configuration',
            'The id derived from its certificate did not match, so the configured one was used.',
          );
        }
      } else {
        this.#notify.failure('Pairing did not complete', result.message);
      }
      await this.refresh();
    } catch (cause) {
      this.#report('Could not pair with the handheld', cause);
    } finally {
      this.#busy.set(false);
    }
  }

  /**
   * Q31: performed only here, only when the user accepts the preview.
   *
   * The toast follows what happened. It used to say "Moved your existing saves"
   * whatever the answer — including a run that moved nothing, or one that left
   * saves behind in a folder that is not synced (review M20).
   */
  async migrate(): Promise<MigrateSavesResult | undefined> {
    const rootPath = this.#rootPath();
    if (rootPath === undefined) {
      return undefined;
    }
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('sync:migrate-saves', { rootPath });
      if (result.moved === 0) {
        this.#notify.failure('No saves were moved', result.message);
      } else if (result.failed > 0) {
        this.#notify.failure('Some saves were not moved', result.message);
      } else {
        this.#notify.success('Moved your existing saves', result.message);
      }
      await this.refresh();
      return result;
    } catch (cause) {
      this.#report('Could not move the saves', cause);
      return undefined;
    } finally {
      this.#busy.set(false);
    }
  }

  /** Applies a change to the §23 block through the settings store. */
  async configure(patch: SyncSettingsPatch): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      this.#library.settings.set(await this.#ipc.invoke('sync:configure', patch));
      await this.refresh();
    } catch (cause) {
      this.#report('Could not save that setting', cause);
    }
  }

  /** Native folder picker for the shared saves folder, or for a muOS card. */
  async chooseDirectory(purpose: 'saves' | 'states' | 'card'): Promise<string | undefined> {
    if (!this.#ipc.available()) {
      return undefined;
    }
    try {
      const { path } = await this.#ipc.invoke('sync:choose-directory', { purpose });
      return path;
    } catch (cause) {
      this.#report('Could not open the folder picker', cause);
      return undefined;
    }
  }

  #rootPath(): string | undefined {
    const rootPath = this.#library.libraryRoot();
    return rootPath === undefined || !this.#ipc.available() ? undefined : rootPath;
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
