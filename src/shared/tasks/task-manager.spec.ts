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

    expect(observed?.signal.aborted).toBe(true);
    expect(events.map((event) => event.type)).toEqual(['started', 'cancelled']);

    await flush();
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Late progress and the runner's own outcome are dropped after cancellation.
    expect(events.map((event) => event.type)).toEqual(['started', 'cancelled']);
    expect(manager.activeCount).toBe(0);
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

  it('cancelAll clears everything in flight', async () => {
    const { manager } = collect();
    manager.register('diagnostics:selftest', async () => new Promise(() => undefined));
    manager.start({ kind: 'diagnostics:selftest' });
    manager.start({ kind: 'diagnostics:selftest' });
    expect(manager.activeCount).toBe(2);
    manager.cancelAll();
    expect(manager.activeCount).toBe(0);
  });
});
