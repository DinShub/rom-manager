import { Injectable, computed, inject, signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { SyncthingAction, SyncthingOverview } from '../../../shared/sync/syncthing-overview';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { NotificationService } from '../ui/notification.service';

/**
 * The renderer's side of the Syncthing tab. It holds the last overview the main
 * process sent and passes one action at a time back; what any of it means is
 * decided in `src/shared/sync/syncthing-overview.ts`.
 */
@Injectable({ providedIn: 'root' })
export class SyncthingService {
  readonly #ipc = inject(IpcService);
  readonly #errors = inject(AppErrorService);
  readonly #notify = inject(NotificationService);

  readonly #overview = signal<SyncthingOverview | undefined>(undefined);
  readonly overview = this.#overview.asReadonly();
  readonly #busy = signal(false);
  readonly busy = this.#busy.asReadonly();

  readonly presence = computed(() => this.#overview()?.presence);
  readonly devices = computed(() => this.#overview()?.devices ?? []);
  readonly folders = computed(() => this.#overview()?.folders ?? []);

  constructor() {
    this.#ipc.listen('syncthing:changed', (overview) => this.#overview.set(overview));
  }

  /** Begins live updates; the first one arrives on its own. */
  async start(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      await this.#ipc.invoke('syncthing:watch', undefined);
    } catch (cause) {
      this.#report('Could not check Syncthing', cause);
    }
  }

  async stop(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      await this.#ipc.invoke('syncthing:unwatch', undefined);
    } catch {
      // Nothing to recover: the poll ends with the app regardless.
    }
  }

  /** True when it worked, so a dialog knows whether to close. */
  async act(action: SyncthingAction): Promise<boolean> {
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('syncthing:act', action);
      this.#overview.set(result.overview);
      if (result.ok) {
        this.#notify.success(result.message);
      } else {
        this.#notify.failure('Syncthing did not make that change', result.message);
      }
      return result.ok;
    } catch (cause) {
      this.#report('Could not change Syncthing', cause);
      return false;
    } finally {
      this.#busy.set(false);
    }
  }

  async ignoreLines(folderId: string): Promise<readonly string[] | undefined> {
    try {
      return (await this.#ipc.invoke('syncthing:ignores', { folderId })).lines;
    } catch {
      // The dialog says the patterns could not be read, in the place they belong.
      return undefined;
    }
  }

  async chooseFolder(): Promise<string | undefined> {
    try {
      return (await this.#ipc.invoke('sync:choose-directory', { purpose: 'folder' })).path;
    } catch (cause) {
      this.#report('Could not open the folder picker', cause);
      return undefined;
    }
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
