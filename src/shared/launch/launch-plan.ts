import type { BiosCoverage, BiosCoverageEntry, LaunchBiosCoverage } from '../bios/bios-coverage';
import type { BiosRequirement } from '../bios/bios-table';
import {
  coreRecommendationFor,
  resolveCore,
  systemHasManagedCore,
  systemNeedsBios,
} from './core-table';
import { emulatorConfigFor } from './launch-settings';
import type { EmulatorConfig, EmulatorKind, LaunchSettings } from './launch-settings';

/**
 * The pure launch decisions (§11.5, task 13.7).
 *
 * Given the launch settings, the recommended-core table and — for the gate — the
 * §10 BIOS coverage, this decides *what* a Play action does before any process is
 * spawned or anything downloaded: which emulator runs the game (or that none is
 * configured yet, so the first-launch prompt is due), whether a `needsBios` core
 * is safe to launch, and, for the "Prepare launching" batch, which cores the
 * present systems will need. Node-free and unit-tested; the main process turns
 * these decisions into spawns and downloads.
 */

/** How a system will be launched, once resolved (§11.5). */
export interface EmulatorResolution {
  readonly system: string;
  /** The stored per-system override that will run it, when one exists. */
  readonly config?: EmulatorConfig;
  /** True when nothing is configured yet — show the first-launch prompt (§11.5). */
  readonly needsFirstLaunch: boolean;
  /** RetroArch has no usable core for this system — steer to a custom emulator (§11.3). */
  readonly standalonePreferred: boolean;
  /** The table's recommended core, when it knows one (for the prompt's copy). */
  readonly recommendedCore?: string;
}

/**
 * Resolves the emulator for a system (§11.5, step 1). A stored override wins; with
 * none, the caller shows the first-launch prompt — even though there is a global
 * default kind, a system is only configured once the user has confirmed it, so a
 * fresh system always prompts (§11.5).
 */
export function resolveEmulator(settings: LaunchSettings, system: string): EmulatorResolution {
  const recommendation = coreRecommendationFor(system);
  const standalonePreferred =
    recommendation?.standalonePreferred === true || !systemHasManagedCore(system);
  const base: EmulatorResolution = {
    system,
    needsFirstLaunch: true,
    standalonePreferred,
    ...(recommendation?.core === undefined ? {} : { recommendedCore: recommendation.core }),
  };

  const config = emulatorConfigFor(settings, system);
  return config === undefined ? base : { ...base, config, needsFirstLaunch: false };
}

/**
 * The default config to store when the user accepts a kind at the first-launch
 * prompt (§11.5). RetroArch stores a bare config (the launch resolves the core
 * from the table); a `custom` config cannot be synthesised — the UI collects the
 * executable and template first — so `undefined` is returned for it, as it is for
 * a RetroArch choice on a system with no managed core.
 */
export function defaultEmulatorConfig(
  system: string,
  kind: EmulatorKind,
): EmulatorConfig | undefined {
  if (kind === 'retroarch') {
    return systemHasManagedCore(system) ? { system, kind: 'retroarch' } : undefined;
  }
  return undefined;
}

/** The verdict of the launch-time BIOS gate (§11.4, task 13.7). */
export interface BiosLaunchGate {
  /** The system's core needs a BIOS at all (only then is anything gated). */
  readonly required: boolean;
  /** True when the required BIOS are present, or nothing is required. */
  readonly satisfied: boolean;
  /** True only when coverage was actually consulted — false when the table does
   * not cover this system's BIOS, so presence could not be verified (§10.3, Q5). */
  readonly checked: boolean;
  /** The launch should not proceed: a required BIOS is missing, `bad` or misnamed (§11.4). */
  readonly blocked: boolean;
  /** The required BIOS still needed, for the warning ("needs dc_flash.bin"). */
  readonly missing: readonly BiosRequirement[];
  /**
   * Required BIOS the user *has*, under a name the core will not look for — the
   * fix is the BIOS panel's *Fix name* (§10.6), not an import. Each one's
   * requirement is also in `missing`, since the launch is blocked on it (M26).
   */
  readonly misnamed: readonly BiosFileAt[];
  /**
   * Required BIOS found only in a `BIOS/<folder>/` subfolder (§22.6). Counted —
   * the table cannot say where each core reads, and a false block is worse than
   * a miss — but worth telling the user if the core then fails to boot. Never
   * blocks (M26).
   */
  readonly unverifiedLocation: readonly BiosFileAt[];
}

/** A required BIOS and the file on disk that stands for it. */
export interface BiosFileAt {
  readonly requirement: BiosRequirement;
  readonly path: string;
  /** The file's current name, when it is not the one the core wants. */
  readonly presentAs?: string;
}

/**
 * Whether a launch may proceed given §10 coverage (§11.4). Only managed RetroArch
 * is gated — for a custom emulator the BIOS are the user's own concern (§11.7).
 * A system whose BIOS the table does not cover is *not* blocked blind: the gate
 * reports `checked: false` so the UI can note it could not verify, rather than
 * fabricate an always-missing requirement (§10.3's narrow-and-correct posture).
 *
 * The coverage is the **launch** reading (`launchCoverageForSystem`), not the
 * collection view's: a misnamed copy blocks, a subfolder copy warns (M26).
 */
export function biosLaunchGate(
  system: string,
  kind: EmulatorKind,
  coverage: LaunchBiosCoverage | undefined,
): BiosLaunchGate {
  const required = kind === 'retroarch' && systemNeedsBios(system);
  const none = { missing: [], misnamed: [], unverifiedLocation: [] };
  if (!required) {
    return { required: false, satisfied: true, checked: false, blocked: false, ...none };
  }
  if (coverage === undefined || coverage.entries.length === 0) {
    return { required: true, satisfied: true, checked: false, blocked: false, ...none };
  }
  return {
    required: true,
    satisfied: coverage.satisfied,
    checked: true,
    blocked: !coverage.satisfied,
    missing: coverage.missingRequired,
    misnamed: coverage.misnamed.flatMap(fileAt),
    unverifiedLocation: coverage.unverifiedLocation.flatMap(fileAt),
  };
}

function fileAt(entry: BiosCoverageEntry): BiosFileAt[] {
  if (entry.path === undefined) {
    return [];
  }
  return [
    {
      requirement: entry.requirement,
      path: entry.path,
      ...(entry.presentAs === undefined ? {} : { presentAs: entry.presentAs }),
    },
  ];
}

/** The coverage row for a system, from the derived list (case-insensitive). */
export function findSystemCoverage(
  coverages: readonly BiosCoverage[],
  system: string,
): BiosCoverage | undefined {
  const key = system.trim().toLowerCase();
  return coverages.find((coverage) => coverage.system.toLowerCase() === key);
}

/**
 * Whether a launch is blocked by an emulator path that no longer exists (§17.4,
 * task 15.4). Pure so the branch is unit-tested; the caller supplies the
 * filesystem facts (does the custom `.exe` exist, was RetroArch's exe found, was
 * the RetroArch folder user-set-and-broken) and this decides the outcome:
 *
 * - `custom-missing` — a custom emulator whose `.exe` is gone → recovery dialog.
 * - `custom-script` — a custom emulator that is a `.bat`/`.cmd` batch script,
 *   which cannot be launched safely at all → {@link BATCH_SCRIPT_REFUSAL}.
 * - `user-retroarch-missing` — the user pointed at an external RetroArch folder
 *   that has no `retroarch.exe` → recovery dialog.
 * - `needs-preparation` — the *managed* RetroArch simply is not downloaded yet;
 *   the normal, portable download path, kept distinct from the two above.
 * - `ok` — the path is healthy; proceed.
 */
export type EmulatorPathOutcome =
  | 'ok'
  | 'custom-missing'
  | 'custom-script'
  | 'user-retroarch-missing'
  | 'needs-preparation';

export interface EmulatorPathFacts {
  readonly kind: EmulatorKind;
  /** `custom`: whether the configured executable exists on disk. */
  readonly customExecutableExists?: boolean;
  /** `custom`: the configured executable, for the batch-script check. */
  readonly customExecutablePath?: string;
  /** `retroarch`: whether a `retroarch.exe` was found (managed or user folder). */
  readonly retroarchExeFound?: boolean;
  /** `retroarch`: whether the user set an external folder that has no `retroarch.exe`. */
  readonly userRetroarchDirBroken?: boolean;
}

/**
 * True for a Windows batch script (`.bat`/`.cmd`), however its name is cased or
 * padded — Windows ignores trailing dots and spaces, and so does Node's check.
 *
 * Node refuses to spawn one without a shell (the CVE-2024-27980 hardening): the
 * `spawn` call throws `EINVAL` synchronously. Running it *through* `cmd.exe`
 * instead is not a fix: a ROM path is an argument, and `cmd.exe` expands `%…%`
 * and, with delayed expansion, `!…!` inside it and treats `&` as a command
 * separator — there is no escaping that holds for every ROM name. A `.com` is
 * an ordinary executable image and spawns fine (verified on Node 26).
 */
export function isBatchScript(executablePath: string): boolean {
  return /\.(bat|cmd)[\s.]*$/i.test(executablePath.trim());
}

/** What the user is told when a batch script is configured as an emulator (M22). */
export const BATCH_SCRIPT_REFUSAL =
  'Batch files (.bat, .cmd) cannot be launched directly. Windows would run one through cmd.exe, which misreads ROM names containing %, ! or &. Choose the emulator’s .exe in Settings instead.';

export function emulatorPathOutcome(facts: EmulatorPathFacts): EmulatorPathOutcome {
  if (facts.kind === 'custom') {
    if (facts.customExecutableExists !== true) {
      return 'custom-missing';
    }
    return facts.customExecutablePath !== undefined && isBatchScript(facts.customExecutablePath)
      ? 'custom-script'
      : 'ok';
  }
  if (facts.retroarchExeFound === true) {
    return 'ok';
  }
  // Not found: a dead *user-set* folder is a broken path to recover from; the
  // managed default just needs downloading (`needs-preparation`).
  return facts.userRetroarchDirBroken === true ? 'user-retroarch-missing' : 'needs-preparation';
}

/** One system's managed-RetroArch download target for the "Prepare launching" batch. */
export interface PrepareTarget {
  readonly system: string;
  /** The core to ensure — the per-system override if valid, else the recommendation. */
  readonly core: string;
}

/**
 * The cores to pre-download for a set of present systems (§11.5, task 13.10).
 * Skips systems the user has configured as a custom emulator (their own concern)
 * and systems with no managed core (standalone-preferred), so "Prepare launching"
 * fetches exactly the cores managed launches will use.
 */
export function prepareTargets(
  settings: LaunchSettings,
  systems: readonly string[],
): PrepareTarget[] {
  const targets: PrepareTarget[] = [];
  const seen = new Set<string>();
  for (const system of systems) {
    const key = system.trim().toLowerCase();
    if (key === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const override = emulatorConfigFor(settings, system);
    if (override?.kind === 'custom') {
      continue; // the user runs this one with their own emulator
    }
    const core = resolveCore(system, override?.core);
    if (core !== undefined) {
      targets.push({ system, core });
    }
  }
  return targets;
}

/** The distinct cores across prepare targets — what the installer actually downloads. */
export function distinctCores(targets: readonly PrepareTarget[]): string[] {
  return [...new Set(targets.map((target) => target.core))];
}
