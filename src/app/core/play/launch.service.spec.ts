import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import { ROM_PLACEHOLDER } from '../../../shared/launch/launch-settings';
import type { LaunchSettings } from '../../../shared/launch/launch-settings';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryService } from '../library/library.service';
import { LaunchService } from './launch.service';

/**
 * The renderer's launch seam (§11, Phase 13).
 *
 * Most of this service is invoke → catch → report, and pinning all of it would
 * be a lot of assertions about very little. Three things here are not that, and
 * all three fail silently when they are wrong:
 *
 * **The §17.4 recovery patches.** `useManagedRetroArch` and `repointEmulator`
 * each send a *different* settings patch depending on what kind of emulator
 * broke, and the two kinds are one field apart. Sending the custom patch for a
 * dead RetroArch folder — or the reverse — is a type-correct call that silently
 * reconfigures the wrong thing, and the user finds out at the next launch.
 *
 * **The argument template on a repoint.** Only the executable moved, so the
 * system's existing `argsTemplate` has to survive. Dropping it is invisible
 * until a game launches without the flags the user set.
 *
 * **The no-root guard.** `#request` returns undefined with no library open, and
 * every caller is expected to make no call at all rather than send a launch
 * request with an undefined root.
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
  readonly completion = Promise.resolve<unknown>(undefined);

  cancel(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

class FakeTasks {
  readonly started: { kind: string; payload: any }[] = [];

  start(kind: string, payload?: unknown): TaskRun {
    this.started.push({ kind, payload });
    return new FakeRun();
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
const GAME = { system: 'gba', romPath: 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba' };

describe('LaunchService', () => {
  let ipc: FakeIpc;
  let tasks: FakeTasks;
  let errors: FakeErrors;
  let settings: ReturnType<typeof signal<{ launch: LaunchSettings }>>;
  let chosenDirectory: string | undefined;
  let currentRoot: string | undefined;
  let launch: LaunchService;

  const launchSettings = (over: Partial<LaunchSettings> = {}): LaunchSettings => ({
    defaultKind: 'retroarch',
    emulators: {},
    ...over,
  });

  /** Builds the service after the per-test setup has been applied. */
  const create = (): LaunchService => {
    launch = TestBed.inject(LaunchService);
    return launch;
  };

  beforeEach(() => {
    ipc = new FakeIpc();
    tasks = new FakeTasks();
    errors = new FakeErrors();
    settings = signal<{ launch: LaunchSettings }>({ launch: launchSettings() });
    chosenDirectory = 'D:\\RetroArch';
    currentRoot = ROOT;

    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: TaskService, useValue: tasks },
        { provide: AppErrorService, useValue: errors },
        {
          provide: LibraryService,
          useValue: {
            settings,
            currentRoot: () => currentRoot,
            chooseDirectory: () => Promise.resolve(chosenDirectory),
          },
        },
      ],
    });
    ipc.handlers['launch:list-running'] = () => [];
    // Every settings write answers with the whole settings object, as the real
    // `settings:update` does.
    ipc.handlers['launch:configure'] = () => settings();
  });

  // ── §17.4 recovery: the right patch for the right breakage ─────────────────

  describe('switching a broken emulator to managed RetroArch', () => {
    it('replaces a custom emulator with a RetroArch one for that system', async () => {
      create();

      await launch.useManagedRetroArch({
        kind: 'custom',
        system: 'gba',
        path: 'D:\\Gone\\mgba.exe',
      } as any);

      expect(ipc.payloadFor('launch:configure')).toEqual({
        setEmulator: { system: 'gba', kind: 'retroarch' },
      });
    });

    it('clears the folder for a dead RetroArch install, rather than touching a system', async () => {
      create();

      await launch.useManagedRetroArch({
        kind: 'retroarch',
        system: 'gba',
        path: 'D:\\Gone\\RetroArch',
      } as any);

      // An empty string clears the override so the managed default — which
      // re-downloads — takes over. Naming a system here would configure the
      // wrong thing and leave the broken folder in place.
      expect(ipc.payloadFor('launch:configure')).toEqual({ retroarchDir: '' });
    });
  });

  describe('re-pointing a broken emulator path', () => {
    it('keeps the system’s existing argument template — only the executable moved', async () => {
      settings.set({
        launch: launchSettings({
          emulators: {
            gba: {
              system: 'gba',
              kind: 'custom',
              executablePath: 'D:\\Gone\\mgba.exe',
              argsTemplate: `-g ${ROM_PLACEHOLDER} --fullscreen`,
            },
          },
        }),
      });
      ipc.handlers['launch:choose-executable'] = () => ({ path: 'D:\\Emulators\\mgba.exe' });
      create();

      const changed = await launch.repointEmulator({
        kind: 'custom',
        system: 'gba',
        path: 'D:\\Gone\\mgba.exe',
      } as any);

      expect(changed).toBe(true);
      // The flags the user set are not the app's to discard on a repoint.
      expect(ipc.payloadFor('launch:configure')).toEqual({
        setEmulator: {
          system: 'gba',
          kind: 'custom',
          executablePath: 'D:\\Emulators\\mgba.exe',
          argsTemplate: `-g ${ROM_PLACEHOLDER} --fullscreen`,
        },
      });
    });

    it('falls back to the bare ROM placeholder when the system had no template', async () => {
      ipc.handlers['launch:choose-executable'] = () => ({ path: 'D:\\Emulators\\mgba.exe' });
      create();

      await launch.repointEmulator({ kind: 'custom', system: 'gba', path: 'x' } as any);

      expect(ipc.payloadFor('launch:configure').setEmulator.argsTemplate).toBe(ROM_PLACEHOLDER);
    });

    it('changes nothing when the executable picker is cancelled', async () => {
      ipc.handlers['launch:choose-executable'] = () => ({ path: undefined });
      create();

      const changed = await launch.repointEmulator({
        kind: 'custom',
        system: 'gba',
        path: 'x',
      } as any);

      expect(changed).toBe(false);
      expect(ipc.channels()).not.toContain('launch:configure');
    });

    it('changes nothing when the folder picker is cancelled', async () => {
      chosenDirectory = undefined;
      create();

      const changed = await launch.repointEmulator({
        kind: 'retroarch',
        system: 'gba',
        path: 'x',
      } as any);

      expect(changed).toBe(false);
      expect(ipc.channels()).not.toContain('launch:configure');
    });

    it('stores the folder the user picked for a broken RetroArch install', async () => {
      chosenDirectory = 'D:\\RetroArch';
      create();

      await launch.repointEmulator({ kind: 'retroarch', system: 'gba', path: 'x' } as any);

      expect(ipc.payloadFor('launch:configure')).toEqual({
        retroarchDir: 'D:\\RetroArch',
        retroarchSource: 'external',
      });
    });
  });

  // ── Nothing is launched without a library ──────────────────────────────────

  describe('with no library open', () => {
    beforeEach(() => {
      currentRoot = undefined;
    });

    it('makes no call to resolve or play', async () => {
      create();

      expect(await launch.resolve(GAME)).toBeUndefined();
      expect(await launch.play(GAME)).toBeUndefined();

      expect(ipc.channels()).not.toContain('launch:resolve');
      expect(ipc.channels()).not.toContain('launch:play');
      // A guard is not a failure — nothing to report to the user.
      expect(errors.reported).toHaveLength(0);
    });

    it('starts no download task', () => {
      create();

      expect(launch.startPrepare(['gba'])).toBeUndefined();
      expect(launch.installCores([{ system: 'gba', core: 'mgba' } as any])).toBeUndefined();
      expect(tasks.started).toHaveLength(0);
    });
  });

  // ── The prepare/install task ───────────────────────────────────────────────

  describe('downloading cores', () => {
    it('starts nothing for an empty selection', () => {
      create();
      expect(launch.installCores([])).toBeUndefined();
      expect(tasks.started).toHaveLength(0);
    });

    it('sends the systems of the chosen cores alongside the cores themselves', () => {
      create();
      const selection = [
        { system: 'gba', core: 'mgba' },
        { system: 'snes', core: 'snes9x' },
      ] as any[];

      launch.installCores(selection);

      expect(tasks.started[0]).toMatchObject({
        kind: 'library:prepare-launch',
        payload: { rootPath: ROOT, systems: ['gba', 'snes'], cores: selection },
      });
    });

    it('elevates only when the user asked (§22.3)', () => {
      create();
      const selection = [{ system: 'gba', core: 'mgba' }] as any[];

      launch.installCores(selection);
      launch.installCores(selection, { elevate: true });

      expect(tasks.started[0]?.payload.elevate).toBeUndefined();
      expect(tasks.started[1]?.payload.elevate).toBe(true);
    });

    it('reuses the same task kind for a plain prepare, so progress comes for free', () => {
      create();
      launch.startPrepare(['gba', 'snes']);
      expect(tasks.started[0]).toMatchObject({
        kind: 'library:prepare-launch',
        payload: { rootPath: ROOT, systems: ['gba', 'snes'] },
      });
    });
  });

  // ── The running list ───────────────────────────────────────────────────────

  describe('which games are running', () => {
    it('finds a running game however its path was spelled', () => {
      create();
      ipc.emit('launch:running-changed', {
        running: [{ launchId: 'a', romPath: GAME.romPath, name: 'Golden Sun' }],
      });

      // The process list and the gamelist do not always agree on case or
      // separator; a Play button that misses this offers to launch a second copy.
      expect(launch.runningFor('d:/emulators stuff/roms/gba/Golden Sun.gba')?.launchId).toBe('a');
    });

    it('reads empty rather than undefined before anything has been pushed', () => {
      create();
      expect(launch.running()).toEqual([]);
      expect(launch.runningFor(GAME.romPath)).toBeUndefined();
    });

    it('survives a failed initial read with an empty list and no toast', async () => {
      ipc.handlers['launch:list-running'] = () => {
        throw new IpcCallError('launch:list-running', { code: 'io', message: 'no' });
      };
      create();
      await Promise.resolve();

      expect(launch.running()).toEqual([]);
      expect(errors.reported).toHaveLength(0);
    });
  });

  // ── The error seam ─────────────────────────────────────────────────────────

  describe('when a call fails', () => {
    it('reports the launch failure under its own summary', async () => {
      ipc.handlers['launch:play'] = () => {
        throw new IpcCallError('launch:play', { code: 'io', message: 'the exe is gone' });
      };
      create();

      expect(await launch.play(GAME)).toBeUndefined();
      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not launch that game',
        message: 'the exe is gone',
      });
    });

    it('does not let a renderer-side throw reach the user verbatim', async () => {
      ipc.handlers['launch:resolve'] = () => {
        throw new TypeError('Cannot read properties of undefined (reading “system”)');
      };
      create();

      await launch.resolve(GAME);

      // A stack-trace sentence is not something to show anyone.
      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not check how to launch that game',
        code: 'unknown',
        message: 'Unexpected failure.',
      });
    });

    it('reports a failed settings write and says the change did not stick', async () => {
      ipc.handlers['launch:configure'] = () => {
        throw new IpcCallError('launch:configure', { code: 'io', message: 'read-only' });
      };
      create();

      expect(await launch.configure({ defaultKind: 'custom' })).toBe(false);
      expect(errors.reported[0]?.summary).toBe('Could not save that emulator setting');
    });
  });

  // ── Reading the settings ───────────────────────────────────────────────────

  describe('the per-system override', () => {
    it('comes from the shared settings signal, not a copy of its own', () => {
      create();
      expect(launch.emulatorFor('gba')).toBeUndefined();

      settings.set({
        launch: launchSettings({
          emulators: { gba: { system: 'gba', kind: 'custom', executablePath: 'D:\\mgba.exe' } },
        }),
      });

      // Settings and the launch surfaces cannot disagree, because there is only
      // one signal between them.
      expect(launch.emulatorFor('gba')?.executablePath).toBe('D:\\mgba.exe');
    });

    it('adopts whatever the configure call answered with', async () => {
      const updated = {
        launch: launchSettings({ defaultKind: 'custom' }),
      };
      ipc.handlers['launch:configure'] = () => updated;
      create();

      expect(await launch.configure({ defaultKind: 'custom' })).toBe(true);
      expect(launch.launch().defaultKind).toBe('custom');
    });
  });
});
