import { TestBed } from '@angular/core/testing';

import type { TaskEvent, TaskHandle, TaskKind } from '../../../shared/ipc/tasks';
import { IpcCallError } from '../../../shared/ipc/errors';
import { IpcService } from './ipc.service';
import { TaskService } from './task.service';

/**
 * The service every long operation in the app runs through — scan, scrape,
 * import, export, prepare-launch — and, until now, one of the ten unspecced
 * services in `src/app/core`. The S5 coverage baseline is what made the case:
 * `src/shared` measures 93.7% of statements executed, `src/app` about 15%, so
 * the untested half of the app is the half holding the asynchronous plumbing.
 *
 * What is pinned here is the plumbing rather than the happy path: out-of-order
 * events, events that arrive before the task has an id, and the cancellation
 * window S5 added — the three things that are invisible until they are wrong.
 */

/** A stand-in `IpcService`: the channel is a function this test can call. */
class FakeIpc {
  #listener: ((event: TaskEvent) => void) | undefined;
  /** Resolves the `task:start` invoke; a test controls when. */
  startResult: Promise<TaskHandle> = Promise.resolve({ taskId: 't1', kind: 'library:scan' });
  cancelled: string[] = [];

  listen(_channel: string, listener: (event: TaskEvent) => void): void {
    this.#listener = listener;
  }

  startTask(_kind: TaskKind, _payload?: unknown): Promise<TaskHandle> {
    return this.startResult;
  }

  cancelTask(taskId: string): Promise<boolean> {
    this.cancelled.push(taskId);
    return Promise.resolve(true);
  }

  /** Pushes an event down the `task:event` channel, as the main process would. */
  emit(event: Partial<TaskEvent> & { type: TaskEvent['type']; sequence: number }): void {
    this.#listener?.({
      taskId: 't1',
      kind: 'library:scan',
      ...event,
    } as TaskEvent);
  }
}

describe('TaskService', () => {
  let ipc: FakeIpc;
  let tasks: TaskService;

  /** Lets the `startTask` promise and its `.then` chain settle. */
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    ipc = new FakeIpc();
    TestBed.configureTestingModule({ providers: [{ provide: IpcService, useValue: ipc }] });
    tasks = TestBed.inject(TaskService);
  });

  it('reports a run as starting until the main process says otherwise', async () => {
    const run = tasks.start('library:scan');
    expect(run.status()).toBe('starting');
    expect(run.finished()).toBe(false);

    await flush();
    ipc.emit({ type: 'started', sequence: 0 });
    expect(run.status()).toBe('running');
  });

  it('carries progress through to a percentage, and stays indeterminate without a total', async () => {
    const run = tasks.start('library:scan');
    await flush();

    ipc.emit({ type: 'progress', sequence: 1, progress: { completed: 3 } } as never);
    expect(run.percent()).toBeUndefined();

    ipc.emit({ type: 'progress', sequence: 2, progress: { completed: 3, total: 4 } } as never);
    expect(run.percent()).toBe(75);
  });

  it('ignores an event that arrives out of order', async () => {
    // IPC does not promise ordering, and a late `progress` overwriting a
    // `completed` would leave a finished task showing a bar.
    const run = tasks.start('library:scan');
    await flush();

    ipc.emit({ type: 'progress', sequence: 5, progress: { completed: 9, total: 10 } } as never);
    ipc.emit({ type: 'progress', sequence: 2, progress: { completed: 1, total: 10 } } as never);

    expect(run.percent()).toBe(90);
  });

  it('buffers events that arrive before the task has an id', async () => {
    // `task:start` is an invoke, and the first events can beat its reply. They
    // used to have nowhere to go.
    let resolveStart: (handle: TaskHandle) => void = () => undefined;
    ipc.startResult = new Promise((resolve) => {
      resolveStart = resolve;
    });

    const run = tasks.start('library:scan');
    ipc.emit({ type: 'started', sequence: 0 });
    ipc.emit({ type: 'progress', sequence: 1, progress: { completed: 2, total: 4 } } as never);
    expect(run.status()).toBe('starting');

    resolveStart({ taskId: 't1', kind: 'library:scan' });
    await flush();

    expect(run.status()).toBe('running');
    expect(run.percent()).toBe(50);
  });

  it('settles the completion promise with the result', async () => {
    const run = tasks.start('library:scan');
    await flush();
    ipc.emit({ type: 'completed', sequence: 1, result: { games: 12 } } as never);

    await expect(run.completion).resolves.toEqual({ games: 12 });
    expect(run.finished()).toBe(true);
    expect(tasks.busy()).toBe(false);
  });

  it('rejects it on failure, carrying the error through', async () => {
    const run = tasks.start('library:scan');
    await flush();
    ipc.emit({
      type: 'failed',
      sequence: 1,
      error: { code: 'io', message: 'Disk went away.' },
    } as never);

    await expect(run.completion).rejects.toBeInstanceOf(IpcCallError);
    expect(run.error()?.code).toBe('io');
    expect(run.finished()).toBe(true);
  });

  describe('the cancellation window (S5)', () => {
    it('is not finished while it is still stopping', async () => {
      // `cancelling` is the gap between asking and stopping. Treating it as
      // terminal is the exact lie the state was added to remove — the dialog
      // would close and the file would keep being written.
      const run = tasks.start('library:scan');
      await flush();
      ipc.emit({ type: 'started', sequence: 0 });

      ipc.emit({ type: 'cancelling', sequence: 1 } as never);
      expect(run.status()).toBe('cancelling');
      expect(run.finished()).toBe(false);
      expect(tasks.busy()).toBe(true);

      ipc.emit({ type: 'cancelled', sequence: 2 } as never);
      expect(run.status()).toBe('cancelled');
      expect(run.finished()).toBe(true);
      expect(tasks.busy()).toBe(false);
    });

    it('leaves the completion promise pending until it has actually stopped', async () => {
      const run = tasks.start('library:scan');
      await flush();
      ipc.emit({ type: 'cancelling', sequence: 1 } as never);

      let settled = false;
      void run.completion.then(
        () => (settled = true),
        () => (settled = true),
      );
      await flush();
      expect(settled).toBe(false);

      ipc.emit({ type: 'cancelled', sequence: 2 } as never);
      await expect(run.completion).rejects.toMatchObject({ code: 'cancelled' });
    });

    it('asks the main process to cancel, by task id', async () => {
      const run = tasks.start('library:scan');
      await flush();

      await expect(run.cancel()).resolves.toBe(true);
      expect(ipc.cancelled).toEqual(['t1']);
    });

    it('cannot cancel a run that has no id yet', async () => {
      ipc.startResult = new Promise(() => undefined);
      const run = tasks.start('library:scan');

      await expect(run.cancel()).resolves.toBe(false);
      expect(ipc.cancelled).toEqual([]);
    });
  });

  it('fails the run when the task could not be started at all', async () => {
    ipc.startResult = Promise.reject(
      new IpcCallError('task:start', { code: 'unavailable', message: 'No desktop app.' }),
    );
    const run = tasks.start('library:scan');
    await flush();

    expect(run.status()).toBe('failed');
    expect(run.error()?.code).toBe('unavailable');
    await expect(run.completion).rejects.toBeInstanceOf(IpcCallError);
  });

  it('tracks live runs and drops each one as it ends', async () => {
    const run = tasks.start('library:scan');
    await flush();
    expect(tasks.active()).toHaveLength(1);
    expect(tasks.running().map((handle) => handle.taskId)).toEqual(['t1']);

    ipc.emit({ type: 'completed', sequence: 1, result: undefined } as never);
    expect(tasks.active()).toHaveLength(0);
    expect(tasks.running()).toEqual([]);
    void run.completion.catch(() => undefined);
  });
});
