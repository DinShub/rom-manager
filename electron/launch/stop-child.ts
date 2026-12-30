import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

import {
  CLOSE_REQUEST_TIMEOUT_MS,
  FORCE_STOP_WAIT_MS,
  GRACEFUL_STOP_TIMEOUT_MS,
  afterCloseRequest,
  gracefulCloseRequest,
} from '../../src/shared/launch/game-stop';
import type { Logger } from '../logger';

/**
 * Stops one spawned emulator: ask, wait, then insist (§11.5, review 2026-12 H9).
 *
 * Thin by design — every decision is `src/shared/launch/game-stop.ts`; this runs
 * `taskkill`, waits on the child's own exit, and falls back to `child.kill()`.
 */

/** How the child ended up stopped. */
export type StopOutcome = 'already-exited' | 'closed' | 'forced' | 'still-running';

export interface StopChildOptions {
  readonly logger?: Logger;
  readonly timeoutMs?: number;
  readonly forceWaitMs?: number;
}

/**
 * Asks `child` to close and resolves once it has exited (or was given up on).
 * `exited` must be a promise created when the child was spawned and settled by
 * its `exit` — an `exit` that already fired will not fire for a late listener.
 */
export async function stopChild(
  child: ChildProcess,
  exited: Promise<unknown>,
  options: StopChildOptions = {},
): Promise<StopOutcome> {
  if (hasExited(child)) {
    return 'already-exited';
  }
  const pid = child.pid;
  const request = pid === undefined ? undefined : gracefulCloseRequest(pid, process.platform);
  let accepted = false;
  if (request === 'sigterm') {
    accepted = child.kill('SIGTERM');
  } else if (request !== undefined) {
    accepted = await runCloseRequest(request.file, request.args);
  }

  if (
    afterCloseRequest(accepted) === 'wait' &&
    (await exitedWithin(exited, options.timeoutMs ?? GRACEFUL_STOP_TIMEOUT_MS))
  ) {
    return 'closed';
  }
  if (hasExited(child)) {
    return 'closed';
  }

  options.logger?.warn('The emulator did not close when asked; ending it', { pid });
  child.kill('SIGKILL');
  return (await exitedWithin(exited, options.forceWaitMs ?? FORCE_STOP_WAIT_MS))
    ? 'forced'
    : 'still-running';
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Runs the close request; true when it was delivered (exit 0). Never throws. */
function runCloseRequest(file: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(file, [...args], { windowsHide: true, timeout: CLOSE_REQUEST_TIMEOUT_MS }, (error) =>
        resolve(error === null),
      );
    } catch {
      resolve(false);
    }
  });
}

async function exitedWithin(exited: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([exited.then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
