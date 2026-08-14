import { Injectable, Signal, computed, inject, signal } from '@angular/core';

import type { IpcError } from '../../../shared/ipc/errors';
import { IpcCallError } from '../../../shared/ipc/errors';
import { isTerminalTaskEvent } from '../../../shared/ipc/tasks';
import type {
  TaskEvent,
  TaskHandle,
  TaskKind,
  TaskProgress,
  TaskStatus,
} from '../../../shared/ipc/tasks';
import { IpcService } from './ipc.service';

export type TaskRunStatus = 'starting' | TaskStatus;

/** A running main-process task, observed as signals. */
export interface TaskRun {
  readonly handle: Signal<TaskHandle | undefined>;
  readonly status: Signal<TaskRunStatus>;
  readonly progress: Signal<TaskProgress | undefined>;
  /** 0–100 once a total is known, otherwise undefined (indeterminate). */
  readonly percent: Signal<number | undefined>;
  readonly error: Signal<IpcError | undefined>;
  readonly result: Signal<unknown>;
  readonly finished: Signal<boolean>;
  /** Resolves with the task result, rejects on failure or cancellation. */
  readonly completion: Promise<unknown>;
  cancel(): Promise<boolean>;
}

class TaskRunController implements TaskRun {
  readonly handle = signal<TaskHandle | undefined>(undefined);
  readonly status = signal<TaskRunStatus>('starting');
  readonly progress = signal<TaskProgress | undefined>(undefined);
  readonly error = signal<IpcError | undefined>(undefined);
  readonly result = signal<unknown>(undefined);
  /**
   * True only once the task has actually ended.
   *
   * `cancelling` is not finished — it is the window between asking a task to
   * stop and it having stopped, and treating it as terminal would put back
   * exactly the lie that state was added to remove.
   */
  readonly finished = computed(
    () =>
      this.status() !== 'starting' &&
      this.status() !== 'running' &&
      this.status() !== 'cancelling',
  );
  readonly percent = computed(() => {
    const progress = this.progress();
    if (progress?.total === undefined || progress.total <= 0) {
      return undefined;
    }
    return Math.min(100, Math.round((progress.completed / progress.total) * 100));
  });

  readonly completion: Promise<unknown>;
  #settle!: (value: unknown) => void;
  #reject!: (reason: unknown) => void;
  #lastSequence = -1;

  constructor(
    readonly kind: TaskKind,
    private readonly cancelTask: (taskId: string) => Promise<boolean>,
  ) {
    this.completion = new Promise((resolve, reject) => {
      this.#settle = resolve;
      this.#reject = reject;
    });
    // Nothing to do if the caller only watches signals.
    this.completion.catch(() => undefined);
  }

  apply(event: TaskEvent): void {
    if (event.sequence <= this.#lastSequence) {
      return; // stale or duplicate
    }
    this.#lastSequence = event.sequence;

    switch (event.type) {
      case 'started':
        this.status.set('running');
        break;
      case 'progress':
        this.status.set('running');
        this.progress.set(event.progress);
        break;
      case 'completed':
        this.status.set('completed');
        this.result.set(event.result);
        this.#settle(event.result);
        break;
      case 'failed':
        this.status.set('failed');
        this.error.set(event.error);
        this.#reject(new IpcCallError(`task:${event.kind}`, event.error));
        break;
      case 'cancelling':
        // Asked to stop, still stopping. Not terminal: the promise stays
        // pending, because the work is still happening and saying otherwise is
        // exactly what this state was added to stop the app doing.
        this.status.set('cancelling');
        break;
      case 'cancelled':
        this.status.set('cancelled');
        this.#reject(
          new IpcCallError(`task:${event.kind}`, { code: 'cancelled', message: 'Cancelled.' }),
        );
        break;
    }
  }

  fail(error: IpcError): void {
    this.status.set('failed');
    this.error.set(error);
    this.#reject(new IpcCallError(`task:${this.kind}`, error));
  }

  async cancel(): Promise<boolean> {
    const handle = this.handle();
    return handle === undefined ? false : this.cancelTask(handle.taskId);
  }
}

/**
 * Starts main-process tasks and routes their event stream to the right run.
 *
 * Events can arrive before `task:start` resolves with the id, so anything for
 * an unknown task is buffered briefly rather than dropped.
 */
@Injectable({ providedIn: 'root' })
export class TaskService {
  readonly #ipc = inject(IpcService);
  readonly #runs = new Map<string, TaskRunController>();
  readonly #buffered = new Map<string, TaskEvent[]>();
  readonly #active = signal<readonly TaskRun[]>([]);

  /** The live runs this window started and has not yet seen finish (10.3). */
  readonly active = this.#active.asReadonly();
  /** Handles of those runs — derived, so there is one source of truth. */
  readonly running = computed<readonly TaskHandle[]>(() =>
    this.#active()
      .map((run) => run.handle())
      .filter((handle): handle is TaskHandle => handle !== undefined),
  );
  readonly busy = computed(() => this.#active().length > 0);

  constructor() {
    this.#ipc.listen('task:event', (event) => this.#dispatch(event));
  }

  start(kind: TaskKind, payload?: unknown): TaskRun {
    const run = new TaskRunController(kind, (taskId) => this.#ipc.cancelTask(taskId));

    void this.#ipc
      .startTask(kind, payload)
      .then((handle) => {
        run.handle.set(handle);
        this.#runs.set(handle.taskId, run);
        this.#active.update((runs) => [...runs, run]);
        for (const event of this.#buffered.get(handle.taskId) ?? []) {
          this.#apply(handle.taskId, run, event);
        }
        this.#buffered.delete(handle.taskId);
      })
      .catch((cause: unknown) => {
        run.fail(
          cause instanceof IpcCallError
            ? cause.toIpcError()
            : { code: 'unknown', message: 'The task could not be started.' },
        );
      });

    return run;
  }

  #dispatch(event: TaskEvent): void {
    const run = this.#runs.get(event.taskId);
    if (run === undefined) {
      const pending = this.#buffered.get(event.taskId) ?? [];
      pending.push(event);
      this.#buffered.set(event.taskId, pending);
      return;
    }
    this.#apply(event.taskId, run, event);
  }

  #apply(taskId: string, run: TaskRunController, event: TaskEvent): void {
    run.apply(event);
    if (isTerminalTaskEvent(event)) {
      this.#runs.delete(taskId);
      this.#active.update((runs) => runs.filter((active) => active !== run));
    }
  }
}
