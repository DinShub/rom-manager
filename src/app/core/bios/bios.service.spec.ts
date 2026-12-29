import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import type { BiosInventory } from '../../../shared/bios/bios-inventory';
import { IpcCallError } from '../../../shared/ipc/errors';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryStore } from '../library/library-store';
import { MediaService } from '../media/media.service';
import { BiosService } from './bios.service';

/**
 * BIOS inventory and coverage in the renderer (§10, tasks 12.3, 12.6–12.7).
 *
 * The identification itself is pure and specced next to the table; what this
 * service adds is *when a scan runs* and *what a write actually asks for*, and
 * both fail quietly:
 *
 * **The scan is guarded three ways** — once per root, never twice at once, and
 * only for the library that is open. The BIOS panel is always mounted and calls
 * `autoScan()` freely, so a missing guard means a filesystem pass on every
 * render; a `library:bios-changed` notice for a *different* root that was not
 * filtered would rescan the wrong library entirely.
 *
 * **`removeOriginal` is a deletion.** `fixName` places a correctly-named copy;
 * whether the original goes with it is a flag that must be absent unless the
 * user asked. Sending `removeOriginal: false` where the field should not appear
 * is harmless today and a data-loss bug the moment the main process reads the
 * key's presence rather than its value — and sending `true` unasked deletes
 * somebody's BIOS.
 *
 * **A cancelled picker is not a path.** `importFile` chains two invokes, and the
 * first can answer "the user pressed Escape". Carrying on would import
 * `undefined`.
 */

class FakeRun implements TaskRun {
  readonly handle = signal(undefined) as TaskRun['handle'];
  readonly status = signal('running') as TaskRun['status'];
  readonly progress = signal(undefined) as TaskRun['progress'];
  readonly percent = signal(undefined) as TaskRun['percent'];
  readonly error = signal(undefined) as TaskRun['error'];
  readonly result = signal(undefined) as TaskRun['result'];
  readonly finished = signal(false);
  cancelled = false;

  #done!: (result: unknown) => void;
  #fail!: (cause: unknown) => void;
  readonly completion = new Promise<unknown>((resolve, reject) => {
    this.#done = resolve;
    this.#fail = reject;
  });

  cancel(): Promise<boolean> {
    this.cancelled = true;
    return Promise.resolve(true);
  }

  finish(): void {
    (this.finished as ReturnType<typeof signal<boolean>>).set(true);
  }

  /** Finished and settled, as a real run is when its task completes. */
  async complete(): Promise<void> {
    (this.status as ReturnType<typeof signal<string>>).set('completed');
    this.finish();
    this.#done(undefined);
    await this.completion;
    await Promise.resolve();
  }

  /** Stopped at the user's request; the run rejects, as a real one does. */
  async stop(): Promise<void> {
    (this.status as ReturnType<typeof signal<string>>).set('cancelled');
    this.finish();
    this.#fail(new Error('Cancelled.'));
    await this.completion.catch(() => undefined);
    await Promise.resolve();
  }

  /** The scan failed — the task surface shows it; the service must not crash. */
  reject(cause: unknown): void {
    this.finish();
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
  readonly calls: { channel: string; payload: any }[] = [];
  readonly listeners = new Map<string, (payload: any) => void>();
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

  log(): void {}

  emit(channel: string, payload: unknown): void {
    this.listeners.get(channel)?.(payload);
  }

  channels(): string[] {
    return this.calls.map((call) => call.channel);
  }

  payloadFor(channel: string): any {
    return this.calls.find((call) => call.channel === channel)?.payload;
  }
}

class FakeErrors {
  readonly reported: { summary: string; code: string; message: string }[] = [];
  report(summary: string, error: { code: string; message: string }): void {
    this.reported.push({ summary, code: error.code, message: error.message });
  }
}

const ROOT = 'D:\\Emulators Stuff';
/** The reference library's real SCPH-5501, verified on disk (§10.3). */
const SCPH5501_MD5 = '490f666e1afb15b7362b406ed1cea246';
const SCPH5501_SIZE = 524_288;

describe('BiosService', () => {
  let ipc: FakeIpc;
  let tasks: FakeTasks;
  let errors: FakeErrors;
  let rootPath: ReturnType<typeof signal<string | undefined>>;
  let bios: ReturnType<typeof signal<BiosInventory | undefined>>;
  let service: BiosService;

  const inventory = (files: BiosInventory['files']): BiosInventory => ({
    biosPath: `${ROOT}\\BIOS`,
    scannedAt: '2026-08-15T00:00:00.000Z',
    files,
  });

  beforeEach(() => {
    ipc = new FakeIpc();
    tasks = new FakeTasks();
    errors = new FakeErrors();
    rootPath = signal<string | undefined>(ROOT);
    bios = signal<BiosInventory | undefined>(undefined);

    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: TaskService, useValue: tasks },
        { provide: AppErrorService, useValue: errors },
        { provide: MediaService, useValue: { available: () => true } },
        { provide: LibraryStore, useValue: { bios, rootPath } },
      ],
    });
    service = TestBed.inject(BiosService);
  });

  // ── When a scan is allowed to run ──────────────────────────────────────────

  describe('the background scan', () => {
    it('runs once for a library, however many times the panel asks', () => {
      service.autoScan();
      tasks.latest.finish();
      service.autoScan();
      service.autoScan();

      // The panel is always mounted; without the guard this is a filesystem
      // pass per render.
      expect(tasks.started).toHaveLength(1);
      expect(tasks.started[0]).toMatchObject({
        kind: 'library:scan-bios',
        payload: { rootPath: ROOT },
      });
    });

    it('does not re-arm for the same root spelled differently', () => {
      service.autoScan();
      tasks.latest.finish();
      rootPath.set('d:/emulators stuff');
      service.autoScan();

      expect(tasks.started).toHaveLength(1);
    });

    it('arms again for a different library', () => {
      service.autoScan();
      tasks.latest.finish();
      rootPath.set('E:\\Other Library');
      service.autoScan();

      expect(tasks.started).toHaveLength(2);
    });

    it('starts nothing with no library open', () => {
      rootPath.set(undefined);
      service.autoScan();
      service.rescan();

      expect(tasks.started).toHaveLength(0);
    });

    it('refuses a second scan while one is running', () => {
      service.rescan();
      expect(service.scanning()).toBe(true);

      service.rescan();

      expect(tasks.started).toHaveLength(1);
    });

    it('scans again afterwards when asked while one is running', async () => {
      service.rescan();
      service.rescan(); // the BIOS folder was changed in Settings meanwhile
      await tasks.latest.complete();
      expect(tasks.started).toHaveLength(2);
    });

    it('drops the scan of a library that is no longer open', () => {
      service.autoScan();
      const first = tasks.latest;
      rootPath.set('E:\\Another Library');
      service.autoScan();

      expect(first.cancelled).toBe(true);
      expect(tasks.started).toHaveLength(2);
    });

    it('allows another once the running one has finished', () => {
      service.rescan();
      tasks.latest.finish();

      service.rescan();

      expect(service.scanning()).toBe(true);
      expect(tasks.started).toHaveLength(2);
    });

    it('survives a failed scan without an unhandled rejection', async () => {
      service.rescan();

      tasks.latest.reject(
        new IpcCallError('task:library:scan-bios', {
          code: 'io',
          message: 'the BIOS folder went away',
        }),
      );
      await Promise.resolve();

      // The task surface shows the failure; this service only has to not crash.
      expect(service.scanning()).toBe(false);
      expect(errors.reported).toHaveLength(0);
    });

    it('cancels the run it started', () => {
      service.rescan();
      service.cancelScan();
      expect(tasks.latest.cancelled).toBe(true);
    });
  });

  describe('a BIOS file changing on disk', () => {
    it('rescans when the notice is for the open library', () => {
      ipc.emit('library:bios-changed', { rootPath: ROOT });
      expect(tasks.started).toHaveLength(1);
    });

    it('matches the open library however the notice spelled it', () => {
      ipc.emit('library:bios-changed', { rootPath: 'd:/emulators stuff' });
      expect(tasks.started).toHaveLength(1);
    });

    it('ignores a notice for a library that is not open', () => {
      ipc.emit('library:bios-changed', { rootPath: 'E:\\Someone Else' });
      expect(tasks.started).toHaveLength(0);
    });

    // The running scan may already have read past the file that changed, so
    // dropping the notice left the inventory stale until something else
    // happened to rescan (review 2026-12).
    it('scans again after the running scan, for a change that arrived during it', async () => {
      service.rescan();
      ipc.emit('library:bios-changed', { rootPath: ROOT });
      expect(tasks.started).toHaveLength(1);

      await tasks.latest.complete();

      expect(tasks.started).toHaveLength(2);
    });

    it('scans again only once, however many changes arrived during the scan', async () => {
      service.rescan();
      ipc.emit('library:bios-changed', { rootPath: ROOT });
      ipc.emit('library:bios-changed', { rootPath: ROOT });

      await tasks.latest.complete();
      await tasks.latest.complete();

      expect(tasks.started).toHaveLength(2);
    });

    it('does not scan again when nothing changed during the scan', async () => {
      service.rescan();
      await tasks.latest.complete();

      expect(tasks.started).toHaveLength(1);
    });

    it('does not scan again after the user cancelled', async () => {
      service.rescan();
      ipc.emit('library:bios-changed', { rootPath: ROOT });

      await tasks.latest.stop();

      expect(tasks.started).toHaveLength(1);
    });

    it('does not scan a library that was closed meanwhile', async () => {
      service.rescan();
      ipc.emit('library:bios-changed', { rootPath: ROOT });
      rootPath.set('E:\\Other Library');

      await tasks.latest.complete();

      expect(tasks.started).toHaveLength(1);
    });
  });

  // ── What the view reads ────────────────────────────────────────────────────

  describe('the derived inventory', () => {
    it('reads empty before a BIOS scan has ever run', () => {
      expect(service.inventory()).toBeUndefined();
      expect(service.files()).toEqual([]);
      expect(service.unknownFiles()).toEqual([]);
      expect(service.duplicates()).toEqual([]);
    });

    it('identifies a known BIOS under its canonical name as present', () => {
      bios.set(
        inventory([
          {
            path: `${ROOT}\\BIOS\\scph5501.bin`,
            size: SCPH5501_SIZE,
            mtimeMs: 1,
            md5: SCPH5501_MD5,
          },
        ]),
      );

      expect(service.files()[0]).toMatchObject({ name: 'scph5501.bin', state: 'present' });
      expect(service.unknownFiles()).toEqual([]);
    });

    it('surfaces a file matching nothing, rather than hiding it (§10.5)', () => {
      bios.set(inventory([{ path: `${ROOT}\\BIOS\\notes.txt`, size: 12, mtimeMs: 1 }]));

      expect(service.unknownFiles().map((file) => file.name)).toEqual(['notes.txt']);
    });

    it('reports the same BIOS held in two folders, and resolves neither (§22.6)', () => {
      bios.set(
        inventory([
          {
            path: `${ROOT}\\BIOS\\scph5501.bin`,
            size: SCPH5501_SIZE,
            mtimeMs: 1,
            md5: SCPH5501_MD5,
          },
          {
            path: `${ROOT}\\BIOS\\psx\\scph5501.bin`,
            size: SCPH5501_SIZE,
            mtimeMs: 1,
            md5: SCPH5501_MD5,
          },
        ]),
      );

      // Warn, never filter: which copy the emulator wants is the user's business.
      expect(service.duplicates()).toHaveLength(1);
      expect(service.duplicates()[0]?.paths).toEqual([
        `${ROOT}\\BIOS\\scph5501.bin`,
        `${ROOT}\\BIOS\\psx\\scph5501.bin`,
      ]);
      expect(ipc.channels()).not.toContain('bios:delete');
    });

    it('counts a system with a satisfied requirement as no longer unsatisfied', () => {
      const before = service.unsatisfiedCount();
      bios.set(
        inventory([
          {
            path: `${ROOT}\\BIOS\\scph5501.bin`,
            size: SCPH5501_SIZE,
            mtimeMs: 1,
            md5: SCPH5501_MD5,
          },
        ]),
      );

      expect(service.unsatisfiedCount()).toBeLessThan(before);
    });
  });

  // ── The write actions ──────────────────────────────────────────────────────

  describe('importing a file', () => {
    it('imports the file the picker returned', async () => {
      ipc.handlers['bios:choose-file'] = () => ({ path: 'E:\\Downloads\\scph5501.bin' });
      ipc.handlers['bios:import'] = () => ({ changed: true });

      await service.importFile();

      expect(ipc.payloadFor('bios:import')).toEqual({
        rootPath: ROOT,
        sourcePath: 'E:\\Downloads\\scph5501.bin',
      });
    });

    it('imports nothing when the picker was cancelled', async () => {
      ipc.handlers['bios:choose-file'] = () => ({ path: undefined });

      expect(await service.importFile()).toBeUndefined();

      expect(ipc.channels()).not.toContain('bios:import');
      // Pressing Escape is not a failure.
      expect(errors.reported).toHaveLength(0);
    });

    it('stops at a picker that failed, and says which step it was', async () => {
      ipc.handlers['bios:choose-file'] = () => {
        throw new IpcCallError('bios:choose-file', { code: 'io', message: 'no window' });
      };

      expect(await service.importFile()).toBeUndefined();

      expect(ipc.channels()).not.toContain('bios:import');
      expect(errors.reported[0]?.summary).toBe('Could not open the file picker');
    });

    it('imports nothing with no library open', async () => {
      rootPath.set(undefined);
      expect(await service.importFile()).toBeUndefined();
      expect(ipc.calls).toHaveLength(0);
    });
  });

  describe('fixing a name', () => {
    it('does not mention removing the original unless asked', async () => {
      ipc.handlers['bios:fix-name'] = () => ({ changed: true });

      await service.fixName(`${ROOT}\\BIOS\\PSX-BIOS.bin`);

      const payload = ipc.payloadFor('bios:fix-name');
      expect(payload).toEqual({ rootPath: ROOT, path: `${ROOT}\\BIOS\\PSX-BIOS.bin` });
      // A copy is placed; the original stays until somebody says otherwise.
      expect('removeOriginal' in payload).toBe(false);
    });

    it('asks for the removal when the user chose it', async () => {
      ipc.handlers['bios:fix-name'] = () => ({ changed: true });

      await service.fixName(`${ROOT}\\BIOS\\PSX-BIOS.bin`, true);

      expect(ipc.payloadFor('bios:fix-name').removeOriginal).toBe(true);
    });

    it('reports a failure and answers undefined', async () => {
      ipc.handlers['bios:fix-name'] = () => {
        throw new IpcCallError('bios:fix-name', { code: 'io', message: 'read-only folder' });
      };

      expect(await service.fixName('x')).toBeUndefined();
      expect(errors.reported[0]?.summary).toBe('Could not fix that BIOS file name');
    });
  });

  describe('the remaining actions', () => {
    it('deletes only the path it was given', async () => {
      ipc.handlers['bios:delete'] = () => ({ changed: true });

      await service.delete(`${ROOT}\\BIOS\\junk.bin`);

      expect(ipc.payloadFor('bios:delete')).toEqual({
        rootPath: ROOT,
        path: `${ROOT}\\BIOS\\junk.bin`,
      });
    });

    it('deletes nothing with no library open', async () => {
      rootPath.set(undefined);
      expect(await service.delete('x')).toBeUndefined();
      expect(ipc.calls).toHaveLength(0);
    });

    it('reveals a file without needing a library root', async () => {
      rootPath.set(undefined);
      ipc.handlers['shell:reveal'] = () => undefined;

      await service.reveal('E:\\somewhere\\scph5501.bin');

      expect(ipc.payloadFor('shell:reveal')).toEqual({ path: 'E:\\somewhere\\scph5501.bin' });
    });

    it('does not let a renderer-side throw reach the user verbatim', async () => {
      ipc.handlers['bios:delete'] = () => {
        throw new TypeError('Cannot read properties of undefined (reading “path”)');
      };

      await service.delete('x');

      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not delete that file',
        code: 'unknown',
        message: 'Unexpected failure.',
      });
    });
  });
});
