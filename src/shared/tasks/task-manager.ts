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
    };
    this.#active.set(taskId, task);
    this.#emit(task, { type: 'started' });

    void this.#run(task, runner, request.payload);
    return task.handle;
  }

  /** Requests cancellation. Returns false when the task is unknown or already finished. */
  cancel(taskId: string): boolean {
    const task = this.#active.get(taskId);
    if (task === undefined || task.settled) {
      return false;
    }
    task.controller.abort();
    this.#settle(task, { type: 'cancelled' });
    return true;
  }

  /** Cancels everything — used on window close and app shutdown. */
  cancelAll(): void {
    for (const taskId of [...this.#active.keys()]) {
      this.cancel(taskId);
    }
  }

  async #run(task: ActiveTask, runner: TaskRunner, payload: unknown): Promise<void> {
    const context: TaskContext = {
      taskId: task.handle.taskId,
      kind: task.handle.kind,
      payload,
      signal: task.controller.signal,
      report: (progress) => {
        if (!task.settled) {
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
      this.#settle(task, { type: 'completed', result });
    } catch (cause) {
      if (task.controller.signal.aborted) {
        this.#settle(task, { type: 'cancelled' });
        return;
      }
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
