import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { launchCoverageForSystem } from '../../src/shared/bios/bios-coverage';
import type { LaunchBiosCoverage } from '../../src/shared/bios/bios-coverage';
import { humaniseErrorMessage } from '../../src/shared/ipc/error-message';
import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryFs } from '../../src/shared/library/fs';
import { biosDirectoryFor } from '../../src/shared/library/layout';
import { findGame } from '../../src/shared/library/library-index';
import { fileNameOf, samePath } from '../../src/shared/library/paths';
import { labelFor } from '../../src/shared/launch/core-info';
import { countLandedMoves, planElevatedInstall } from '../../src/shared/launch/elevated-install';
import type { StagedCore } from '../../src/shared/launch/elevated-install';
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
import {
  BATCH_SCRIPT_REFUSAL,
  biosLaunchGate,
  emulatorPathOutcome,
  prepareTargets,
  resolveEmulator,
  distinctCores,
} from '../../src/shared/launch/launch-plan';
import type { EmulatorConfig, EmulatorKind } from '../../src/shared/launch/launch-settings';
import { countsAsPlayed } from '../../src/shared/launch/game-stop';
import { bumpPlayStats } from '../../src/shared/launch/play-tracking';
import { OVERRIDE_CONFIG_NAME, RETROARCH_CORES_DIRNAME } from '../../src/shared/launch/retroarch';
import { buildOverrideConfig } from '../../src/shared/launch/override-config';
import { resolveSaveDirs, saveSortingFor } from '../../src/shared/sync/sync-settings';
import type { PreLaunchSaveCheck } from '../../src/shared/sync/sync-status';
import type { SyncSettings } from '../../src/shared/sync/sync-settings';
import type { PlayHistoryStore } from './play-history-store';
import { moveCoresElevated } from './elevated-move';
import type { ElevatedMoveOutcome } from './elevated-move';
import { writeFileAtomic } from '../fs-atomic';
import type { GamelistStore } from '../library/gamelist-store';
import type { IndexStore } from '../library/index-store';
import type { Logger } from '../logger';
import type { RetroArchInstaller } from './retroarch-install';
import { stopChild } from './stop-child';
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
  /** §22.8 (task 25.4): where finished managed sessions are appended. */
  readonly history?: PlayHistoryStore;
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
  /**
   * §22.3 (task 23.4): install into a read-only RetroArch by elevating the final
   * batch move. Only ever set from the picker's explicit *Install as
   * administrator* — never inferred from a failed write.
   */
  readonly elevate?: boolean;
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
  /** Present only on an elevated run (§22.3) — including a declined prompt. */
  readonly elevated?: ElevatedOutcome;
}

/** What the one elevated move did, as the task reports it (§22.3). */
export type ElevatedOutcome = ElevatedMoveOutcome;

interface RunningEntry {
  readonly child: ChildProcess;
  readonly game: RunningGame;
  /** Settles when the child has exited — created at spawn, so a late waiter never misses it. */
  readonly exited: Promise<void>;
  /** Set by Stop or by shutdown: the session then counts as played however it ends (H9). */
  stopRequested: boolean;
  /** The one stop in flight, shared by a second Stop click and `terminateAll`. */
  stopping?: Promise<void>;
}

/**
 * §23.5 and §23.6, as two callbacks rather than a dependency.
 *
 * Handed in after construction so a launch never waits on Syncthing and the two
 * stores can be built in either order — and so a build with save syncing switched
 * off is exactly Phase 13's code path with two `undefined`s.
 */
export interface SyncHooks {
  /** §23.6: a managed session ended, so ask Syncthing to look **now**. */
  readonly onSessionEnded: (rootPath: string) => void;
  /** §23.5: does the other device have changes for this game that haven't arrived? */
  readonly checkBeforeLaunch: (rootPath: string, basename: string) => Promise<PreLaunchSaveCheck>;
}

export class LaunchStore {
  readonly #deps: LaunchStoreDeps;
  readonly #running = new Map<string, RunningEntry>();
  /** Play stats and history still being written for sessions that have ended. */
  readonly #recording = new Set<Promise<void>>();
  #sync: SyncHooks | undefined;
  #nextId = 1;

  constructor(deps: LaunchStoreDeps) {
    this.#deps = deps;
  }

  /** Wires §23's two touch points into the lifecycle this store already observes. */
  setSyncHooks(hooks: SyncHooks): void {
    this.#sync = hooks;
  }

  /** What a Play action should do next, decided without spawning anything (§11.5). */
  async resolve(request: LaunchRequest): Promise<LaunchResolution> {
    const { rootPath, system, romPath } = request;
    const settings = await this.#deps.settings.read();
    const resolution = resolveEmulator(settings.launch, system);
    const kind: EmulatorKind =
      resolution.config?.kind ?? (resolution.standalonePreferred ? 'custom' : 'retroarch');
    const core = kind === 'retroarch' ? resolveCore(system, resolution.config?.core) : undefined;

    const retroarchReady =
      kind === 'retroarch' ? await this.#deps.installer.isRetroArchPresent() : true;
    const coreReady =
      kind === 'retroarch' && core !== undefined
        ? await this.#deps.installer.isCorePresent(core)
        : kind !== 'retroarch';

    return {
      system,
      romPath,
      needsFirstLaunch: resolution.needsFirstLaunch,
      ...(resolution.config === undefined ? {} : { kind: resolution.config.kind }),
      standalonePreferred: resolution.standalonePreferred,
      ...(resolution.recommendedCore === undefined
        ? {}
        : { recommendedCore: resolution.recommendedCore }),
      ...(core === undefined ? {} : { core }),
      retroarchReady,
      coreReady,
      bios: biosLaunchGate(system, kind, await this.#coverage(rootPath, system)),
      // §23.5's softer second check, resolved here rather than at spawn time so
      // the renderer can show it *before* the click that would cause the
      // conflict. Advisory always (Q33): this is the only moment a conflict can
      // still be avoided rather than resolved, and blocking would strand
      // somebody whose handheld is simply not with them.
      ...(await this.#outstandingSaves(request)),
    };
  }

  /** The §23.5 check, and never a reason a launch fails to resolve. */
  async #outstandingSaves(request: LaunchRequest): Promise<{ saves?: PreLaunchSaveCheck }> {
    const hooks = this.#sync;
    if (hooks === undefined) {
      return {};
    }
    try {
      const index = await this.#deps.indexes.load(request.rootPath);
      const game =
        index === undefined ? undefined : findGame(index, request.system, request.romPath);
      if (game === undefined) {
        return {};
      }
      const check = await hooks.checkBeforeLaunch(request.rootPath, game.basename);
      return check.status === 'clear' ? {} : { saves: check };
    } catch (cause) {
      this.#deps.logger.debug('Could not check for outstanding saves', { cause: String(cause) });
      return {};
    }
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
      onProgress: (progress) =>
        options.onProgress?.({ completed, total, message: progress.message }),
    });
    completed += 1;

    if (request.elevate === true) {
      // §22.3: download unelevated, then elevate the batch move once. Kept
      // whole and separate — mixing it into the loop below would mean one UAC
      // prompt per core, which is the thing this exists to avoid.
      return {
        retroarchInstalled: retro.installed,
        systems: targets.length,
        ...(await this.#installElevated(cores, replacing, { total, completed, options })),
      };
    }

    let coresInstalled = 0;
    let coresPresent = 0;
    for (const core of cores) {
      options.signal?.throwIfAborted();
      const outcome = await this.#deps.installer.ensureCore(core, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(replacing.has(core) ? { replace: true } : {}),
        onProgress: (progress) =>
          options.onProgress?.({ completed, total, message: progress.message }),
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
   * The §22.3 path: stage every core into the app's own folder, then move the
   * whole batch under **one** elevation.
   *
   * A declined UAC prompt is a normal outcome — the downloads are kept, nothing
   * was written, and the caller is told so it can fall back to §21.4's
   * steer-to-managed. A part-finished move says how far it got rather than
   * reporting a success nobody would find on disk.
   */
  async #installElevated(
    cores: readonly string[],
    replacing: ReadonlySet<string>,
    context: { total: number; completed: number; options: PrepareOptions },
  ): Promise<{ coresInstalled: number; coresPresent: number; elevated: ElevatedOutcome }> {
    const { options } = context;
    let completed = context.completed;
    const report = (message: string): void =>
      options.onProgress?.({ completed, total: context.total, message });

    const staged: StagedCore[] = [];
    let coresPresent = 0;
    for (const core of cores) {
      options.signal?.throwIfAborted();
      const entry = await this.#deps.installer.stageCore(core, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        onProgress: (progress) =>
          options.onProgress?.({ completed, total: context.total, message: progress.message }),
      });
      completed += 1;
      if (entry === undefined) {
        continue;
      }
      if (entry.present && !replacing.has(core)) {
        // Already in the install: never replaced without an explicit choice
        // (§21.4), elevated least of all.
        coresPresent += 1;
        this.#deps.installer.discardStaged(core);
        continue;
      }
      staged.push(replacing.has(core) ? { ...entry, replace: true } : entry);
      report(`Downloaded ${core}`);
    }

    const root = await this.#deps.installer.installRoot();
    if (root === undefined || staged.length === 0) {
      return { coresInstalled: 0, coresPresent, elevated: { status: 'moved', moved: 0 } };
    }
    const plan = planElevatedInstall(this.#deps.installer.coresDir(root), staged);
    report('Waiting for Windows to allow the install…');
    const outcome = await moveCoresElevated(plan, {
      logger: this.#deps.logger,
      countMoved: () => countLandedMoves(plan, existsSync),
    });
    if (outcome.status === 'moved') {
      for (const move of plan.moves) {
        this.#deps.installer.discardStaged(move.core);
      }
    }
    return {
      coresInstalled: outcome.status === 'moved' ? outcome.moved : 0,
      coresPresent,
      elevated: outcome,
    };
  }

  /**
   * Verifies an executable the user picked as their own RetroArch (§21.2, task
   * 21.7). **Chooses only** — nothing is persisted until the user confirms, like
   * `library:choose-root`.
   */
  async probeRetroArch(exePath: string): Promise<RetroArchProbe> {
    const { verdict, facts, cores, coresDir, systemDir } =
      await this.#deps.installer.probeInstall(exePath);
    return {
      exePath: facts.exePath,
      installDir: verdict.installDir,
      verdict,
      installedCores: cores.length,
      coresDir,
      coresMoved: !samePath(coresDir, path.join(verdict.installDir, RETROARCH_CORES_DIRNAME)),
      ...(facts.version === undefined ? {} : { version: facts.version }),
      ...(systemDir === undefined ? {} : { systemDir }),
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
    // §22.2/§22.4: where the cores really are, and what RetroArch calls them.
    // Both are read-only refinements — an install with neither a config nor an
    // `info/` folder produces exactly the Phase 21 payload.
    const coresDir =
      installDir === undefined ? undefined : this.#deps.installer.coresDir(installDir);
    const info =
      installDir === undefined ? {} : await this.#deps.installer.readCoreInfo(installDir);
    const coreLabels: Record<string, string> = {};
    for (const [core, entry] of Object.entries(info)) {
      const label = labelFor(core, entry);
      if (label !== core) {
        coreLabels[core] = label;
      }
    }
    const systemDir = await this.#deps.installer.configuredSystemDir();
    return {
      audit,
      ...(installDir === undefined ? {} : { installDir }),
      source: settings.launch.retroarchSource ?? 'managed',
      canInstallCores: await this.#deps.installer.canInstallCores(),
      ...(coresDir === undefined ? {} : { coresDir }),
      ...(coresDir === undefined || installDir === undefined
        ? {}
        : { coresMoved: !samePath(coresDir, path.join(installDir, RETROARCH_CORES_DIRNAME)) }),
      ...(systemDir === undefined ? {} : { systemDir }),
      ...(Object.keys(coreLabels).length === 0 ? {} : { coreLabels }),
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
        : await this.#playRetroArch(
            request,
            game.basename,
            config,
            settings.biosPath,
            settings.launch.retroarchDir,
            settings.sync,
          );
    return running;
  }

  listRunning(): RunningGame[] {
    return [...this.#running.values()].map((entry) => entry.game);
  }

  /**
   * Stops a running child by its launch id (H9): asks it to close the way its
   * own window's ✕ would, so RetroArch writes the game's SRAM on the way out,
   * and ends it only if it has not gone within `GRACEFUL_STOP_TIMEOUT_MS`.
   * Returns at once — the running set updates when the child actually exits.
   */
  terminate(launchId: string): boolean {
    const entry = this.#running.get(launchId);
    if (entry === undefined) {
      return false;
    }
    void this.#stop(entry);
    return true;
  }

  /**
   * Stops every running child, gracefully first, and **resolves once they are
   * all gone** (H9) — for shutdown to await before the app exits. Without the
   * wait the children die with the app's process tree, which is the very
   * `TerminateProcess` this exists to avoid. Worst case it takes
   * `GRACEFUL_STOP_TIMEOUT_MS + FORCE_STOP_WAIT_MS`; it never rejects.
   */
  async terminateAll(): Promise<void> {
    await Promise.all([...this.#running.values()].map((entry) => this.#stop(entry)));
    // Including sessions that ended just before: quitting must not drop them.
    await Promise.all(this.#recording);
  }

  /** Tracks a write `terminateAll` must wait for. A failure is a log line. */
  #record(what: string, write: Promise<void>): void {
    const settled = write
      .catch((cause: unknown) => this.#deps.logger.warn(what, { cause: String(cause) }))
      .finally(() => this.#recording.delete(settled));
    this.#recording.add(settled);
  }

  #stop(entry: RunningEntry): Promise<void> {
    entry.stopRequested = true;
    entry.stopping ??= stopChild(entry.child, entry.exited, { logger: this.#deps.logger }).then(
      (outcome) => {
        this.#deps.logger.info('Stopped the emulator', {
          launchId: entry.game.launchId,
          outcome,
        });
      },
      (cause) => {
        this.#deps.logger.warn('Could not stop the emulator', { cause: String(cause) });
      },
    );
    return entry.stopping;
  }

  async #playCustom(
    request: LaunchRequest,
    basename: string,
    config: EmulatorConfig,
  ): Promise<LaunchResult> {
    const executablePath = config.executablePath;
    const outcome = emulatorPathOutcome({
      kind: 'custom',
      customExecutableExists: executablePath !== undefined && existsSync(executablePath),
      ...(executablePath === undefined ? {} : { customExecutablePath: executablePath }),
    });
    if (outcome === 'custom-script') {
      // A `.bat`/`.cmd` can never be spawned safely (M22) — said plainly, before
      // `spawn` would have thrown `EINVAL` at it.
      return { launched: false, reason: 'launch-failed', detail: BATCH_SCRIPT_REFUSAL };
    }
    // A configured custom emulator whose `.exe` is gone is recoverable, not a
    // hard error (§17.4): return the refusal (the `custom-missing` verdict of
    // `emulatorPathOutcome`) so the renderer can offer to re-point it or switch
    // to managed RetroArch.
    if (executablePath === undefined || outcome === 'custom-missing') {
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
    sync: SyncSettings,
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
            ...(retroarchDir === undefined || retroarchDir.trim() === ''
              ? {}
              : { path: retroarchDir }),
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

    const appendConfigPath = await this.#writeOverrideConfig(
      request.rootPath,
      biosPathSetting,
      sync,
    );
    const args = buildRetroArchArgs({
      corePath,
      appendConfigPath,
      romPath: request.romPath,
      ...(config.extraArgs === undefined ? {} : { extraArgs: config.extraArgs }),
    });
    return this.#spawn(request, basename, 'retroarch', exePath, args);
  }

  /**
   * Writes the `--appendconfig` override pointing `system_directory` at the
   * library BIOS (§11.4) and the save folders at the shared saves tree (§23.3).
   *
   * The shared folder is `<library>/Saves` unless the user moved it: a folder
   * another program synchronises has to be user-visible and stable, which
   * `userData` is neither — portable mode relocates it (§17), and nothing else
   * is expected to follow the app around. The directories are created here
   * because RetroArch will not create a `savefile_directory` that does not
   * exist; it silently falls back, which is the failure this whole section is
   * about.
   */
  async #writeOverrideConfig(
    rootPath: string,
    biosPathSetting: string | undefined,
    sync: SyncSettings,
  ): Promise<string> {
    const biosDir = biosDirectoryFor(this.#deps.fs, rootPath, biosPathSetting);
    const dirs = resolveSaveDirs(sync, rootPath);
    if (dirs !== undefined) {
      // RetroArch will not create a `savefile_directory` that does not exist —
      // it silently falls back to its own (verified, task 27.12). Creating them
      // is what makes the override real rather than decorative.
      await Promise.all([
        this.#ensureSaveDirectory(dirs.saveDir),
        this.#ensureSaveDirectory(dirs.stateDir),
      ]);
    }
    // §23.3: pinned, never inherited — the join depends on it. It was a literal
    // `true`, which was right while `dirs` was always a folder this app had just
    // created and filled; task 27.12's adopt path made it the user's own folder,
    // full of saves their RetroArch laid out, and pinning sorting *on* for an
    // install that had it off leaves every one of them invisible.
    const sortByCore =
      dirs === undefined
        ? true
        : saveSortingFor(sync, await this.#deps.installer.sortsSavesByCore());
    const configPath = path.join(this.#deps.userDataPath, OVERRIDE_CONFIG_NAME);
    await writeFileAtomic(
      configPath,
      buildOverrideConfig({
        systemDir: biosDir,
        ...(dirs === undefined
          ? {}
          : { saveDir: dirs.saveDir, stateDir: dirs.stateDir, sortByCore }),
      }),
    );
    return configPath;
  }

  /**
   * Creates a save directory, best-effort. A read-only library still launches:
   * RetroArch falls back to its own folder, the save is not lost, and the sync
   * simply has nothing to carry — a worse outcome than syncing, not a failure
   * to play.
   */
  async #ensureSaveDirectory(directory: string): Promise<void> {
    try {
      await mkdir(directory, { recursive: true });
    } catch (cause) {
      this.#deps.logger.warn('Could not create the shared saves folder', {
        directory,
        cause: String(cause),
      });
    }
  }

  /**
   * Spawns the child, tracks it, and wires its exit to play tracking + a
   * broadcast.
   *
   * **Waits for the spawn to actually happen before reporting it.** `spawn()`
   * returns a `ChildProcess` immediately and reports failure later, on the
   * `error` event — so returning `{ launched: true }` on the next line said
   * "Launching" for an executable that was never going to start, and the user
   * watched for a window that never came. Node emits exactly one of `spawn` or
   * `error`, which makes the wait bounded and the answer definite.
   */
  async #spawn(
    request: LaunchRequest,
    basename: string,
    kind: EmulatorKind,
    executablePath: string,
    args: readonly string[],
  ): Promise<LaunchResult> {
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

    this.#deps.logger.info('Launching game', {
      executablePath,
      system: request.system,
      basename,
      kind,
    });
    let child: ChildProcess;
    try {
      child = spawn(executablePath, [...args], {
        cwd: path.dirname(executablePath),
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (cause) {
      // `spawn` can also throw synchronously — `EINVAL` for a `.bat`/`.cmd`
      // (Node's CVE-2024-27980 hardening), a malformed path — and that is the
      // same answer as the `error` event below, not a generic IPC failure (M22).
      const failure = cause instanceof Error ? cause : new Error(String(cause));
      this.#deps.logger.error('Emulator could not be spawned', {
        executablePath,
        cause: String(failure),
      });
      return {
        launched: false,
        reason: 'launch-failed',
        detail: humaniseErrorMessage(failure.message),
      };
    }

    // Exactly one of these fires, and until one of them does there is nothing
    // truthful to tell the user.
    const failure = await new Promise<Error | undefined>((resolve) => {
      child.once('spawn', () => resolve(undefined));
      child.once('error', (cause: Error) => resolve(cause));
    });

    if (failure !== undefined) {
      this.#deps.logger.error('Emulator failed to start', {
        executablePath,
        cause: String(failure),
      });
      // Never entered `#running`, so there is no session to finish and no play
      // time to record — a game that did not start did not run for 0 seconds.
      return {
        launched: false,
        reason: 'launch-failed',
        detail: humaniseErrorMessage(failure.message),
      };
    }

    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    child.on('error', (cause) => {
      // After a successful spawn this is a mid-flight failure, not a start-up
      // one; the child is tracked by now, so it has to be finished properly.
      this.#deps.logger.error('The emulator stopped unexpectedly', {
        executablePath,
        cause: String(cause),
      });
      this.#finish(launchId, null);
      markExited();
    });
    child.on('exit', (code) => {
      this.#finish(launchId, code);
      markExited();
    });

    this.#running.set(launchId, { child, game, exited, stopRequested: false });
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
    this.#deps.logger.info('Emulator exited', {
      launchId,
      code,
      basename: entry.game.basename,
      stopRequested: entry.stopRequested,
    });

    // Play tracking is written only for a managed (RetroArch) session that
    // ended cleanly or because the user stopped it (§11.6, H9); custom
    // emulators the app cannot reliably observe are skipped.
    if (
      countsAsPlayed({ code, stopRequested: entry.stopRequested }) &&
      entry.game.kind === 'retroarch'
    ) {
      this.#record('Could not record play stats', this.#recordPlay(entry.game));
      // §22.8 (task 25.5): the session history records **managed launches only**,
      // for the same reason — a custom emulator is spawned and forgotten, so
      // timing it would be a number the app made up.
      this.#record('Could not record the play session', this.#recordSession(entry.game));
    }

    // §23.6's kick, on **every** managed exit — including a crash, because a
    // crashed emulator has still written whatever it wrote. Best-effort: a
    // failed kick is a log line inside the store, never a failed launch and
    // never a dialog. Without it the save syncs on the next rescan interval,
    // which may be an hour after the handheld was picked up.
    if (entry.game.kind === 'retroarch') {
      this.#sync?.onSessionEnded(entry.game.rootPath);
    }
  }

  /** Appends the finished session; the pure policy decides if it counts (§22.8). */
  async #recordSession(game: RunningGame): Promise<void> {
    const history = this.#deps.history;
    if (history === undefined) {
      return;
    }
    const startedAt = Date.parse(game.startedAt);
    if (!Number.isFinite(startedAt)) {
      return;
    }
    await history.append({
      rootPath: game.rootPath,
      system: game.system,
      romPath: game.romPath,
      basename: game.basename,
      startedAt: game.startedAt,
      durationMs: Date.now() - startedAt,
    });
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

  /** §10 coverage for one system as the launch gate reads it (M26), from the stored inventory. */
  async #coverage(rootPath: string, system: string): Promise<LaunchBiosCoverage> {
    const index = await this.#deps.indexes.load(rootPath);
    return launchCoverageForSystem(system, index?.bios);
  }
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
