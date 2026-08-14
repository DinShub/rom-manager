import type { AuditSystem, CoreAudit } from './core-inventory';
import type { BiosLaunchGate } from './launch-plan';
import type { EmulatorKind, RetroArchSource } from './launch-settings';
import type { RetroArchVerdict } from './retroarch-probe';
import type { PreLaunchSaveCheck } from '../sync/sync-status';

/**
 * The launch feature's IPC data shapes (§11.5, tasks 13.8–13.10).
 *
 * Shared by the contract (`ipc/contract.ts`) and the renderer's launch service so
 * a channel cannot be reshaped on one side only, exactly like `scrape-flow.ts`
 * for scraping. Node-free — plain data, no behaviour.
 */

/** Identifies the game a launch acts on. */
export interface LaunchRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
}

/**
 * What a Play action should do next, decided without spawning or downloading
 * anything (§11.5, step 1). The renderer reads this to choose between the
 * first-launch prompt, a prepare (download) task, a BIOS warning, or a straight
 * spawn.
 */
export interface LaunchResolution {
  readonly system: string;
  readonly romPath: string;
  /** No emulator configured yet — show the first-launch prompt (§11.5). */
  readonly needsFirstLaunch: boolean;
  /** The configured kind, when one exists. */
  readonly kind?: EmulatorKind;
  /** RetroArch has no core for this system — the prompt steers to custom (§11.3). */
  readonly standalonePreferred: boolean;
  /** The table's recommended core, for the prompt's copy. */
  readonly recommendedCore?: string;
  /** For a configured RetroArch system: the core that would run it. */
  readonly core?: string;
  /** Whether the managed RetroArch install is already present (else prepare first). */
  readonly retroarchReady: boolean;
  /** Whether the resolved core's `.dll` is already present (else prepare first). */
  readonly coreReady: boolean;
  /** The BIOS-coverage gate verdict (§11.4). */
  readonly bios: BiosLaunchGate;
  /**
   * §23.5's outstanding-save warning, present only when there is one — so a
   * library with no save syncing set up carries exactly the Phase 13 payload.
   *
   * Advisory, never a gate (Q33, resolved **never block**): unlike `bios`, this
   * has no `blocked` flag at all, because the shape is the policy. It stops
   * someone losing a session to a conflict they could have waited ten seconds to
   * avoid, and it never stops someone playing on a train.
   */
  readonly saves?: PreLaunchSaveCheck;
}

/** Why a spawn was refused, when it was (§11.5, §17.4). */
export type LaunchRefusal =
  | 'needs-first-launch'
  | 'needs-preparation'
  | 'bios-blocked'
  | 'no-core'
  | 'not-configured'
  | 'emulator-path-invalid'
  /**
   * The emulator was spawned and did not start (§11.5).
   *
   * Distinct from `emulator-path-invalid`, which is decided *before* spawning
   * by looking at the path. This one is the child process itself refusing —
   * deleted between the check and the spawn, not executable, blocked by
   * security software. Every launch used to report success the instant `spawn`
   * returned, which is before Node has emitted either `spawn` or `error`, so a
   * launch that never happened said "Launching" and then nothing appeared.
   */
  | 'launch-failed';

/**
 * A configured emulator path that no longer exists (§17.4) — a custom emulator's
 * `.exe`, or a user-chosen external RetroArch folder with no `retroarch.exe`. The
 * renderer names it in the recovery dialog and offers to re-point or switch to
 * managed RetroArch. Distinct from `needs-preparation`, which means the *managed*
 * RetroArch simply has not been downloaded yet (the normal, portable path).
 */
export interface EmulatorPathProblem {
  readonly system: string;
  readonly kind: EmulatorKind;
  /** The missing path, when one was configured (a custom `.exe`, or the dead RA folder). */
  readonly path?: string;
}

/** The outcome of a `launch:play` attempt (§11.5). */
export interface LaunchResult {
  readonly launched: boolean;
  /** Set when refused rather than launched, so the UI can react precisely. */
  readonly reason?: LaunchRefusal;
  /** The gate, when refused for a missing required BIOS. */
  readonly bios?: BiosLaunchGate;
  /** The broken emulator, when refused for `emulator-path-invalid` (§17.4). */
  readonly emulator?: EmulatorPathProblem;
  /** Why the spawn failed, when refused for `launch-failed`. */
  readonly detail?: string;
  /** The running-game handle, when launched. */
  readonly running?: RunningGame;
}

/** A game currently running in an emulator the app spawned (§11.5, step 4). */
export interface RunningGame {
  readonly launchId: string;
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly basename: string;
  readonly kind: EmulatorKind;
  /** ISO timestamp the child was spawned. */
  readonly startedAt: string;
}

/** Push payload: the set of running games changed (a spawn or an exit). */
export interface RunningGamesNotice {
  readonly running: readonly RunningGame[];
}

/** An executable the user picked, verified against the §21.2 facts (task 21.7). */
export interface RetroArchProbe {
  readonly exePath: string;
  /** The exe's own directory — what `retroarchDir` becomes if this is confirmed. */
  readonly installDir: string;
  readonly verdict: RetroArchVerdict;
  /** What `--version` said, when it answered (§21.6). */
  readonly version?: string;
  /** How many `*_libretro.dll` files are already there. */
  readonly installedCores: number;
  /**
   * Where this install's cores really live (§22.4, task 23.1) — `<installDir>/
   * cores` unless its own `retroarch.cfg` moved them. Sent always, so the UI can
   * say *which* folder it counted and will write into.
   */
  readonly coresDir?: string;
  /** True when that folder is not the assumed `<installDir>/cores`. */
  readonly coresMoved?: boolean;
  /**
   * RetroArch's own `system_directory`, when it names a folder that exists
   * (§22.4, task 23.2). **Offered**, never adopted — §10.2 leaves the library's
   * BIOS folder to the user, and `--appendconfig` overrides it per launch anyway.
   */
  readonly systemDir?: string;
}

/**
 * `launch:choose-retroarch`'s answer. Absent when the picker was cancelled — it
 * **chooses only**, and persists nothing until the user confirms, exactly like
 * `library:choose-root` (§21.2).
 */
export interface RetroArchProbeResult {
  readonly probe?: RetroArchProbe;
}

/** `launch:audit-cores` — the library's systems, with what the index knows. */
export interface CoreAuditRequest {
  readonly systems: readonly AuditSystem[];
}

export interface CoreAuditResult {
  readonly audit: CoreAudit;
  /** The install the cores were listed from; absent when none is installed yet. */
  readonly installDir?: string;
  /** Whether that install is the app's own or one the user pointed at (§21.2). */
  readonly source: RetroArchSource;
  /**
   * False for a read-only install (§21.4): it launches games perfectly well, it
   * just cannot receive files — so the picker offers the managed install instead.
   */
  readonly canInstallCores: boolean;
  /** The folder the cores were listed from and would be written into (§22.4). */
  readonly coresDir?: string;
  /** True when that is not `<installDir>/cores` — worth showing, never a warning. */
  readonly coresMoved?: boolean;
  /** RetroArch's own BIOS folder, when it has one that exists (§22.4, task 23.2). */
  readonly systemDir?: string;
  /**
   * `core → display label`, read from the install's own `info/*.info` (§22.2,
   * task 23.3). Absent, or missing an entry, means the picker shows the dll
   * basename — which is exactly what it did before this existed.
   */
  readonly coreLabels?: Readonly<Record<string, string>>;
}

/** One picker row's outcome, handed to `library:prepare-launch` (§21.4, task 21.8). */
export interface CoreInstallChoice {
  readonly system: string;
  readonly core: string;
  /** Replace an existing `.dll` — only ever from an explicit per-row choice (§21.9). */
  readonly replace?: boolean;
}
