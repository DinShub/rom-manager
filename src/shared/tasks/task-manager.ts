import { toIpcError } from '../ipc/errors';
import type { IpcError } from '../ipc/errors';
import type { TaskEvent, TaskHandle, TaskKind, TaskProgress, TaskStartRequest } from '../ipc/tasks';

/**
 * Cancellable long-running task primitive (start → progress → terminal event).
 *
 * Deliberately free of Node and Electron imports so it can be unit-tested and
 * so the wiring to `ipcMain` lives in exactly one place (`electron/ipc`).
 */

export interface TaskContext {
  readonly taskId: string;
  readonly kind: TaskKind;
  readonly payload: unknown;
  readonly signal: AbortSignal;
  /** Streams a progress event to the renderer. No-op once the task is finished. */
  report(progress: TaskProgress): void;
  /** Throws `TaskCancelledError` if cancellation has been requested. */
  throwIfCancelled(): void;
}

export type TaskRunner = (context: TaskContext) => Promise<unknown>;

export class TaskCancelledError extends Error {
  constructor(taskId: string) {
    super(`Task ${taskId} was cancelled.`);
    // `toIpcError` maps AbortError to the `cancelled` code.
    this.name = 'AbortError';
  }
}

export interface TaskManagerOptions {
  /** Delivers an event to the renderer. */
  readonly emit: (event: TaskEvent) => void;
  /** Overridable so ids are deterministic in tests. */
  readonly createId?: (kind: TaskKind) => string;
  /** Called when a task fails, for logging. */
  readonly onFailure?: (handle: TaskHandle, error: IpcError) => void;
}

interface ActiveTask {
  readonly handle: TaskHandle;
  readonly controller: AbortController;
  sequence: number;
  settled: boolean;
  /** Cancellation has been asked for; the runner has not stopped yet. */
  cancelling: boolean;
}

export class TaskManager {
  readonly #runners = new Map<TaskKind, TaskRunner>();
  readonly #active = new Map<string, ActiveTask>();
  readonly #options: TaskManagerOptions;
  #nextId = 1;

  constructor(options: TaskManagerOptions) {
    this.#options = options;
  }

  register(kind: TaskKind, runner: TaskRunner): void {
    this.#runners.set(kind, runner);
  }

  get activeCount(): number {
    return this.#active.size;
  }

  list(): TaskHandle[] {
    return [...this.#active.values()].map((task) => task.handle);
  }

  /**
   * Starts a task and returns its handle immediately; the work itself runs
   * detached and reports through events.
   */
  start(request: TaskStartRequest): TaskHandle {
    const runner = this.#runners.get(request.kind);
    if (runner === undefined) {
      const error: IpcError = {
        code: 'unsupported',
        message: `Unknown task kind: ${request.kind}`,
      };
      throw error;
    }

    const taskId = this.#options.createId?.(request.kind) ?? `${request.kind}#${this.#nextId++}`;
    const task: ActiveTask = {
      handle: { taskId, kind: request.kind },
      controller: new AbortController(),
      sequence: 0,
      settled: false,
      cancelling: false,
    };
    this.#active.set(taskId, task);
    this.#emit(task, { type: 'started' });

    void this.#run(task, runner, request.payload);
    return task.handle;
  }

  /**
   * Requests cancellation. Returns false when the task is unknown or already
   * finished.
   *
   * **Requests.** It does not end the task — `#run` does, when the runner
   * actually stops. This used to settle the task and drop it from the active
   * map on the spot, while the runner kept going: an in-flight copy, download
   * or index write ran to completion and landed *after* the app had reported
   * the task over, with nothing listening for its result and no way to tell the
   * user that files were still being written.
   *
   * The gap is visible rather than hidden: the task moves to `cancelling` and
   * stays in the list until it has genuinely stopped. Every runner here checks
   * its signal, so the gap is short — but it is honest about being a gap.
   */
  cancel(taskId: string): boolean {
    const task = this.#active.get(taskId);
    if (task === undefined || task.settled || task.cancelling) {
      return false;
    }
    task.cancelling = true;
    task.controller.abort();
    this.#emit(task, { type: 'cancelling' });
    return true;
  }

  /**
   * Cancels everything — used on window close and app shutdown.
   *
   * Unlike {@link cancel}, this settles immediately rather than waiting for the
   * runners. That is not the same compromise: `cancel` waits because somebody
   * is still watching and would otherwise be told the work had stopped when it
   * had not. Here the process is going away, there is no later for a runner to
   * settle in, and a task left in the map would simply never leave it.
   */
  cancelAll(): void {
    for (const task of [...this.#active.values()]) {
      if (task.settled) {
        continue;
      }
      task.cancelling = true;
      task.controller.abort();
      this.#settle(task, { type: 'cancelled' });
    }
  }

  async #run(task: ActiveTask, runner: TaskRunner, payload: unknown): Promise<void> {
    const context: TaskContext = {
      taskId: task.handle.taskId,
      kind: task.handle.kind,
      payload,
      signal: task.controller.signal,
      report: (progress) => {
        // Silent once stopping: the user has asked it to stop, and a progress
        // bar still advancing is the opposite of an answer.
        if (!task.settled && !task.cancelling) {
          this.#emit(task, { type: 'progress', progress });
        }
      },
      throwIfCancelled: () => {
        if (task.controller.signal.aborted) {
          throw new TaskCancelledError(task.handle.taskId);
        }
      },
    };

    try {
      const result = await runner(context);
      // A runner that returns *after* cancellation was asked for reports
      // cancelled, not completed — the user asked it to stop, and whatever it
      // returned is by definition partial.
      this.#settle(
        task,
        task.controller.signal.aborted ? { type: 'cancelled' } : { type: 'completed', result },
      );
    } catch (cause) {
      if (task.controller.signal.aborted) {
        this.#settle(task, { type: 'cancelled' });
        return;
      }
      // A runner that rejected may have left work behind it — a sibling worker
      // of the item that threw, still downloading and writing. Once the task is
      // settled it leaves `#active` and nothing can cancel it any more, so its
      // signal is aborted here, on the way out, for anything still listening.
      task.controller.abort();
      const error = toIpcError(cause);
      this.#options.onFailure?.(task.handle, error);
      this.#settle(task, { type: 'failed', error });
    }
  }

  #settle(task: ActiveTask, event: TerminalEventBody): void {
    if (task.settled) {
      return;
    }
    task.settled = true;
    this.#active.delete(task.handle.taskId);
    this.#emit(task, event);
  }

  #emit(task: ActiveTask, body: EventBody): void {
    this.#options.emit({
      ...body,
      taskId: task.handle.taskId,
      kind: task.handle.kind,
      sequence: task.sequence++,
    } as TaskEvent);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type EventBody = DistributiveOmit<TaskEvent, 'taskId' | 'kind' | 'sequence'>;
type TerminalEventBody = Extract<EventBody, { type: 'completed' | 'failed' | 'cancelled' }>;
