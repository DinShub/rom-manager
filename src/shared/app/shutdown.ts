/**
 * Closing the app while something is still running (H9, review 2026-12).
 *
 * Closing the window used to kill every running emulator and cancel every task
 * with no question asked and no waiting: `child.kill()` on RetroArch is
 * `TerminateProcess`, so SRAM the core had not flushed was gone, and the tasks'
 * `FileTransaction` rollbacks and the debounced index write raced the process
 * going away. Two things change, and their decisions live here, where they can
 * be tested — `main.ts` only wires them to `close` and `before-quit`:
 *
 * 1. **Closing asks first** when a game or a task is running, and says which
 *    ({@link quitConfirmation}).
 * 2. **Quitting waits** — for cancelled tasks to actually stop, for emulators to
 *    close, and for the index to flush — each with a ceiling, so a stuck runner
 *    delays the exit rather than wedging it ({@link QuitGate},
 *    {@link waitUntil}, {@link settleWithin}).
 */

import {
  CLOSE_REQUEST_TIMEOUT_MS,
  FORCE_STOP_WAIT_MS,
  GRACEFUL_STOP_TIMEOUT_MS,
} from '../launch/game-stop';

/** How long quitting waits for cancelled tasks to stop (rollbacks included). */
export const TASK_DRAIN_TIMEOUT_MS = 10_000;

/**
 * How long quitting waits for running emulators to close. Longer than a whole
 * stop — sending the request, the polite wait and the forced one — plus writing
 * the session's play stats, because a ceiling
 * that lands first quits before the force, and leaves the emulator running.
 */
export const EMULATOR_CLOSE_TIMEOUT_MS =
  CLOSE_REQUEST_TIMEOUT_MS + GRACEFUL_STOP_TIMEOUT_MS + FORCE_STOP_WAIT_MS + 2_000;

/** How long quitting waits for the debounced index write to land. */
export const INDEX_FLUSH_TIMEOUT_MS = 5_000;

/** What is running when the user closes the window. */
export interface RunningWork {
  /** Labels of the running tasks — `taskKindLabel`, as the task list shows them. */
  readonly tasks: readonly string[];
  /** Names of games running in a spawned emulator — `LaunchStore.listRunning()`. */
  readonly games: readonly string[];
}

/** The native dialog's text and buttons; `main.ts` hands it to `showMessageBox`. */
export interface QuitConfirmation {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  /** `[Quit anyway, Cancel]` — index 0 quits. */
  readonly buttons: readonly [string, string];
  /** Enter and Esc both land on *Cancel*: closing by accident must cost nothing. */
  readonly defaultId: 1;
  readonly cancelId: 1;
}

/** How many names the detail lists before it says "and N more". */
const MAX_LISTED = 5;

/**
 * The question to ask before closing, or `undefined` when nothing is running
 * and the window should simply close.
 */
export function quitConfirmation(work: RunningWork): QuitConfirmation | undefined {
  const games = work.games.map((name) => name.trim()).filter((name) => name !== '');
  const tasks = work.tasks.map((label) => label.trim()).filter((label) => label !== '');
  if (games.length === 0 && tasks.length === 0) {
    return undefined;
  }

  const consequences: string[] = [];
  if (games.length > 0) {
    consequences.push(
      `Quitting closes ${games.length === 1 ? 'the emulator' : 'the emulators'}. ` +
        'Progress the game has not saved yet may be lost — save in-game first if you can.',
    );
  }
  if (tasks.length > 0) {
    consequences.push(
      `${tasks.length === 1 ? 'The task is' : 'The tasks are'} cancelled, and ROM Manager ` +
        'waits for each to stop cleanly before it closes.',
    );
  }

  return {
    title: 'Quit ROM Manager?',
    message: `${subjectOf(games, tasks)} — quit anyway?`,
    detail: [listOf([...games, ...tasks]), ...consequences].join('\n\n'),
    buttons: ['Quit anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
}

/** "Super Metroid is still running", "2 games and a task are still running". */
function subjectOf(games: readonly string[], tasks: readonly string[]): string {
  if (tasks.length === 0) {
    return games.length === 1
      ? `${games[0]} is still running`
      : `${games.length} games are still running`;
  }
  if (games.length === 0) {
    return tasks.length === 1
      ? `${tasks[0]} is still running`
      : `${tasks.length} tasks are still running`;
  }
  const gamePart = games.length === 1 ? 'A game' : `${games.length} games`;
  const taskPart = tasks.length === 1 ? 'a task' : `${tasks.length} tasks`;
  return `${gamePart} and ${taskPart} are still running`;
}

function listOf(names: readonly string[]): string {
  const shown = names.slice(0, MAX_LISTED).map((name) => `• ${name}`);
  if (names.length > MAX_LISTED) {
    shown.push(`• and ${names.length - MAX_LISTED} more`);
  }
  return shown.join('\n');
}

/** What `before-quit` should do this time it fires. */
export type BeforeQuitAction =
  /** First time: hold the quit and start the shutdown work. */
  | 'drain'
  /** The work is already running (a second `app.quit()`): keep holding. */
  | 'wait'
  /** The work is done: let this quit through. */
  | 'proceed';

/**
 * The re-entrancy guard around `before-quit`.
 *
 * `before-quit` cannot be awaited, so waiting means `preventDefault`, doing the
 * work, then calling `app.quit()` again — which fires `before-quit` again. That
 * second firing must go through, and any firing *while* the work runs must
 * neither start it twice nor let the app exit under it.
 */
export class QuitGate {
  #state: 'running' | 'draining' | 'drained' = 'running';

  beforeQuit(): BeforeQuitAction {
    switch (this.#state) {
      case 'running':
        this.#state = 'draining';
        return 'drain';
      case 'draining':
        return 'wait';
      case 'drained':
        return 'proceed';
    }
  }

  /** The shutdown work has finished (or given up); the next quit proceeds. */
  drained(): void {
    this.#state = 'drained';
  }

  /** True once a quit has begun — the window's close prompt stands down then. */
  get quitting(): boolean {
    return this.#state !== 'running';
  }
}

export interface WaitOptions {
  readonly timeoutMs: number;
  /** How often `done` is asked. */
  readonly intervalMs?: number;
}

/**
 * Polls `done` until it holds or the time is up. True when it held, false when
 * the ceiling was reached first — the caller carries on either way, because a
 * quit that never finishes is worse than one that stops waiting.
 */
export async function waitUntil(done: () => boolean, options: WaitOptions): Promise<boolean> {
  const interval = Math.max(1, options.intervalMs ?? 50);
  const deadline = Date.now() + Math.max(0, options.timeoutMs);
  while (!done()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return true;
}

export type SettleOutcome = 'settled' | 'failed' | 'timed-out';

/**
 * Runs `work` and waits for it — up to `timeoutMs`. Never throws: a synchronous
 * throw, a rejection and a timeout are all outcomes, because nothing in a
 * shutdown sequence may stop the steps after it.
 *
 * `work` may return a value or a promise, so a caller written against a
 * synchronous API keeps working when that API becomes asynchronous.
 */
export async function settleWithin(work: () => unknown, timeoutMs: number): Promise<SettleOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<SettleOutcome>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), Math.max(0, timeoutMs));
  });
  const settled = Promise.resolve()
    .then(work)
    .then(
      (): SettleOutcome => 'settled',
      (): SettleOutcome => 'failed',
    );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
