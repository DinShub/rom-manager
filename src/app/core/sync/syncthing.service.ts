import { Injectable, computed, inject, signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { SyncthingAction, SyncthingOverview } from '../../../shared/sync/syncthing-overview';
import type { SyncthingRemote } from '../../../shared/sync/syncthing-remote';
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

  /** Other machines the tab can switch to. */
  readonly #remotes = signal<readonly SyncthingRemote[]>([]);
  readonly remotes = this.#remotes.asReadonly();
  /** Whose Syncthing is on screen: a remote's id, or `undefined` for this PC. */
  readonly #target = signal<string | undefined>(undefined);
  readonly target = this.#target.asReadonly();
  /** This PC's own id, kept so it can be offered while looking at another machine. */
  readonly #localId = signal<string | undefined>(undefined);
  /** Machines whose IDs the app has, so linking two of them needs no copying. */
  readonly known = computed<readonly { readonly id: string; readonly name: string }[]>(() => {
    const localId = this.#localId();
    return [...(localId === undefined ? [] : [{ id: localId, name: 'This PC' }]), ...this.remotes()]
      .filter(({ id }) => id !== (this.target() ?? localId))
      .filter(({ id }) => !this.devices().some((device) => device.id === id));
  });

  readonly presence = computed(() => this.#overview()?.presence);
  readonly devices = computed(() => this.#overview()?.devices ?? []);
  readonly folders = computed(() => this.#overview()?.folders ?? []);

  constructor() {
    this.#ipc.listen('syncthing:changed', (overview) => this.#show(overview));
  }

  /** An answer about a machine that is no longer the one on screen is dropped. */
  #show(overview: SyncthingOverview): void {
    if (overview.remote === undefined && overview.presence.status === 'ready') {
      this.#localId.set(overview.presence.myId);
    }
    if (overview.remote?.id === this.#target()) {
      this.#overview.set(overview);
    }
    const { remote } = overview;
    const name = overview.pc?.name;
    if (remote !== undefined && name !== undefined && name !== '') {
      // Renamed here a moment ago, so the switcher should say so too.
      this.#remotes.update((all) =>
        all.map((entry) => (entry.id === remote.id ? { ...entry, name } : entry)),
      );
    }
  }

  #about(): { target?: string } {
    const target = this.#target();
    return target === undefined ? {} : { target };
  }

  /** Shows another machine, or this PC when `target` is absent. */
  async switchTo(target?: string): Promise<void> {
    if (target === this.#target()) {
      return;
    }
    this.#target.set(target);
    this.#overview.set(undefined);
    await this.#watch();
  }

  /** The reason it failed, or `undefined` once connected and on screen. */
  async addRemote(address: string, apiKey: string): Promise<string | undefined> {
    this.#busy.set(true);
    try {
      const result = await this.#ipc.invoke('syncthing:add-remote', { address, apiKey });
      this.#remotes.set(result.remotes);
      if (!result.ok) {
        return result.message;
      }
      this.#notify.success(result.message);
      await this.switchTo(result.id);
      return undefined;
    } catch {
      return 'The app could not save that connection.';
    } finally {
      this.#busy.set(false);
    }
  }

  async forgetRemote(id: string): Promise<void> {
    try {
      const { remotes } = await this.#ipc.invoke('syncthing:forget-remote', { id });
      this.#remotes.set(remotes);
      if (this.#target() === id) {
        await this.switchTo();
      }
    } catch (cause) {
      this.#report('Could not disconnect it', cause);
    }
  }

  /** Begins live updates; the first one arrives on its own. */
  async start(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      this.#remotes.set((await this.#ipc.invoke('syncthing:remotes', undefined)).remotes);
    } catch (cause) {
      this.#report('Could not read the other machines', cause);
    }
    await this.#watch();
  }

  async #watch(): Promise<void> {
    try {
      await this.#ipc.invoke('syncthing:watch', this.#about());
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
      const result = await this.#ipc.invoke('syncthing:act', { ...this.#about(), action });
      this.#show(result.overview);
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
      return (await this.#ipc.invoke('syncthing:ignores', { ...this.#about(), folderId })).lines;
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
