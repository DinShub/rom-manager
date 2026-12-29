import { compareVersions } from '../app/update';
import { isBatchScript } from './launch-plan';
import { DEFAULT_RETROARCH_VERSION, RETROARCH_EXE_NAME } from './retroarch';

/**
 * Verifying an existing RetroArch install (§21.2, task 21.1).
 *
 * The main process gathers **facts** — does the exe exist, what is it called, is
 * there a `cores/` folder beside it, can that folder be written to, and what did
 * `retroarch.exe --version` say if it answered — and every *judgement* is made
 * here. Pure and Node-free, so all five verdicts are unit-tested without a disk,
 * exactly as `portable.ts` splits the writability probe from the decision it
 * feeds (§17.2).
 *
 * The posture is §18.2's: **warn, never filter**. Only one thing is actually
 * refused — no `cores/` folder, because then there is nowhere for a core to go
 * and nothing to inventory. A renamed exe, a read-only folder and a silent
 * `--version` are all notes the user reads and decides about.
 */

/** What the main process observed about a candidate install. */
export interface RetroArchFacts {
  /** The exe the user picked. */
  readonly exePath: string;
  /** Whether that file is actually there. */
  readonly exists: boolean;
  /** Its file name, lower-cased comparison happens here. */
  readonly fileName: string;
  /** Whether `<dir>/cores` exists beside it. */
  readonly hasCoresFolder: boolean;
  /** The **real** probe's answer — mkdir/write/unlink, never an ACL guess (§21.2). */
  readonly writable: boolean;
  /** What `retroarch.exe --version` printed, when it answered at all. */
  readonly version?: string;
}

/**
 * §21.2's table. `ok` and `unnamed` proceed; the others do not. `unnamed` is
 * stored with its file name (`LaunchSettings.retroarchExe`, M27), so a renamed
 * build launches by the name the user picked. `script` is a `.bat`/`.cmd`,
 * which can never be spawned without a shell (M22).
 */
export type RetroArchVerdictCode = 'ok' | 'unnamed' | 'no-cores-folder' | 'not-found' | 'script';

/** An orthogonal advisory — true of an accepted install, never a refusal. */
export interface RetroArchNote {
  readonly kind: 'renamed' | 'read-only' | 'unknown-version' | 'version-skew';
  readonly message: string;
}

export interface RetroArchVerdict {
  readonly code: RetroArchVerdictCode;
  /** May the flow proceed to the core inventory (§21.3)? */
  readonly accepted: boolean;
  /** The install root — the exe's own directory, which is what gets stored. */
  readonly installDir: string;
  /** Why it was refused, for the two codes that refuse. */
  readonly reason?: string;
  /** Notes that never block: a renamed exe, a read-only folder, an old version. */
  readonly notes: readonly RetroArchNote[];
  /**
   * Whether cores may be downloaded **into** this install. False for a read-only
   * one, which still launches games perfectly well — §21.4 steers the download to
   * the managed install instead, decided here rather than mid-download.
   */
  readonly canInstallCores: boolean;
}

/**
 * The oldest frontend we do not warn about. Cores come from the buildbot's
 * **nightly** tree whatever the frontend version (§21.6), which normally loads in
 * an older RetroArch — but "normally" is a tendency, not a guarantee, so an
 * install more than a couple of minor versions behind the pinned stable gets a
 * note. It never blocks: the user who pointed at that install knows more about it
 * than the app does.
 */
export const RETROARCH_VERSION_SKEW_FLOOR = '1.15.0';

/** The judgement over the facts (§21.2). */
export function verifyRetroArch(facts: RetroArchFacts): RetroArchVerdict {
  const installDir = directoryOf(facts.exePath);
  const notes: RetroArchNote[] = [];

  if (!facts.exists) {
    return {
      code: 'not-found',
      accepted: false,
      installDir,
      reason: 'That file is not there any more. Pick the RetroArch executable again.',
      notes,
      canInstallCores: false,
    };
  }

  if (isBatchScript(facts.fileName)) {
    return {
      code: 'script',
      accepted: false,
      installDir,
      reason:
        'That is a batch file, not RetroArch. Batch files cannot be launched directly — pick retroarch.exe itself.',
      notes,
      canInstallCores: false,
    };
  }

  if (!facts.hasCoresFolder) {
    return {
      code: 'no-cores-folder',
      accepted: false,
      installDir,
      reason:
        'There is no cores folder beside that executable, so this does not look like a RetroArch install — there would be nowhere to put a core and nothing to inventory.',
      notes,
      canInstallCores: false,
    };
  }

  if (!facts.writable) {
    notes.push({
      kind: 'read-only',
      message:
        'This folder cannot be written to — a RetroArch under Program Files usually cannot. Games still launch from it; new cores go to the app-managed install instead.',
    });
  }

  const skew = versionSkewNote(facts.version);
  if (skew !== undefined) {
    notes.push(skew);
  }

  const named = facts.fileName.trim().toLowerCase() === RETROARCH_EXE_NAME;
  if (!named) {
    // Warn, do not refuse: a renamed or forked build is the user's business.
    return {
      code: 'unnamed',
      accepted: true,
      installDir,
      notes: [
        {
          kind: 'renamed',
          message: `That executable is not called ${RETROARCH_EXE_NAME}. If it is a renamed or forked RetroArch, carry on — the app will launch it by this name and only writes into its cores folder.`,
        },
        ...notes,
      ],
      canInstallCores: facts.writable,
    };
  }

  return { code: 'ok', accepted: true, installDir, notes, canInstallCores: facts.writable };
}

/**
 * The §21.6 note: cores are built against a current RetroArch, and this install
 * reports something older. Stated, never policed — a core that genuinely fails to
 * load surfaces through the existing launch-failure path (§11.5).
 */
export function versionSkewNote(version: string | undefined): RetroArchNote | undefined {
  const reported = version?.trim();
  if (reported === undefined || reported === '') {
    return {
      kind: 'unknown-version',
      message:
        'This install did not report its version. That is not a problem — it only means the app cannot tell you how far behind the current cores it is.',
    };
  }
  if (compareVersions(reported, RETROARCH_VERSION_SKEW_FLOOR) >= 0) {
    return undefined;
  }
  return {
    kind: 'version-skew',
    message: `Cores are built against a current RetroArch (the app pins ${DEFAULT_RETROARCH_VERSION}); this install reports ${reported}. Usually fine — if a core refuses to load, updating RetroArch is the fix.`,
  };
}

/**
 * Parses `retroarch.exe --version` output down to the bare version. It prints
 * something like `RetroArch 1.19.1 (Git 1234abc)`, and older builds vary, so the
 * first dotted number wins and anything unrecognisable is simply "unknown".
 */
export function parseRetroArchVersion(output: string): string | undefined {
  const match = /(\d+\.\d+(?:\.\d+)?)/.exec(output);
  return match?.[1];
}

/** The exe's own directory — what `retroarchDir` is set to (§21.2). */
function directoryOf(exePath: string): string {
  const trimmed = exePath.trim();
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  if (index <= 0) {
    return trimmed;
  }
  // `C:` alone is a drive's *current* folder, so a root keeps its separator.
  const isDriveRoot = /^[a-z]:$/i.test(trimmed.slice(0, index));
  return trimmed.slice(0, isDriveRoot ? index + 1 : index);
}
