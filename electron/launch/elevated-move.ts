import { execFile } from 'node:child_process';

import {
  elevatedLauncherScript,
  elevatedMoveScript,
  isUacDeclined,
} from '../../src/shared/launch/elevated-install';
import type { ElevatedInstallPlan } from '../../src/shared/launch/elevated-install';
import type { Logger } from '../logger';

/**
 * The one elevated act in the app (§22.3, task 23.4): moving already-downloaded
 * cores into a RetroArch the user cannot write to.
 *
 * Thin, like `metered.ts` and `seven-zip.ts`: the plan and both scripts are pure
 * (`src/shared/launch/elevated-install.ts`), this spawns them and reports what
 * happened. One `Start-Process -Verb RunAs` for the whole batch, so the user
 * sees a single UAC prompt however many cores were chosen — and declining it is
 * an ordinary outcome, not a failure.
 */

export type ElevatedMoveOutcome =
  | { readonly status: 'moved'; readonly moved: number }
  | { readonly status: 'declined' }
  | { readonly status: 'failed'; readonly moved: number; readonly detail: string };

export interface ElevatedMoveOptions {
  readonly logger?: Logger;
  /** How long the whole prompt-and-move gets; a user has to click, so minutes. */
  readonly timeoutMs?: number;
  /** Injectable runner, so the smoke can drive every branch without a UAC prompt. */
  readonly run?: (script: string) => Promise<{ code: number | null; stderr: string }>;
  /** Counts what actually landed, so a part-finished batch is reported honestly. */
  readonly countMoved?: () => number;
}

export const ELEVATED_MOVE_TIMEOUT_MS = 3 * 60 * 1000;

/** Runs the plan's moves under one elevation. Never throws — every end is an outcome. */
export async function moveCoresElevated(
  plan: ElevatedInstallPlan,
  options: ElevatedMoveOptions = {},
): Promise<ElevatedMoveOutcome> {
  if (plan.moves.length === 0) {
    return { status: 'moved', moved: 0 };
  }
  // UTF-16LE base64 is what `-EncodedCommand` expects, and it is why no path in
  // the batch can be quoted wrongly: the script never passes through a shell.
  const encoded = Buffer.from(elevatedMoveScript(plan), 'utf16le').toString('base64');
  const launcher = elevatedLauncherScript(encoded);

  let result: { code: number | null; stderr: string };
  try {
    result = await (options.run ?? ((script) => runPowerShell(script, options.timeoutMs)))(
      launcher,
    );
  } catch (cause) {
    // PowerShell itself could not be run — no prompt was ever shown, so this
    // is never a decline.
    const detail = String(cause);
    options.logger?.warn('Elevated core install could not start', { cause: detail });
    return { status: 'failed', moved: options.countMoved?.() ?? 0, detail };
  }

  // By exit code, which the launcher sets from Windows' error number — the
  // message text is localised and was only ever matched in English.
  if (isUacDeclined(result.code)) {
    options.logger?.info('The elevated core install was declined at the UAC prompt');
    return { status: 'declined' };
  }
  if (result.code === 0) {
    options.logger?.info('Installed cores as administrator', {
      count: plan.moves.length,
      coresDir: plan.coresDir,
    });
    return { status: 'moved', moved: options.countMoved?.() ?? plan.moves.length };
  }
  const detail =
    result.stderr.trim() === ''
      ? `PowerShell exited with ${String(result.code)}`
      : result.stderr.trim();
  options.logger?.warn('The elevated core install failed', { detail });
  return { status: 'failed', moved: options.countMoved?.() ?? 0, detail };
}

function runPowerShell(
  script: string,
  timeoutMs = ELEVATED_MOVE_TIMEOUT_MS,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof failure.code === 'number') {
          resolve({ code: failure.code, stderr: `${stderr}${failure.message}` });
          return;
        }
        // No PowerShell, or it could not be spawned at all: a real failure.
        reject(error);
      },
    );
  });
}
