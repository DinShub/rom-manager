/**
 * Retrying a file operation that failed only because something else had the
 * file open for a moment (review 2026-12).
 *
 * On Windows that is ordinary: a virus scanner, the search indexer or a sync
 * client opens a file the instant it changes, and for that instant a read or a
 * rename fails with `EBUSY`, `EPERM` or `EACCES`. Treated as final, one such
 * blip on `settings.json` at startup fell back to the backup — or to defaults —
 * and the first save made the fallback permanent. A few short retries cost well
 * under a second when the error is real, and turn the blip into nothing.
 *
 * Pure and Node-free: the operation and the sleep are handed in.
 */

/** The codes a held-open file produces on Windows (and `EAGAIN` elsewhere). */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);

/** Four attempts in all: 0, 50, 100, 200 ms apart — about a third of a second. */
export const DEFAULT_RETRY_ATTEMPTS = 4;
export const DEFAULT_RETRY_DELAY_MS = 50;

export function isTransientFsError(cause: unknown): boolean {
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_CODES.has(code);
}

export interface RetryOptions {
  /** Total tries, the first included. */
  readonly attempts?: number;
  /** The first wait; each one after doubles. */
  readonly delayMs?: number;
  /** Injected so a test does not wait in real time. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs `operation`, retrying it while it fails with a transient code. Any other
 * failure — `ENOENT` above all — is thrown at once, and the last transient one
 * is thrown when the attempts run out, so a caller sees exactly the error it
 * would have seen without the retries, only later.
 */
export async function retryTransient<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_RETRY_ATTEMPTS);
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let delay = Math.max(0, options.delayMs ?? DEFAULT_RETRY_DELAY_MS);
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (cause) {
      if (attempt >= attempts || !isTransientFsError(cause)) {
        throw cause;
      }
      await sleep(delay);
      delay *= 2;
    }
  }
}
