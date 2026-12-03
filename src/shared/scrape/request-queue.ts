import type { ScraperError } from './screenscraper';

/**
 * The request queue (§7.6, tasks 7.5/7.6).
 *
 * ScreenScraper reports how many simultaneous requests an account may run, and
 * that number is a hard limit — exceed it and the account is throttled or
 * blocked. So every call goes through this queue, which:
 *
 * - runs at most `concurrency` calls at once (7.5, the reported thread allowance);
 * - backs off exponentially on a throttle or a transient server error and retries
 *   (7.6), because a 429 answered by hammering harder only digs in deeper;
 * - **stops the whole run** the instant the daily quota or the credentials fail
 *   (7.6) — once the quota is spent, a thousand more calls would only confirm it,
 *   so every queued and future call fails fast with the same clear message;
 * - **and stops it too during a lasting outage**: {@link OUTAGE_HALT_AFTER} calls
 *   in a row that each spent their whole retry budget on the network, a closed
 *   API or a failing server.
 *
 * Time is injected (`sleep`, `jitter`), so the backoff schedule and the
 * concurrency limit are unit-tested deterministically, with no real waiting.
 */

/** A call's result: a value, or the typed error the queue reasons about. */
export interface ScraperCallResult<T> {
  readonly value?: T;
  readonly error?: ScraperError;
}

/** Performs one attempt of a call. `attempt` is 0 on the first try. */
export type ScraperCall<T> = (attempt: number) => Promise<ScraperCallResult<T>>;

/**
 * How many calls in a row may exhaust their retries on an outage before the
 * whole run stops.
 *
 * Nothing used to stop a batch while ScreenScraper was down: every game backed
 * off through its full budget — about four minutes each, counting the request
 * timeouts — and a thousand-game run sat "running" for days while nothing could
 * succeed. Three, because one exhausted call is a bad moment and two can be a
 * coincidence, but three in a row with no answer of any kind between them is an
 * outage. Any answer from the server resets the count.
 */
export const OUTAGE_HALT_AFTER = 3;

/** The failures that mean "the service is not there", as opposed to "no". */
const OUTAGE_KINDS: ReadonlySet<ScraperError['kind']> = new Set([
  'network',
  'maintenance',
  'server',
]);

export interface ScrapeQueueOptions {
  /** Simultaneous calls allowed — the account's reported `maxthreads` (7.5). */
  readonly concurrency: number;
  /** Retries per call before its retryable error is surfaced. Default 4. */
  readonly maxRetries?: number;
  /** Backoff base in ms; the nth retry waits ~base·2ⁿ. Default 1000. */
  readonly baseDelayMs?: number;
  /** Upper bound on a single backoff wait. Default 30000. */
  readonly maxDelayMs?: number;
  /** Injected for tests; defaults to a real, abortable timer. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injected for tests; 0..1, defaults to `Math.random`. */
  readonly jitter?: () => number;
  /** Cancels the whole queue — a cancelled batch scrape (7.17). */
  readonly signal?: AbortSignal;
  /** Exhausted outage calls in a row that halt the queue. Default {@link OUTAGE_HALT_AFTER}. */
  readonly outageHaltAfter?: number;
}

export class ScrapeQueue {
  readonly #concurrency: number;
  readonly #maxRetries: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #jitter: () => number;
  readonly #signal?: AbortSignal;
  readonly #outageHaltAfter: number;

  #permits: number;
  #waiters: Array<() => void> = [];
  /** Set once a quota/auth failure or an outage is seen; every later call fails with it. */
  #stopError: ScraperError | undefined;
  /** Calls in a row that ran out of retries on an outage, with no answer between. */
  #outageStreak = 0;

  constructor(options: ScrapeQueueOptions) {
    this.#concurrency = Math.max(1, Math.floor(options.concurrency));
    this.#maxRetries = options.maxRetries ?? 4;
    this.#baseDelayMs = options.baseDelayMs ?? 1000;
    this.#maxDelayMs = options.maxDelayMs ?? 30000;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#jitter = options.jitter ?? Math.random;
    this.#signal = options.signal;
    this.#outageHaltAfter = Math.max(1, options.outageHaltAfter ?? OUTAGE_HALT_AFTER);
    this.#permits = this.#concurrency;
  }

  /** The failure that stopped the queue, if any — the batch's end reason (7.6). */
  get stopError(): ScraperError | undefined {
    return this.#stopError;
  }

  /** True once a quota or auth failure, or a lasting outage, has halted the queue. */
  get stopped(): boolean {
    return this.#stopError !== undefined;
  }

  /**
   * Runs one call under the concurrency limit and retry policy. Resolves with
   * the call's result (a value, or a non-retryable/exhausted error); rejects
   * only if the queue's signal aborts while waiting.
   */
  async run<T>(call: ScraperCall<T>): Promise<ScraperCallResult<T>> {
    if (this.#stopError !== undefined) {
      return { error: this.#stopError };
    }
    await this.#acquire();
    try {
      return await this.#withRetry(call);
    } finally {
      this.#release();
    }
  }

  async #withRetry<T>(call: ScraperCall<T>): Promise<ScraperCallResult<T>> {
    for (let attempt = 0; ; attempt++) {
      if (this.#stopError !== undefined) {
        return { error: this.#stopError };
      }
      const result = await call(attempt);
      const error = result.error;
      if (error === undefined) {
        this.#outageStreak = 0;
        return result;
      }
      // Quota or credential failure is terminal for the entire run (7.6).
      if (error.kind === 'quota' || error.kind === 'auth') {
        this.#stopError = error;
        return result;
      }
      // A miss, a bad request, or an exhausted retry budget: surface as-is.
      if (!error.retryable || attempt >= this.#maxRetries) {
        this.#noteSettled(error, attempt >= this.#maxRetries);
        return result;
      }
      await this.#sleep(this.#backoffMs(attempt), this.#signal);
    }
  }

  /**
   * Counts a call that ended in an error toward the outage halt. Only a retry
   * budget spent on an outage kind counts; any other answer — a miss, a refusal —
   * proves the server is there, and starts the count again.
   */
  #noteSettled(error: ScraperError, exhausted: boolean): void {
    if (!exhausted || !error.retryable || !OUTAGE_KINDS.has(error.kind)) {
      this.#outageStreak = 0;
      return;
    }
    this.#outageStreak += 1;
    if (this.#outageStreak >= this.#outageHaltAfter && this.#stopError === undefined) {
      this.#stopError = {
        kind: error.kind,
        ...(error.status === undefined ? {} : { status: error.status }),
        message:
          `${error.message} It failed the same way for ${this.#outageStreak} requests in a row, ` +
          'so the run stopped; try again later.',
        retryable: false,
      };
    }
  }

  /** Exponential backoff with half-jitter, capped — the nth retry's wait. */
  #backoffMs(attempt: number): number {
    const exponential = Math.min(this.#maxDelayMs, this.#baseDelayMs * 2 ** attempt);
    return Math.round(exponential * (0.5 + this.#jitter() * 0.5));
  }

  async #acquire(): Promise<void> {
    if (this.#permits > 0) {
      this.#permits--;
      return;
    }
    // The permit is handed to us directly by #release, so we do not decrement
    // again on wake — which is what keeps the in-flight count exactly at the cap.
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
  }

  #release(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) {
      next();
    } else {
      this.#permits++;
    }
  }
}

/**
 * A real timer that also settles (rejects) the moment `signal` aborts.
 *
 * The listener is removed on **every** path, not only when it fires. `{ once:
 * true }` cleans up an abort that happens; it does nothing for the ordinary
 * case where the timer wins, and a batch scrape backs off once per throttled
 * request against one long-lived task signal. Those accumulated for the life of
 * the run and eventually tripped Node's max-listeners warning — the warning
 * being the visible part of a leak that was real either way.
 */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
