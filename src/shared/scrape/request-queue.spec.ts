import { OUTAGE_HALT_AFTER, ScrapeQueue } from './request-queue';
import type { ScraperCallResult } from './request-queue';
import type { ScraperError } from './screenscraper';

const RETRYABLE: ScraperError = { kind: 'server', message: '5xx', retryable: true };
const NOT_FOUND: ScraperError = { kind: 'not-found', message: 'miss', retryable: false };
const QUOTA: ScraperError = { kind: 'quota', message: 'spent', retryable: false };

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('ScrapeQueue concurrency (task 7.5)', () => {
  it('never runs more calls at once than the reported allowance', async () => {
    let inFlight = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const call = (): Promise<ScraperCallResult<number>> =>
      new Promise((resolve) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        gates.push(() => {
          inFlight--;
          resolve({ value: 1 });
        });
      });

    const queue = new ScrapeQueue({ concurrency: 2, sleep: async () => {} });
    const runs = Array.from({ length: 6 }, () => queue.run(call));

    await tick();
    expect(gates.length).toBe(2); // only two started, four are waiting on a permit

    while (gates.length > 0) {
      gates.shift()!();
      await tick();
    }
    await Promise.all(runs);
    expect(peak).toBe(2);
  });
});

describe('ScrapeQueue backoff and retry (task 7.6)', () => {
  it('backs off exponentially and then succeeds', async () => {
    const delays: number[] = [];
    let calls = 0;
    const queue = new ScrapeQueue({
      concurrency: 1,
      baseDelayMs: 1000,
      jitter: () => 1, // pin the half-jitter to its ceiling for a fixed schedule
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await queue.run(async () => {
      calls++;
      return calls <= 2 ? { error: RETRYABLE } : { value: 'ok' };
    });

    expect(result).toEqual({ value: 'ok' });
    expect(calls).toBe(3);
    expect(delays).toEqual([1000, 2000]); // 1000·2⁰, 1000·2¹
  });

  it('gives up after the retry budget and surfaces the error', async () => {
    const delays: number[] = [];
    let calls = 0;
    const queue = new ScrapeQueue({
      concurrency: 1,
      maxRetries: 2,
      baseDelayMs: 500,
      jitter: () => 1,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await queue.run(async () => {
      calls++;
      return { error: RETRYABLE };
    });

    expect(result.error).toEqual(RETRYABLE);
    expect(calls).toBe(3); // attempts 0, 1, 2
    expect(delays).toEqual([500, 1000]); // waits before retries 1 and 2 only
  });

  it('does not retry a non-retryable miss', async () => {
    const delays: number[] = [];
    const queue = new ScrapeQueue({ concurrency: 1, sleep: async (ms) => void delays.push(ms) });
    const result = await queue.run(async () => ({ error: NOT_FOUND }));
    expect(result.error).toEqual(NOT_FOUND);
    expect(delays).toEqual([]);
  });
});

describe('ScrapeQueue hard stop (task 7.6)', () => {
  it('halts the whole queue once the quota is spent', async () => {
    const queue = new ScrapeQueue({ concurrency: 2, sleep: async () => {} });

    const first = await queue.run(async () => ({ error: QUOTA }));
    expect(first.error).toEqual(QUOTA);
    expect(queue.stopped).toBe(true);
    expect(queue.stopError).toEqual(QUOTA);

    let laterCalled = false;
    const later = await queue.run(async () => {
      laterCalled = true;
      return { value: 1 };
    });
    expect(later.error).toEqual(QUOTA); // fails fast with the same message
    expect(laterCalled).toBe(false); // and never runs
  });
});

describe('ScrapeQueue outage halt', () => {
  const NETWORK: ScraperError = {
    kind: 'network',
    message: 'Could not reach ScreenScraper.',
    retryable: true,
  };

  it(`halts after ${OUTAGE_HALT_AFTER} calls in a row exhaust their retries on an outage`, async () => {
    // Nothing used to stop a batch during a lasting outage: every game spent
    // its whole retry budget, one after another, for the rest of the library.
    const queue = new ScrapeQueue({ concurrency: 1, maxRetries: 1, sleep: async () => {} });
    for (let call = 0; call < OUTAGE_HALT_AFTER; call++) {
      expect(queue.stopped).toBe(false);
      const result = await queue.run(async () => ({ error: NETWORK }));
      expect(result.error).toEqual(NETWORK); // each exhausted call still reports its own error
    }
    expect(queue.stopped).toBe(true);
    expect(queue.stopError).toMatchObject({ kind: 'network', retryable: false });
    expect(queue.stopError?.message).toContain(`${OUTAGE_HALT_AFTER} requests in a row`);

    let laterCalled = false;
    const later = await queue.run(async () => {
      laterCalled = true;
      return { value: 1 };
    });
    expect(later.error).toBe(queue.stopError);
    expect(laterCalled).toBe(false);
  });

  it('starts counting again after any answer from the server', async () => {
    const queue = new ScrapeQueue({ concurrency: 1, maxRetries: 0, sleep: async () => {} });
    const fail = (): Promise<ScraperCallResult<number>> => Promise.resolve({ error: RETRYABLE });
    for (let round = 0; round < 3; round++) {
      for (let call = 0; call < OUTAGE_HALT_AFTER - 1; call++) {
        await queue.run(fail);
      }
      // A miss is an answer: the server is there, whatever it said.
      await queue.run(async () => (round % 2 === 0 ? { error: NOT_FOUND } : { value: 1 }));
    }
    expect(queue.stopped).toBe(false);
  });
});
