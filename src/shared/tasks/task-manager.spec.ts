import type { TaskEvent } from '../ipc/tasks';
import { TaskManager } from './task-manager';
import type { TaskContext } from './task-manager';

function collect(): { events: TaskEvent[]; manager: TaskManager } {
  const events: TaskEvent[] = [];
  let counter = 0;
  const manager = new TaskManager({
    emit: (event) => events.push(event),
    createId: () => `task-${++counter}`,
  });
  return { events, manager };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('TaskManager', () => {
  it('streams started → progress → completed and returns the handle synchronously', async () => {
    const { events, manager } = collect();
    manager.register('diagnostics:selftest', async (context: TaskContext) => {
      context.report({ completed: 1, total: 2 });
      context.report({ completed: 2, total: 2 });
      return 'done';
    });

    const handle = manager.start({ kind: 'diagnostics:selftest' });
    expect(handle).toEqual({ taskId: 'task-1', kind: 'diagnostics:selftest' });
    expect(events[0].type).toBe('started');

    await flush();

    expect(events.map((event) => event.type)).toEqual([
      'started',
      'progress',
      'progress',
      'completed',
    ]);
    expect(events.map((event) => event.sequence)).toEqual([0, 1, 2, 3]);
    expect(manager.activeCount).toBe(0);
  });

  it('reports failures as a wire error, not a thrown exception', async () => {
    const { events, manager } = collect();
    manager.register('diagnostics:selftest', async () => {
      throw new Error('boom');
    });

    manager.start({ kind: 'diagnostics:selftest' });
    await flush();

    const last = events.at(-1);
    expect(last?.type).toBe('failed');
    expect(last?.type === 'failed' && last.error).toEqual(
      expect.objectContaining({ code: 'unknown', message: 'boom' }),
    );
  });

  it('aborts a failed task’s signal, so work it left running sees the stop', async () => {
    // Review H3: a batch whose runner rejected while sibling workers were
    // still busy. The task settled `failed` and left the active map, so nothing
    // could cancel those workers — they went on writing to the library.
    const { events, manager } = collect();
    let observed: TaskContext | undefined;
    let leftoverSawAbort = false;
    manager.register('diagnostics:selftest', async (context) => {
      observed = context;
      // Work the runner started and did not wait for.
      context.signal.addEventListener('abort', () => {
        leftoverSawAbort = true;
      });
      throw new Error('one game failed');
    });

    manager.start({ kind: 'diagnostics:selftest' });
    await flush();

    expect(observed?.signal.aborted).toBe(true);
    expect(leftoverSawAbort).toBe(true);
    // Still reported as the failure it was — aborting on the way out is not a
    // cancellation the user asked for.
    expect(events.map((event) => event.type)).toEqual(['started', 'failed']);
    expect(manager.activeCount).toBe(0);
  });

  it('cancels a running task, aborts its signal and stops further progress', async () => {
    const { events, manager } = collect();
    let observed: TaskContext | undefined;
    manager.register('diagnostics:selftest', async (context) => {
      observed = context;
      await new Promise((resolve) => setTimeout(resolve, 20));
      context.report({ completed: 99 });
      context.throwIfCancelled();
      return 'unreachable';
    });

    const handle = manager.start({ kind: 'diagnostics:selftest' });
    expect(manager.list()).toEqual([handle]);
    expect(manager.cancel(handle.taskId)).toBe(true);

    // Asked, not done. `cancel()` used to settle the task and drop it here,
    // while the runner carried on — so an in-flight write finished *after* the
    // app had reported the task over. The gap is now a state, not a lie.
    expect(observed?.signal.aborted).toBe(true);
    expect(events.map((event) => event.type)).toEqual(['started', 'cancelling']);
    expect(manager.activeCount).toBe(1);

    await flush();
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Only once the runner has actually stopped. Late progress is still
    // dropped — a bar advancing after "stop" answers the wrong question.
    expect(events.map((event) => event.type)).toEqual(['started', 'cancelling', 'cancelled']);
    expect(manager.activeCount).toBe(0);
  });

  it('reports cancelled, not completed, for a runner that finishes after the ask', async () => {
    // A batch that got through its last item as the user hit Cancel returned a
    // *partial* result. Reporting that as "completed" overstates what happened.
    const { events, manager } = collect();
    manager.register('diagnostics:selftest', async (context) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Deliberately ignores its signal and returns anyway.
      return context.signal.aborted ? 'partial' : 'whole';
    });

    const handle = manager.start({ kind: 'diagnostics:selftest' });
    manager.cancel(handle.taskId);
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(events.map((event) => event.type)).toEqual(['started', 'cancelling', 'cancelled']);
    expect(manager.activeCount).toBe(0);
  });

  it('a second cancel while one is in flight is a no-op', async () => {
    const { events, manager } = collect();
    manager.register('diagnostics:selftest', async (context) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      context.throwIfCancelled();
      return 'unreachable';
    });

    const handle = manager.start({ kind: 'diagnostics:selftest' });
    expect(manager.cancel(handle.taskId)).toBe(true);
    expect(manager.cancel(handle.taskId)).toBe(false);
    expect(events.filter((event) => event.type === 'cancelling')).toHaveLength(1);

    await flush();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  it('cancelling an unknown or finished task is a no-op', async () => {
    const { manager } = collect();
    manager.register('diagnostics:selftest', async () => 'ok');
    const handle = manager.start({ kind: 'diagnostics:selftest' });
    await flush();
    expect(manager.cancel(handle.taskId)).toBe(false);
    expect(manager.cancel('nope')).toBe(false);
  });

  it('rejects an unregistered kind with an unsupported IPC error', () => {
    const { manager } = collect();
    let thrown: unknown;
    try {
      manager.start({ kind: 'diagnostics:selftest' });
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toEqual(expect.objectContaining({ code: 'unsupported' }));
  });

  it('cancelAll clears everything in flight, without waiting for the runners', async () => {
    // The shutdown path, and the one place settling immediately is right: this
    // runner never resolves, and on quit there is no later for it to do so in.
    // A single `cancel()` would — correctly — leave it in the list for ever.
    const { manager } = collect();
    manager.register('diagnostics:selftest', async () => new Promise(() => undefined));
    manager.start({ kind: 'diagnostics:selftest' });
    manager.start({ kind: 'diagnostics:selftest' });
    expect(manager.activeCount).toBe(2);
    manager.cancelAll();
    expect(manager.activeCount).toBe(0);
  });
});
