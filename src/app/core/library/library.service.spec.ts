import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { LibraryIndex } from '../../../shared/library/library-index';
import { mergeScan } from '../../../shared/library/library-index';
import { scanLibrary } from '../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../shared/library/testing/fixture-library';
import type { MemoryFs } from '../../../shared/library/testing/memory-fs';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryService } from './library.service';
import { LibraryStore } from './library-store';

/**
 * The largest unspecced service in `src/app/core` (881 lines), and the one the
 * S5 coverage card named to do first.
 *
 * Almost every method here is the same three lines — invoke, catch, set a
 * signal — and pinning all of them would be a lot of assertions about very
 * little. What is *not* obvious, and what carries real state, is the scan
 * lifecycle: only one scan may run at a time, a request that arrives during one
 * has to be remembered rather than dropped, the scopes of several such requests
 * have to merge without losing the widest, and a scan that fails must still let
 * the queued one through. That machinery has no UI of its own — when it goes
 * wrong the symptom is a library that quietly stops noticing changes on disk.
 *
 * So these specs cover the scan queue, the root lifecycle, and the error seam,
 * and leave the pass-through calls to the smoke suites that exercise them end
 * to end.
 */

/** Drives one `TaskRun` by hand; the service only ever sees the interface. */
class FakeRun implements TaskRun {
  readonly handle = signal(undefined) as TaskRun['handle'];
  readonly status = signal('running') as TaskRun['status'];
  readonly progress = signal(undefined) as TaskRun['progress'];
  readonly percent = signal(undefined) as TaskRun['percent'];
  readonly error = signal(undefined) as TaskRun['error'];
  readonly result = signal(undefined) as TaskRun['result'];
  readonly finished = signal(false);
  cancelled = false;

  #settle!: (value: unknown) => void;
  #fail!: (cause: unknown) => void;
  readonly completion = new Promise<unknown>((resolve, reject) => {
    this.#settle = resolve;
    this.#fail = reject;
  });

  cancel(): Promise<boolean> {
    this.cancelled = true;
    return Promise.resolve(true);
  }

  /** The task finished; the service applies the result. */
  succeed(result: unknown): void {
    (this.finished as ReturnType<typeof signal<boolean>>).set(true);
    this.#settle(result);
  }

  /** The task failed or was cancelled. */
  reject(cause: unknown): void {
    (this.finished as ReturnType<typeof signal<boolean>>).set(true);
    this.#fail(cause);
  }
}

class FakeTasks {
  readonly started: { kind: string; payload: any }[] = [];
  readonly runs: FakeRun[] = [];

  start(kind: string, payload?: unknown): TaskRun {
    this.started.push({ kind, payload });
    const run = new FakeRun();
    this.runs.push(run);
    return run;
  }

  /** The run the service is currently watching. */
  get latest(): FakeRun {
    const run = this.runs.at(-1);
    if (run === undefined) {
      throw new Error('no task has been started');
    }
    return run;
  }
}

class FakeIpc {
  available = (): boolean => true;
  readonly calls: { channel: string; payload: unknown }[] = [];
  readonly logs: { level: string; message: string }[] = [];
  readonly listeners = new Map<string, (payload: any) => void>();
  /** Per-channel canned answers; a function may throw to simulate a failure. */
  handlers: Record<string, (payload: any) => unknown> = {};

  invoke(channel: string, payload: unknown): Promise<unknown> {
    this.calls.push({ channel, payload });
    const handler = this.handlers[channel];
    if (handler === undefined) {
      return Promise.reject(new Error(`no fake for ${channel}`));
    }
    try {
      return Promise.resolve(handler(payload));
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  listen(channel: string, listener: (payload: any) => void): void {
    this.listeners.set(channel, listener);
  }

  log(level: string, message: string): void {
    this.logs.push({ level, message });
  }

  /** Pushes a main-process event, as the preload bridge would. */
  emit(channel: string, payload: unknown): void {
    this.listeners.get(channel)?.(payload);
  }

  channels(): string[] {
    return this.calls.map((call) => call.channel);
  }
}

class FakeErrors {
  readonly reported: { summary: string; code: string; message: string }[] = [];
  report(summary: string, error: { code: string; message: string }): void {
    this.reported.push({ summary, code: error.code, message: error.message });
  }
}

const ROOT = 'D:\\Emulators Stuff';

function scanResult(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rootPath: ROOT,
    outcome: 'completed',
    summary: { changed: false, gamesAdded: 0, gamesRemoved: 0, gamesUpdated: 0 },
    durationMs: 12,
    scannedAt: '2026-08-15T10:00:00.000Z',
    ...over,
  };
}

describe('LibraryService', () => {
  let ipc: FakeIpc;
  let tasks: FakeTasks;
  let errors: FakeErrors;
  let service: LibraryService;
  let store: LibraryStore;
  let index: LibraryIndex;
  let fs: MemoryFs;

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(async () => {
    fs = createFixtureLibrary();
    const scan = await scanLibrary(fs, {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-08-15T10:00:00.000Z'),
    });
    index = { ...mergeScan(undefined, scan, { revision: 'r1' }), rootPath: ROOT };

    ipc = new FakeIpc();
    tasks = new FakeTasks();
    errors = new FakeErrors();
    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: TaskService, useValue: tasks },
        { provide: AppErrorService, useValue: errors },
      ],
    });
    service = TestBed.inject(LibraryService);
    store = TestBed.inject(LibraryStore);
  });

  /** Puts the service in the state it is in with a library open. */
  async function openLibrary(): Promise<void> {
    ipc.handlers['library:open-root'] = () => ({
      root: { path: ROOT, name: 'Emulators Stuff' },
      settings: { libraryRoot: ROOT, recentRoots: [ROOT] },
    });
    ipc.handlers['library:read-index'] = () => ({ index });
    await service.openRoot(ROOT);
    await flush();
  }

  // ── The scan queue ─────────────────────────────────────────────────────────

  describe('one scan at a time (§5.4)', () => {
    it('starts a scan when a library is opened, carrying the held revision', async () => {
      await openLibrary();

      expect(tasks.started).toHaveLength(1);
      expect(tasks.started[0]?.kind).toBe('library:scan');
      expect(tasks.started[0]?.payload).toMatchObject({
        rootPath: ROOT,
        mode: 'incremental',
        // Without this the main process cannot send a diff, and every open
        // pays for the whole index instead.
        baseRevision: 'r1',
      });
    });

    it('does not start a second scan while one is running', async () => {
      await openLibrary();
      service.rescan();
      service.rescan();
      expect(tasks.started).toHaveLength(1);
    });

    it('remembers the request it refused, and runs it when the first finishes', async () => {
      await openLibrary();
      service.rescanSystem('gba');

      tasks.latest.succeed(scanResult({ index }));
      await flush();

      expect(tasks.started).toHaveLength(2);
      expect(tasks.started[1]?.payload).toMatchObject({ systems: ['gba'] });
    });

    it('merges several refused scopes into one follow-up', async () => {
      await openLibrary();
      service.rescanSystem('gba');
      service.rescanSystem('snes');
      service.rescanSystem('gba');

      tasks.latest.succeed(scanResult({ index }));
      await flush();

      expect(tasks.started).toHaveLength(2);
      expect([...(tasks.started[1]?.payload.systems as string[])].sort()).toEqual(['gba', 'snes']);
    });

    it('lets a whole-library request swallow the narrower ones, never the reverse', async () => {
      await openLibrary();
      service.rescanSystem('gba');
      // A full rescan arriving second must not be narrowed to gba.
      service.rescan();

      tasks.latest.succeed(scanResult({ index }));
      await flush();

      expect(tasks.started[1]?.payload).not.toHaveProperty('systems');
    });

    it('still runs the queued scan when the running one fails', async () => {
      await openLibrary();
      service.rescanSystem('gba');

      tasks.latest.reject(
        new IpcCallError('library:scan', { code: 'io', message: 'the disk went away' }),
      );
      await flush();

      // The failure must not strand the queue — this is how a library stops
      // noticing changes on disk until the app is restarted.
      expect(tasks.started).toHaveLength(2);
      expect(tasks.started[1]?.payload).toMatchObject({ systems: ['gba'] });
    });

    it('treats cancellation as an ordinary outcome, not something to log about', async () => {
      await openLibrary();
      tasks.latest.reject(
        new IpcCallError('library:scan', { code: 'cancelled', message: 'stopped' }),
      );
      await flush();

      expect(ipc.logs.filter((entry) => entry.message.includes('did not finish'))).toHaveLength(0);
      expect(errors.reported).toHaveLength(0);
    });

    it('logs a scan that failed for any other reason', async () => {
      await openLibrary();
      tasks.latest.reject(
        new IpcCallError('library:scan', { code: 'io', message: 'the disk went away' }),
      );
      await flush();

      expect(ipc.logs.some((entry) => entry.message.includes('did not finish'))).toBe(true);
    });

    it('does nothing at all when no library is open', () => {
      service.rescan();
      expect(tasks.started).toHaveLength(0);
    });
  });

  // ── Applying what a scan came back with ────────────────────────────────────

  describe('applying a scan result (§5.4 step 3)', () => {
    it('takes a whole index when the main process sends one', async () => {
      await openLibrary();
      const next = { ...index, revision: 'r2', gameCount: 4242 };
      tasks.latest.succeed(scanResult({ index: next }));
      await flush();

      expect(store.revision()).toBe('r2');
      expect(store.gameCount()).toBe(4242);
    });

    it('re-reads the index when a diff will not apply, instead of patching the wrong base', async () => {
      await openLibrary();
      const reloaded = { ...index, revision: 'r9' };
      ipc.handlers['library:read-index'] = () => ({ index: reloaded });

      // A diff against a revision the renderer never held.
      tasks.latest.succeed(
        scanResult({ diff: { baseRevision: 'someone-elses-revision', systems: [] } }),
      );
      await flush();

      expect(store.revision()).toBe('r9');
      expect(ipc.channels().filter((channel) => channel === 'library:read-index')).toHaveLength(2);
    });

    it('records what the rescan actually did, in words', async () => {
      await openLibrary();
      tasks.latest.succeed(
        scanResult({
          index,
          summary: { changed: true, gamesAdded: 2, gamesRemoved: 0, gamesUpdated: 1 },
        }),
      );
      await flush();

      const report = service.lastRescan();
      expect(report?.outcome).toBe('completed');
      expect(report?.description).toContain('2');
      expect(report?.durationMs).toBe(12);
    });
  });

  // ── The library root ───────────────────────────────────────────────────────

  describe('opening and forgetting a root', () => {
    it('reports a folder that is not a library, and opens nothing', async () => {
      ipc.handlers['library:open-root'] = () => {
        throw new IpcCallError('library:open-root', {
          code: 'invalid-request',
          message: 'No Roms folder here.',
        });
      };
      await service.openRoot('D:\\Not A Library');

      expect(errors.reported[0]?.summary).toBe('That folder is not a ROM library');
      expect(errors.reported[0]?.message).toBe('No Roms folder here.');
      expect(service.root()).toBeUndefined();
      expect(tasks.started).toHaveLength(0);
    });

    it('lowers the opening flag even when the pick fails', async () => {
      ipc.handlers['library:choose-root'] = () => {
        throw new IpcCallError('library:choose-root', { code: 'io', message: 'the picker died' });
      };
      await service.chooseRoot();
      expect(service.opening()).toBe(false);
    });

    it('clears the open library when the folder it is looking at is forgotten', async () => {
      await openLibrary();
      ipc.handlers['library:forget-root'] = () => ({ libraryRoot: undefined, recentRoots: [] });

      await service.forgetRoot(ROOT);

      expect(store.loaded()).toBe(false);
      expect(service.root()).toBeUndefined();
      expect(service.lastRescan()).toBeUndefined();
    });

    it('leaves the open library alone when a different one is forgotten', async () => {
      await openLibrary();
      ipc.handlers['library:forget-root'] = () => ({ libraryRoot: ROOT, recentRoots: [ROOT] });

      await service.forgetRoot('D:\\Some Other Library');

      expect(store.loaded()).toBe(true);
      expect(service.root()?.path).toBe(ROOT);
    });

    it('treats a missing stored index as normal, and scans anyway', async () => {
      ipc.handlers['library:open-root'] = () => ({
        root: { path: ROOT, name: 'Emulators Stuff' },
        settings: { libraryRoot: ROOT, recentRoots: [ROOT] },
      });
      ipc.handlers['library:read-index'] = () => {
        throw new IpcCallError('library:read-index', { code: 'io', message: 'no index yet' });
      };

      await service.openRoot(ROOT);
      await flush();

      // A first-ever open has no index; that is a state, not a failure.
      expect(errors.reported).toHaveLength(0);
      expect(tasks.started).toHaveLength(1);
      expect(service.loading()).toBe(false);
    });
  });

  // ── Watching the library on disk ───────────────────────────────────────────

  describe('changes made outside the app (task 3.13)', () => {
    beforeEach(async () => {
      ipc.handlers['settings:read'] = () => ({ libraryRoot: undefined, recentRoots: [] });
      await service.load();
      await openLibrary();
    });

    it('rescans just the systems the watcher named', async () => {
      tasks.latest.succeed(scanResult({ index }));
      await flush();
      const before = tasks.started.length;

      ipc.emit('library:changed', { rootPath: ROOT, systems: ['gba'] });

      expect(tasks.started).toHaveLength(before + 1);
      expect(tasks.started.at(-1)?.payload).toMatchObject({ systems: ['gba'] });
    });

    it('ignores a change reported for a library that is not open', async () => {
      tasks.latest.succeed(scanResult({ index }));
      await flush();
      const before = tasks.started.length;

      ipc.emit('library:changed', { rootPath: 'D:\\Another Library', systems: ['gba'] });

      expect(tasks.started).toHaveLength(before);
    });

    it('re-reads the index when a pushed patch will not apply', async () => {
      const reloaded = { ...index, revision: 'r7' };
      ipc.handlers['library:read-index'] = () => ({ index: reloaded });

      ipc.emit('library:patched', {
        rootPath: ROOT,
        diff: { baseRevision: 'not-the-one-held', systems: [] },
      });
      await flush();

      expect(store.revision()).toBe('r7');
    });

    it('subscribes once, however many times load runs', async () => {
      await service.load();
      await service.load();
      // A second subscription would double every watcher-driven rescan.
      expect(ipc.listeners.size).toBe(2);
    });
  });

  // ── The error seam ─────────────────────────────────────────────────────────

  describe('how failures reach the user', () => {
    it('passes an IPC error through with its own code and sentence', async () => {
      ipc.handlers['settings:read'] = () => {
        throw new IpcCallError('settings:read', {
          code: 'io',
          message: 'settings.json is locked by another program',
        });
      };
      await service.load();

      expect(errors.reported).toEqual([
        {
          summary: 'Could not read your settings',
          code: 'io',
          message: 'settings.json is locked by another program',
        },
      ]);
    });

    it('does not leak a non-IPC throw verbatim to the user', async () => {
      ipc.handlers['settings:read'] = () => {
        throw new TypeError("Cannot read properties of undefined (reading 'libraryRoot')");
      };
      await service.load();

      expect(errors.reported[0]?.code).toBe('unknown');
      expect(errors.reported[0]?.message).toBe('Unexpected failure.');
      expect(errors.reported[0]?.message).not.toContain('undefined');
    });

    it('stops after a settings failure rather than opening with defaults', async () => {
      ipc.handlers['settings:read'] = () => {
        throw new IpcCallError('settings:read', { code: 'io', message: 'unreadable' });
      };
      await service.load();

      // Carrying on here would scan whatever `defaultSettings()` points at.
      expect(ipc.channels()).not.toContain('library:read-index');
      expect(tasks.started).toHaveLength(0);
    });

    it('does nothing without the desktop bridge', async () => {
      ipc.available = () => false;
      await service.load();
      expect(ipc.calls).toHaveLength(0);
    });
  });

  // ── Planning, which runs here rather than over IPC ─────────────────────────

  describe('export planning in the renderer', () => {
    it('answers undefined rather than planning against no library', () => {
      expect(service.planExport({ kind: 'library' })).toBeUndefined();
      expect(service.planMuosExport({ kind: 'library' })).toBeUndefined();
    });

    it('plans from the held index once one is open', async () => {
      await openLibrary();
      const plan = service.planExport({ kind: 'library' });
      expect(plan?.files.length).toBeGreaterThan(0);
    });
  });
});
