import type { BiosLaunchGate } from './launch-plan';
import type { EmulatorKind } from './launch-settings';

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
}

/** Why a spawn was refused, when it was (§11.5). */
export type LaunchRefusal =
  | 'needs-first-launch'
  | 'needs-preparation'
  | 'bios-blocked'
  | 'no-core'
  | 'not-configured';

/** The outcome of a `launch:play` attempt (§11.5). */
export interface LaunchResult {
  readonly launched: boolean;
  /** Set when refused rather than launched, so the UI can react precisely. */
  readonly reason?: LaunchRefusal;
  /** The gate, when refused for a missing required BIOS. */
  readonly bios?: BiosLaunchGate;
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
