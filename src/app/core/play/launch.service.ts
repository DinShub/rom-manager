import { Injectable, computed, inject, signal } from '@angular/core';

import type { AuditSystem } from '../../../shared/launch/core-inventory';
import type {
  CoreAuditResult,
  CoreInstallChoice,
  EmulatorPathProblem,
  LaunchRequest,
  LaunchResolution,
  LaunchResult,
  RetroArchProbe,
  RunningGame,
} from '../../../shared/launch/launch-ipc';
import { ROM_PLACEHOLDER, emulatorConfigFor } from '../../../shared/launch/launch-settings';
import type { EmulatorConfig, LaunchSettingsPatch } from '../../../shared/launch/launch-settings';
import { IpcCallError } from '../../../shared/ipc/errors';
import { samePath } from '../../../shared/library/paths';
import type { IndexedGame } from '../../../shared/library/library-index';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryService } from '../library/library.service';

/**
 * The renderer's window into game launching (§11, Phase 13).
 *
 * Mirrors `BiosService`/`ScraperService`: it holds no copy of the launch settings
 * — it reads them off `LibraryService.settings().launch` — tracks the running
 * games from the `launch:running-changed` push, and drives the one-shot resolve /
 * configure / play / terminate calls and the `library:prepare-launch` download
 * task. Every call funnels a failure to `AppErrorService`, like the other
 * feature services.
 */
@Injectable({ providedIn: 'root' })
export class LaunchService {
  readonly #ipc = inject(IpcService);
  readonly #tasks = inject(TaskService);
  readonly #errors = inject(AppErrorService);
  readonly #library = inject(LibraryService);

  /** Launching needs the desktop app, like every other write action. */
  readonly available = this.#ipc.available;
  /** The launch settings, derived from the shared app settings. */
  readonly launch = computed(() => this.#library.settings().launch);

  readonly #running = signal<readonly RunningGame[]>([]);
  readonly running = this.#running.asReadonly();

  constructor() {
    this.#ipc.listen('launch:running-changed', (notice) => this.#running.set(notice.running));
    void this.#loadRunning();
  }

  /** The per-system emulator override, when one is configured. */
  emulatorFor(system: string): EmulatorConfig | undefined {
    return emulatorConfigFor(this.launch(), system);
  }

  /** The running-game handle for a ROM, when it is playing right now. */
  runningFor(romPath: string): RunningGame | undefined {
    return this.#running().find((game) => samePath(game.romPath, romPath));
  }

  /** Decides what a Play action should do next, without spawning anything (§11.5). */
  async resolve(
    game: Pick<IndexedGame, 'system' | 'romPath'>,
  ): Promise<LaunchResolution | undefined> {
    const request = this.#request(game);
    if (request === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('launch:resolve', request);
    } catch (cause) {
      this.#report('Could not check how to launch that game', cause);
      return undefined;
    }
  }

  /** Spawns the game's emulator (or returns a refusal the caller reacts to). */
  async play(game: Pick<IndexedGame, 'system' | 'romPath'>): Promise<LaunchResult | undefined> {
    const request = this.#request(game);
    if (request === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('launch:play', request);
    } catch (cause) {
      this.#report('Could not launch that game', cause);
      return undefined;
    }
  }

  /** Applies a launch-settings change (§11.1) and reflects the new settings. */
  async configure(patch: LaunchSettingsPatch): Promise<boolean> {
    try {
      this.#library.settings.set(await this.#ipc.invoke('launch:configure', patch));
      return true;
    } catch (cause) {
      this.#report('Could not save that emulator setting', cause);
      return false;
    }
  }

  /**
   * §17.4 recovery — switch a broken emulator to managed RetroArch. For a custom
   * emulator that replaces its config with a RetroArch one; for a dead user-set
   * RetroArch folder it clears the folder so the managed default (which
   * re-downloads) takes over. The caller retries the launch afterwards.
   */
  async useManagedRetroArch(problem: EmulatorPathProblem): Promise<boolean> {
    const patch: LaunchSettingsPatch =
      problem.kind === 'custom'
        ? { setEmulator: { system: problem.system, kind: 'retroarch' } }
        : { retroarchDir: '' };
    return this.configure(patch);
  }

  /**
   * §17.4 recovery — re-point a broken emulator path: a custom `.exe` through the
   * executable picker, or an external RetroArch folder through the directory
   * picker. Returns false and changes nothing when the user cancels the picker.
   */
  async repointEmulator(problem: EmulatorPathProblem): Promise<boolean> {
    if (problem.kind === 'custom') {
      const executablePath = await this.chooseExecutable(problem.system);
      if (executablePath === undefined) {
        return false;
      }
      // Only the executable moved — keep the system's existing argument template.
      const existing = this.emulatorFor(problem.system);
      return this.configure({
        setEmulator: {
          system: problem.system,
          kind: 'custom',
          executablePath,
          argsTemplate: existing?.argsTemplate ?? ROM_PLACEHOLDER,
        },
      });
    }
    const dir = await this.#library.chooseDirectory('Choose your RetroArch folder');
    if (dir === undefined) {
      return false;
    }
    return this.configure({ retroarchDir: dir, retroarchSource: 'external' });
  }

  /** Native picker for a custom emulator executable (§11.1). */
  async chooseExecutable(system?: string): Promise<string | undefined> {
    try {
      const result = await this.#ipc.invoke(
        'launch:choose-executable',
        system === undefined ? {} : { system },
      );
      return result.path;
    } catch (cause) {
      this.#report('Could not choose an emulator', cause);
      return undefined;
    }
  }

  /** Pre-downloads RetroArch and the recommended cores for the given systems (§11.5). */
  startPrepare(systems: readonly string[]): TaskRun | undefined {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    return this.#tasks.start('library:prepare-launch', { rootPath, systems });
  }

  /**
   * Picks an existing RetroArch executable and verifies it (§21.2). Chooses only
   * — nothing is stored until `useExternalRetroArch` confirms it. `undefined`
   * when the picker was cancelled.
   */
  async probeRetroArch(): Promise<RetroArchProbe | undefined> {
    try {
      const result = await this.#ipc.invoke('launch:choose-retroarch', undefined);
      return result.probe;
    } catch (cause) {
      this.#report('Could not check that RetroArch install', cause);
      return undefined;
    }
  }

  /** Stores a verified install as the user's own (§21.2) — the confirm step. */
  async useExternalRetroArch(installDir: string, exePath?: string): Promise<boolean> {
    return this.configure({
      retroarchDir: installDir,
      retroarchSource: 'external',
      // A renamed exe is remembered (M27); `retroarch.exe` itself is the default.
      ...(exePath === undefined ? {} : { retroarchExe: exePath }),
    });
  }

  /** Joins the install's cores to the library's systems (§21.3). */
  async auditCores(systems: readonly AuditSystem[]): Promise<CoreAuditResult | undefined> {
    try {
      return await this.#ipc.invoke('launch:audit-cores', { systems });
    } catch (cause) {
      this.#report('Could not check which cores are installed', cause);
      return undefined;
    }
  }

  /**
   * Downloads exactly the chosen cores (§21.4) — the same `library:prepare-launch`
   * task, so progress, cancellation and the task surface come for free.
   */
  installCores(
    selection: readonly CoreInstallChoice[],
    options: { elevate?: boolean } = {},
  ): TaskRun | undefined {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined || selection.length === 0) {
      return undefined;
    }
    return this.#tasks.start('library:prepare-launch', {
      rootPath,
      systems: selection.map((choice) => choice.system),
      cores: selection,
      // §22.3: elevate only the batch move, and only because the user asked.
      ...(options.elevate === true ? { elevate: true } : {}),
    });
  }

  /** Terminates a running emulator by its launch id. */
  async terminate(launchId: string): Promise<void> {
    try {
      await this.#ipc.invoke('launch:terminate', { launchId });
    } catch (cause) {
      this.#report('Could not stop that game', cause);
    }
  }

  async #loadRunning(): Promise<void> {
    if (!this.available()) {
      return;
    }
    try {
      this.#running.set(await this.#ipc.invoke('launch:list-running', undefined));
    } catch {
      // A failed initial read just leaves the running list empty.
    }
  }

  #request(game: Pick<IndexedGame, 'system' | 'romPath'>): LaunchRequest | undefined {
    const rootPath = this.#library.currentRoot();
    return rootPath === undefined
      ? undefined
      : { rootPath, system: game.system, romPath: game.romPath };
  }

  #report(summary: string, cause: unknown): void {
    this.#errors.report(
      summary,
      cause instanceof IpcCallError
        ? cause.toIpcError()
        : { code: 'unknown', message: 'Unexpected failure.' },
    );
  }
}
