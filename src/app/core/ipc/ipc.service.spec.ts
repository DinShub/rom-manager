import { TestBed } from '@angular/core/testing';

import type { RomManagerApi } from '../../../shared/ipc/api';
import type { IpcEventChannel } from '../../../shared/ipc/contract';
import { IpcCallError } from '../../../shared/ipc/errors';
import { IpcService } from './ipc.service';
import { TaskService } from './task.service';

interface Bridge extends RomManagerApi {
  emit(channel: IpcEventChannel, payload: unknown): void;
  calls: { channel: string; request: unknown }[];
  reply: (channel: string, request: unknown) => unknown;
}

function installBridge(): Bridge {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bridge = {
    bridgeVersion: 1,
    calls: [] as { channel: string; request: unknown }[],
    reply: (_channel: string, _request: unknown): unknown => ({ ok: true, value: undefined }),
    invoke: async (channel: string, request: unknown) => {
      bridge.calls.push({ channel, request });
      return bridge.reply(channel, request);
    },
    on: (channel: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
      return () => set.delete(listener);
    },
    emit: (channel: string, payload: unknown) => {
      for (const listener of listeners.get(channel) ?? []) {
        listener(payload);
      }
    },
  } as unknown as Bridge;

  Object.defineProperty(window, 'romManager', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  return bridge;
}

function removeBridge(): void {
  Object.defineProperty(window, 'romManager', {
    value: undefined,
    configurable: true,
    writable: true,
  });
}

describe('IpcService', () => {
  afterEach(() => removeBridge());

  it('reports the bridge as unavailable outside Electron', async () => {
    removeBridge();
    const ipc = TestBed.configureTestingModule({}).inject(IpcService);

    expect(ipc.available()).toBe(false);
    await expect(ipc.appInfo()).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('unwraps a successful envelope', async () => {
    const bridge = installBridge();
    bridge.reply = () => ({ ok: true, value: { name: 'ROM Manager' } });
    const ipc = TestBed.configureTestingModule({}).inject(IpcService);

    expect(ipc.available()).toBe(true);
    await expect(ipc.appInfo()).resolves.toEqual({ name: 'ROM Manager' });
    expect(bridge.calls[0].channel).toBe('app:info');
  });

  it('turns a failure envelope into an IpcCallError instead of resolving', async () => {
    const bridge = installBridge();
    bridge.reply = () => ({ ok: false, error: { code: 'io', message: 'disk on fire' } });
    const ipc = TestBed.configureTestingModule({}).inject(IpcService);

    await expect(ipc.appInfo()).rejects.toBeInstanceOf(IpcCallError);
    await expect(ipc.appInfo()).rejects.toMatchObject({ code: 'io', channel: 'app:info' });
  });

  it('delivers push events to observers', async () => {
    const bridge = installBridge();
    const ipc = TestBed.configureTestingModule({}).inject(IpcService);

    const seen: unknown[] = [];
    ipc.appErrors().subscribe((notice) => seen.push(notice));
    bridge.emit('app:error', {
      error: { code: 'unknown', message: 'x' },
      source: 'test',
      fatal: false,
    });

    expect(seen).toHaveLength(1);
  });
});

describe('TaskService', () => {
  afterEach(() => removeBridge());

  it('tracks a task from start to completion', async () => {
    const bridge = installBridge();
    bridge.reply = (channel) =>
      channel === 'task:start'
        ? { ok: true, value: { taskId: 't1', kind: 'diagnostics:selftest' } }
        : { ok: true, value: { cancelled: true } };

    const tasks = TestBed.configureTestingModule({}).inject(TaskService);
    const run = tasks.start('diagnostics:selftest');
    expect(run.status()).toBe('starting');

    await new Promise((resolve) => setTimeout(resolve, 0));

    bridge.emit('task:event', {
      type: 'started',
      taskId: 't1',
      kind: 'diagnostics:selftest',
      sequence: 0,
    });
    bridge.emit('task:event', {
      type: 'progress',
      taskId: 't1',
      kind: 'diagnostics:selftest',
      sequence: 1,
      progress: { completed: 1, total: 4 },
    });

    expect(run.status()).toBe('running');
    expect(run.percent()).toBe(25);
    expect(tasks.busy()).toBe(true);

    bridge.emit('task:event', {
      type: 'completed',
      taskId: 't1',
      kind: 'diagnostics:selftest',
      sequence: 2,
      result: { steps: 4 },
    });

    await expect(run.completion).resolves.toEqual({ steps: 4 });
    expect(run.status()).toBe('completed');
    expect(run.finished()).toBe(true);
    expect(tasks.busy()).toBe(false);
  });

  it('buffers events that arrive before the task id is known', async () => {
    const bridge = installBridge();
    let resolveStart: ((value: unknown) => void) | undefined;
    bridge.reply = (channel) =>
      channel === 'task:start'
        ? new Promise((resolve) => {
            resolveStart = resolve;
          })
        : { ok: true, value: { cancelled: false } };

    const tasks = TestBed.configureTestingModule({}).inject(TaskService);
    const run = tasks.start('diagnostics:selftest');

    // The event beats the invoke response back to the renderer.
    bridge.emit('task:event', {
      type: 'started',
      taskId: 't9',
      kind: 'diagnostics:selftest',
      sequence: 0,
    });
    expect(run.status()).toBe('starting');

    resolveStart?.({ ok: true, value: { taskId: 't9', kind: 'diagnostics:selftest' } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(run.status()).toBe('running');
  });

  it('surfaces a cancelled task as a rejected completion', async () => {
    const bridge = installBridge();
    bridge.reply = (channel) =>
      channel === 'task:start'
        ? { ok: true, value: { taskId: 't2', kind: 'diagnostics:selftest' } }
        : { ok: true, value: { cancelled: true } };

    const tasks = TestBed.configureTestingModule({}).inject(TaskService);
    const run = tasks.start('diagnostics:selftest');
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(run.cancel()).resolves.toBe(true);
    bridge.emit('task:event', {
      type: 'cancelled',
      taskId: 't2',
      kind: 'diagnostics:selftest',
      sequence: 1,
    });

    await expect(run.completion).rejects.toMatchObject({ code: 'cancelled' });
    expect(run.status()).toBe('cancelled');
  });

  it('fails the run when the task cannot be started at all', async () => {
    const bridge = installBridge();
    bridge.reply = () => ({ ok: false, error: { code: 'unsupported', message: 'unknown kind' } });

    const tasks = TestBed.configureTestingModule({}).inject(TaskService);
    const run = tasks.start('diagnostics:selftest');

    await expect(run.completion).rejects.toMatchObject({ code: 'unsupported' });
    expect(run.status()).toBe('failed');
    expect(run.error()?.message).toBe('unknown kind');
  });
});
