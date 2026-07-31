import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { coverageForSystem } from '../../src/shared/bios/bios-coverage';
import { identifyInventory } from '../../src/shared/bios/bios-inventory';
import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryFs } from '../../src/shared/library/fs';
import { biosDirectoryFor } from '../../src/shared/library/layout';
import { findGame } from '../../src/shared/library/library-index';
import { fileNameOf } from '../../src/shared/library/paths';
import { auditCores } from '../../src/shared/launch/core-inventory';
import type { AuditSystem } from '../../src/shared/launch/core-inventory';
import { resolveCore } from '../../src/shared/launch/core-table';
import { buildCustomArgs, buildRetroArchArgs } from '../../src/shared/launch/launch-command';
import type {
  CoreAuditResult,
  LaunchRequest,
  LaunchResolution,
  LaunchResult,
  RetroArchProbe,
  RunningGame,
} from '../../src/shared/launch/launch-ipc';
import { biosLaunchGate, emulatorPathOutcome, prepareTargets, resolveEmulator, distinctCores } from '../../src/shared/launch/launch-plan';
import type { EmulatorConfig, EmulatorKind } from '../../src/shared/launch/launch-settings';
import { bumpPlayStats } from '../../src/shared/launch/play-tracking';
import { OVERRIDE_CONFIG_NAME } from '../../src/shared/launch/retroarch';
import { buildOverrideConfig } from '../../src/shared/launch/override-config';
import { writeFileAtomic } from '../fs-atomic';
import type { GamelistStore } from '../library/gamelist-store';
import type { IndexStore } from '../library/index-store';
import type { Logger } from '../logger';
import type { RetroArchInstaller } from './retroarch-install';
import type { SettingsStore } from '../settings-store';

/**
 * The one place a game is launched (§11.5, tasks 13.8, 13.11).
 *
 * It resolves the emulator with the pure launch plan, gates a `needsBios` core on
 * §10 coverage, ensures the managed files are present (via the installer, when a
 * "prepare" task has run), writes the `--appendconfig` override that points
 * RetroArch at the library BIOS, and spawns the child — tracking it so the UI can
 * show it running, focus or terminate it, and, on a clean managed exit, bump the
 * play stats through the gamelist writer (§11.6). Downloads themselves are a
 * separate cancellable task (`launch:prepare`), so this never blocks on the network.
 */

export interface LaunchStoreDeps {
  readonly fs: LibraryFs;
  readonly indexes: IndexStore;
  readonly settings: SettingsStore;
  readonly gamelists: GamelistStore;
  readonly installer: RetroArchInstaller;
  readonly userDataPath: string;
  readonly logger: Logger;
  /** Broadcasts the running-games set whenever it changes (a spawn or an exit). */
  readonly onRunningChanged: (running: readonly RunningGame[]) => void;
}

export interface PrepareRequest {
  readonly rootPath: string;
  readonly systems: readonly string[];
  /**
   * An explicit core per system (§21.4, task 21.8). Given one, the run installs
   * exactly this set instead of deriving it from the table — same task, same
   * progress, same cancellation, the only difference being who chose the list.
   */
  readonly cores?: readonly PrepareCore[];
}

export interface PrepareCore {
  readonly system: string;
  readonly core: string;
  /** Re-download over an existing `.dll`. Only ever from an explicit choice (§21.9). */
  readonly replace?: boolean;
}

export interface PrepareOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { completed: number; total: number; message?: string }) => void;
}

export interface PrepareOutcome {
  readonly retroarchInstalled: boolean;
  readonly coresInstalled: number;
  readonly coresPresent: number;
  readonly systems: number;
}

interface RunningEntry {
  readonly child: ChildProcess;
  readonly game: RunningGame;
}

export class LaunchStore {
  readonly #deps: LaunchStoreDeps;
  readonly #running = new Map<string, RunningEntry>();
  #nextId = 1;

  constructor(deps: LaunchStoreDeps) {
    this.#deps = deps;
  }

  /** What a Play action should do next, decided without spawning anything (§11.5). */
  async resolve(request: LaunchRequest): Promise<LaunchResolution> {
    const { rootPath, system, romPath } = request;
    const settings = await this.#deps.settings.read();
    const resolution = resolveEmulator(settings.launch, system);
    const kind: EmulatorKind = resolution.config?.kind ?? (resolution.standalonePreferred ? 'custom' : 'retroarch');
    const core = kind === 'retroarch' ? resolveCore(system, resolution.config?.core) : undefined;

    const retroarchReady = kind === 'retroarch' ? await this.#deps.installer.isRetroArchPresent() : true;
    const coreReady = kind === 'retroarch' && core !== undefined
      ? await this.#deps.installer.isCorePresent(core)
      : kind !== 'retroarch';

    return {
      system,
      romPath,
      needsFirstLaunch: resolution.needsFirstLaunch,
      ...(resolution.config === undefined ? {} : { kind: resolution.config.kind }),
      standalonePreferred: resolution.standalonePreferred,
      ...(resolution.recommendedCore === undefined ? {} : { recommendedCore: resolution.recommendedCore }),
      ...(core === undefined ? {} : { core }),
      retroarchReady,
      coreReady,
      bios: biosLaunchGate(system, kind, await this.#coverage(rootPath, system)),
    };
  }

  /** Ensures RetroArch and the recommended cores for a set of systems (§11.5, task 13.10). */
  async prepare(request: PrepareRequest, options: PrepareOptions = {}): Promise<PrepareOutcome> {
    const settings = await this.#deps.settings.read();
    // An explicit selection (the §21.4 picker) wins over the table's derivation;
    // with none, this is exactly the Phase 13 behaviour.
    const chosen = (request.cores ?? []).filter(
      (entry) => entry.system.trim() !== '' && entry.core.trim() !== '',
    );
    const targets =
      chosen.length > 0
        ? chosen.map((entry) => ({ system: entry.system, core: entry.core }))
        : prepareTargets(settings.launch, request.systems);
    const replacing = new Set(
      chosen.filter((entry) => entry.replace === true).map((entry) => entry.core),
    );
    const cores = distinctCores(targets);
    const total = 1 + cores.length;
    let completed = 0;

    const report = (message: string): void => options.onProgress?.({ completed, total, message });
    report('Preparing RetroArch…');
    const retro = await this.#deps.installer.ensureRetroArch({
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (progress) => options.onProgress?.({ completed, total, message: progress.message }),
    });
    completed += 1;

    let coresInstalled = 0;
    let coresPresent = 0;
    for (const core of cores) {
      options.signal?.throwIfAborted();
      const outcome = await this.#deps.installer.ensureCore(core, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(replacing.has(core) ? { replace: true } : {}),
        onProgress: (progress) => options.onProgress?.({ completed, total, message: progress.message }),
      });
      if (outcome.installed) {
        coresInstalled += 1;
      } else {
        coresPresent += 1;
      }
      completed += 1;
      report(`Prepared ${core}`);
    }

    return {
      retroarchInstalled: retro.installed,
      coresInstalled,
      coresPresent,
      systems: targets.length,
    };
  }

  /**
   * Verifies an executable the user picked as their own RetroArch (§21.2, task
   * 21.7). **Chooses only** — nothing is persisted until the user confirms, like
   * `library:choose-root`.
   */
  async probeRetroArch(exePath: string): Promise<RetroArchProbe> {
    const { verdict, facts, cores } = await this.#deps.installer.probeInstall(exePath);
    return {
      exePath: facts.exePath,
      installDir: verdict.installDir,
      verdict,
      installedCores: cores.length,
      ...(facts.version === undefined ? {} : { version: facts.version }),
    };
  }

  /**
   * Joins the install's `cores/` folder to the library's systems (§21.3, task
   * 21.7). A bounded `readdir` plus a pure join, so it is a quick invoke like
   * `export:scan-target` rather than a task.
   */
  async auditCores(systems: readonly AuditSystem[]): Promise<CoreAuditResult> {
    const settings = await this.#deps.settings.read();
    const installDir = await this.#deps.installer.installRoot();
    const audit = auditCores(await this.#deps.installer.listInstalledCores(), systems);
    return {
      audit,
      ...(installDir === undefined ? {} : { installDir }),
      source: settings.launch.retroarchSource ?? 'managed',
      canInstallCores: await this.#deps.installer.canInstallCores(),
    };
  }

  /** Resolves, gates, and spawns the emulator for a game (§11.5, steps 2–4). */
  async play(request: LaunchRequest): Promise<LaunchResult> {
    const { rootPath, system, romPath } = request;
    const index = await this.#deps.indexes.load(rootPath);
    const game = index === undefined ? undefined : findGame(index, system, romPath);
    if (game === undefined) {
      throw fail('not-found', 'That game is not in the library index; rescan and try again.');
    }
    if (!existsSync(romPath)) {
      throw fail('not-found', `The ROM file is missing: ${fileNameOf(romPath)}.`);
    }

    const settings = await this.#deps.settings.read();
    const resolution = resolveEmulator(settings.launch, system);
    const config = resolution.config;
    if (config === undefined) {
      return { launched: false, reason: 'needs-first-launch' };
    }

    const running =
      config.kind === 'custom'
        ? await this.#playCustom(request, game.basename, config)
        : await this.#playRetroArch(request, game.basename, config, settings.biosPath, settings.launch.retroarchDir);
    return running;
  }

  listRunning(): RunningGame[] {
    return [...this.#running.values()].map((entry) => entry.game);
  }

  /** Terminates a running child by its launch id. */
  terminate(launchId: string): boolean {
    const entry = this.#running.get(launchId);
    if (entry === undefined) {
      return false;
    }
    entry.child.kill();
    return true;
  }

  /** Kills every running child — called on shutdown alongside `tasks.cancelAll()`. */
  terminateAll(): void {
    for (const entry of this.#running.values()) {
      entry.child.kill();
    }
  }

  async #playCustom(
    request: LaunchRequest,
    basename: string,
    config: EmulatorConfig,
  ): Promise<LaunchResult> {
    const executablePath = config.executablePath;
    // A configured custom emulator whose `.exe` is gone is recoverable, not a
    // hard error (§17.4): return the refusal (the `custom-missing` verdict of
    // `emulatorPathOutcome`) so the renderer can offer to re-point it or switch
    // to managed RetroArch.
    if (executablePath === undefined || !existsSync(executablePath)) {
      return {
        launched: false,
        reason: 'emulator-path-invalid',
        emulator: {
          system: request.system,
          kind: 'custom',
          ...(executablePath === undefined ? {} : { path: executablePath }),
        },
      };
    }
    const args = buildCustomArgs({
      argsTemplate: config.argsTemplate ?? '%ROM%',
      romPath: request.romPath,
      ...(config.extraArgs === undefined ? {} : { extraArgs: config.extraArgs }),
    });
    return this.#spawn(request, basename, 'custom', executablePath, args);
  }

  async #playRetroArch(
    request: LaunchRequest,
    basename: string,
    config: EmulatorConfig,
    biosPathSetting: string | undefined,
    retroarchDir: string | undefined,
  ): Promise<LaunchResult> {
    const core = resolveCore(request.system, config.core);
    if (core === undefined) {
      return { launched: false, reason: 'no-core' };
    }
    const gate = biosLaunchGate(
      request.system,
      'retroarch',
      await this.#coverage(request.rootPath, request.system),
    );
    if (gate.blocked) {
      return { launched: false, reason: 'bios-blocked', bios: gate };
    }
    if (!(await this.#deps.installer.isRetroArchPresent())) {
      // A user-set RetroArch folder with no `retroarch.exe` is a broken path to
      // recover from (§17.4); the managed default simply needs downloading.
      const outcome = emulatorPathOutcome({
        kind: 'retroarch',
        retroarchExeFound: false,
        userRetroarchDirBroken: await this.#deps.installer.hasBrokenUserDir(),
      });
      if (outcome === 'user-retroarch-missing') {
        return {
          launched: false,
          reason: 'emulator-path-invalid',
          emulator: {
            system: request.system,
            kind: 'retroarch',
            ...(retroarchDir === undefined || retroarchDir.trim() === '' ? {} : { path: retroarchDir }),
          },
        };
      }
      return { launched: false, reason: 'needs-preparation' };
    }
    if (!(await this.#deps.installer.isCorePresent(core))) {
      return { launched: false, reason: 'needs-preparation' };
    }

    const exePath = await this.#deps.installer.exePath();
    const corePath = await this.#deps.installer.coreDllPath(core);
    if (exePath === undefined || corePath === undefined) {
      return { launched: false, reason: 'needs-preparation' };
    }

    const appendConfigPath = await this.#writeOverrideConfig(request.rootPath, biosPathSetting);
    const args = buildRetroArchArgs({
      corePath,
      appendConfigPath,
      romPath: request.romPath,
      ...(config.extraArgs === undefined ? {} : { extraArgs: config.extraArgs }),
    });
    return this.#spawn(request, basename, 'retroarch', exePath, args);
  }

  /** Writes the `--appendconfig` override pointing system_directory at the library BIOS (§11.4). */
  async #writeOverrideConfig(rootPath: string, biosPathSetting: string | undefined): Promise<string> {
    const biosDir = biosDirectoryFor(this.#deps.fs, rootPath, biosPathSetting);
    const configPath = path.join(this.#deps.userDataPath, OVERRIDE_CONFIG_NAME);
    await writeFileAtomic(
      configPath,
      buildOverrideConfig({
        systemDir: biosDir,
        saveDir: path.join(this.#deps.userDataPath, 'retroarch-saves'),
        stateDir: path.join(this.#deps.userDataPath, 'retroarch-states'),
      }),
    );
    return configPath;
  }

  /** Spawns the child, tracks it, and wires its exit to play tracking + a broadcast. */
  #spawn(
    request: LaunchRequest,
    basename: string,
    kind: EmulatorKind,
    executablePath: string,
    args: readonly string[],
  ): LaunchResult {
    const launchId = String(this.#nextId++);
    const game: RunningGame = {
      launchId,
      rootPath: request.rootPath,
      system: request.system,
      romPath: request.romPath,
      basename,
      kind,
      startedAt: new Date().toISOString(),
    };

    this.#deps.logger.info('Launching game', { executablePath, system: request.system, basename, kind });
    const child = spawn(executablePath, [...args], {
      cwd: path.dirname(executablePath),
      stdio: 'ignore',
      windowsHide: false,
    });

    child.on('error', (cause) => {
      this.#deps.logger.error('Emulator failed to start', { executablePath, cause: String(cause) });
      this.#finish(launchId, null);
    });
    child.on('exit', (code) => this.#finish(launchId, code));

    this.#running.set(launchId, { child, game });
    this.#deps.onRunningChanged(this.listRunning());
    return { launched: true, running: game };
  }

  /** Removes a finished child, announces it, and writes play stats on a clean managed exit. */
  #finish(launchId: string, code: number | null): void {
    const entry = this.#running.get(launchId);
    if (entry === undefined) {
      return;
    }
    this.#running.delete(launchId);
    this.#deps.onRunningChanged(this.listRunning());
    this.#deps.logger.info('Emulator exited', { launchId, code, basename: entry.game.basename });

    // Play tracking is written only for a clean, managed (RetroArch) exit (§11.6);
    // custom emulators the app cannot reliably observe are skipped.
    if (code === 0 && entry.game.kind === 'retroarch') {
      void this.#recordPlay(entry.game).catch((cause) =>
        this.#deps.logger.warn('Could not record play stats', { cause: String(cause) }),
      );
    }
  }

  async #recordPlay(game: RunningGame): Promise<void> {
    const index = await this.#deps.indexes.load(game.rootPath);
    const indexed = index === undefined ? undefined : findGame(index, game.system, game.romPath);
    if (indexed === undefined) {
      return;
    }
    await this.#deps.gamelists.writeMetadata({
      rootPath: game.rootPath,
      system: game.system,
      romPath: game.romPath,
      metadata: bumpPlayStats(indexed.metadata, new Date()),
      manual: false,
    });
  }

  /** §10 coverage for one system, from the stored BIOS inventory (for the gate). */
  async #coverage(rootPath: string, system: string): Promise<ReturnType<typeof coverageForSystem>> {
    const index = await this.#deps.indexes.load(rootPath);
    return coverageForSystem(system, identifyInventory(index?.bios));
  }
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
