/**
 * What to do when the renderer process dies (review 2026-12).
 *
 * It used to be logged and nothing else, which left the user a blank window
 * whose only remedy was to quit and relaunch — with tasks and emulators still
 * running behind it in the main process, none of them visible. A reload brings
 * the app back over the same main process, and the renderer re-reads what is
 * running on start.
 *
 * Two limits:
 * - **A clean exit is not a crash.** `clean-exit` is the renderer going away on
 *   purpose (a window closing); reloading it would fight the close.
 * - **A crash loop is not reloaded forever.** A renderer that dies on start
 *   would otherwise reload in a tight loop, burning CPU and filling the log; past
 *   {@link MAX_RENDERER_RELOADS} in {@link RENDERER_RELOAD_WINDOW_MS} the main
 *   process stops and says so instead.
 */

/** Electron's `RenderProcessGoneDetails['reason']`, as a plain string here. */
export type RendererGoneReason = string;

export const MAX_RENDERER_RELOADS = 3;
export const RENDERER_RELOAD_WINDOW_MS = 60_000;

export type RendererGoneAction = 'reload' | 'ignore' | 'give-up';

export class RendererRecovery {
  readonly #max: number;
  readonly #windowMs: number;
  /** When each recent reload happened, oldest first. */
  #reloads: number[] = [];
  /** Set by the first `give-up`: the page that says so is a renderer too. */
  #gaveUp = false;

  constructor(max = MAX_RENDERER_RELOADS, windowMs = RENDERER_RELOAD_WINDOW_MS) {
    this.#max = max;
    this.#windowMs = windowMs;
  }

  /** Decides, and counts the reload when it says `reload`. */
  onGone(reason: RendererGoneReason, now: number): RendererGoneAction {
    if (reason === 'clean-exit' || this.#gaveUp) {
      return 'ignore';
    }
    this.#reloads = this.#reloads.filter((at) => now - at < this.#windowMs);
    if (this.#reloads.length >= this.#max) {
      this.#gaveUp = true;
      return 'give-up';
    }
    this.#reloads.push(now);
    return 'reload';
  }
}
