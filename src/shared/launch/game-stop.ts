/**
 * Stopping a running game (§11.5–§11.6, review 2026-12 H9).
 *
 * *Stop*, and quitting the app with a game open, used to `child.kill()` the
 * emulator — `TerminateProcess` on Windows. RetroArch writes a game's SRAM when
 * the content unloads, so a save made since the last autosave was simply gone;
 * and the exit code of a killed process is `null`, so the session that was
 * played did not count either.
 *
 * The rule now: **ask first, then insist.** The emulator is asked to close the
 * way its own window's ✕ would ask it (on Windows `taskkill /PID` *without*
 * `/F`, which posts `WM_CLOSE`), given {@link GRACEFUL_STOP_TIMEOUT_MS} to
 * flush and exit, and only then ended. A stop the user asked for is a session
 * that happened, so it counts as a normal exit however it ended.
 *
 * Pure and Node-free; `electron/launch/stop-child.ts` runs the commands.
 */

/**
 * How long a game gets to close itself after being asked, before it is ended.
 * Eight seconds: RetroArch writes SRAM and its config on the way out, which on a
 * slow card or a network library is not instant — but a Stop that sits for half
 * a minute reads as broken. Long enough to flush, short enough to still feel
 * like the button worked.
 */
export const GRACEFUL_STOP_TIMEOUT_MS = 8_000;

/** After a forced end, how long to wait for the exit to actually be reported. */
export const FORCE_STOP_WAIT_MS = 3_000;

/** How long the close request itself (`taskkill`) may take to answer. */
export const CLOSE_REQUEST_TIMEOUT_MS = 5_000;

/** A command that asks a process to close. */
export interface CloseRequest {
  readonly file: string;
  readonly args: readonly string[];
}

/**
 * The polite request for this platform: `taskkill /PID <pid>` on Windows — no
 * `/F`, which is the whole point, and no `/T`, so only the emulator is asked —
 * or `SIGTERM` elsewhere, where a signal already is the polite form.
 */
export function gracefulCloseRequest(pid: number, platform: string): CloseRequest | 'sigterm' {
  if (platform === 'win32') {
    return { file: 'taskkill', args: ['/PID', String(pid)] };
  }
  return 'sigterm';
}

/**
 * What to do once the close request has run. `taskkill` without `/F` fails at
 * once for a process with no window to close ("can only be terminated
 * forcefully") — waiting out the timeout then would only delay the inevitable,
 * so a refused request goes straight to force.
 */
export function afterCloseRequest(accepted: boolean): 'wait' | 'force' {
  return accepted ? 'wait' : 'force';
}

/**
 * Whether a finished session counts as played (§11.6, §22.8). A clean exit
 * always has; so has one the user asked for — Stop, or quitting the app —
 * whatever exit code it ended with, since the game was being played until the
 * moment they chose to stop it. A crash nobody asked for still does not count.
 */
export function countsAsPlayed(exit: {
  readonly code: number | null;
  readonly stopRequested: boolean;
}): boolean {
  return exit.code === 0 || exit.stopRequested;
}
