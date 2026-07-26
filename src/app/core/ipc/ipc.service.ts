import { Injectable, NgZone, OnDestroy, computed, inject, signal } from '@angular/core';
import { Observable } from 'rxjs';

import { getRomManagerApi } from '../../../shared/ipc/api';
import type { RomManagerApi } from '../../../shared/ipc/api';
import type {
  AppErrorNotice,
  IpcChannel,
  IpcEventChannel,
  IpcEventPayload,
  IpcRequest,
  IpcResponse,
  RendererLogLevel,
} from '../../../shared/ipc/contract';
import { IpcCallError } from '../../../shared/ipc/errors';
import type { TaskEvent, TaskHandle, TaskKind } from '../../../shared/ipc/tasks';

/**
 * The renderer's only door to the main process. Every feature service goes
 * through this; nothing else touches `window.romManager`.
 *
 * Outside Electron (a plain `ng serve` browser tab) `available` is false and
 * every call rejects with an `unavailable` error rather than throwing on
 * `undefined` — the UI stays usable and can say so.
 */
@Injectable({ providedIn: 'root' })
export class IpcService implements OnDestroy {
  readonly #zone = inject(NgZone);
  readonly #api: RomManagerApi | undefined = getRomManagerApi(
    typeof window === 'undefined' ? ({} as Window) : window,
  );
  readonly #teardown: (() => void)[] = [];

  /** True when running inside the Electron shell. */
  readonly available = signal(this.#api !== undefined);
  readonly bridgeVersion = computed(() => this.#api?.bridgeVersion ?? 0);

  ngOnDestroy(): void {
    for (const dispose of this.#teardown.splice(0)) {
      dispose();
    }
  }

  /** Calls a contract channel, unwrapping the result envelope. */
  async invoke<C extends IpcChannel>(channel: C, request: IpcRequest<C>): Promise<IpcResponse<C>> {
    if (this.#api === undefined) {
      throw new IpcCallError(channel, {
        code: 'unavailable',
        message: 'This action requires the desktop app.',
      });
    }
    const result = await this.#api.invoke(channel, request);
    if (!result.ok) {
      throw new IpcCallError(channel, result.error);
    }
    return result.value;
  }

  /**
   * The absolute path of a dropped/selected file, for drag-and-drop import
   * (task 14.7). Only the preload bridge can recover it under `contextIsolation`;
   * `undefined` outside Electron or when the path is unavailable.
   */
  pathForFile(file: File): string | undefined {
    return this.#api?.pathForFile(file);
  }

  /** Push-channel stream, re-entered into the Angular zone. */
  observe<C extends IpcEventChannel>(channel: C): Observable<IpcEventPayload<C>> {
    return new Observable<IpcEventPayload<C>>((subscriber) => {
      if (this.#api === undefined) {
        subscriber.complete();
        return undefined;
      }
      return this.#api.on(channel, (payload) => {
        this.#zone.run(() => subscriber.next(payload));
      });
    });
  }

  /** Subscribes for the lifetime of the app (torn down with the service). */
  listen<C extends IpcEventChannel>(
    channel: C,
    listener: (payload: IpcEventPayload<C>) => void,
  ): void {
    if (this.#api === undefined) {
      return;
    }
    this.#teardown.push(
      this.#api.on(channel, (payload) => {
        this.#zone.run(() => listener(payload));
      }),
    );
  }

  taskEvents(): Observable<TaskEvent> {
    return this.observe('task:event');
  }

  appErrors(): Observable<AppErrorNotice> {
    return this.observe('app:error');
  }

  startTask(kind: TaskKind, payload?: unknown): Promise<TaskHandle> {
    return this.invoke('task:start', { kind, payload });
  }

  async cancelTask(taskId: string): Promise<boolean> {
    const { cancelled } = await this.invoke('task:cancel', { taskId });
    return cancelled;
  }

  activeTasks(): Promise<readonly TaskHandle[]> {
    return this.invoke('task:list', undefined);
  }

  #appInfo?: Promise<IpcResponse<'app:info'>>;

  /**
   * App identity — constant for the process lifetime, and asked for by more than
   * one view (the About and Settings dialogs, the welcome page). Cached so those
   * share one round trip; a failure is not cached, so a later call can retry.
   */
  appInfo(): Promise<IpcResponse<'app:info'>> {
    return (this.#appInfo ??= this.invoke('app:info', undefined).catch((cause: unknown) => {
      this.#appInfo = undefined;
      throw cause;
    }));
  }

  /** Writes to the main-process log file; failures are swallowed by design. */
  log(level: RendererLogLevel, message: string, context?: unknown): void {
    void this.invoke('log:write', { level, message, context }).catch(() => undefined);
  }
}
