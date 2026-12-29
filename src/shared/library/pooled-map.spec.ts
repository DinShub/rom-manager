import { pooledMap } from './fs';

/**
 * `pooledMap` is the concurrency primitive under the scanner, the media
 * resolver, hashing and the batch scrape. The batch scrape is where its failure
 * semantics stopped being academic: one game that threw rejected the whole map
 * while the sibling workers carried on scraping — and writing — the rest of the
 * library behind a task that had already been reported failed (review H3).
 */

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('pooledMap', () => {
  it('preserves order and never runs more than the limit at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const result = await pooledMap([5, 1, 4, 2, 3], 2, async (value) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, value));
      inFlight--;
      return value * 10;
    });
    expect(result).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });

  it('hands out no new item once a worker has failed', async () => {
    const started: number[] = [];
    const items = Array.from({ length: 10 }, (_, index) => index);
    const run = pooledMap(items, 2, async (item) => {
      started.push(item);
      await tick();
      if (item === 1) {
        throw new Error('EPERM on item 1');
      }
      await tick();
      return item;
    });

    await expect(run).rejects.toThrow('EPERM on item 1');
    // Give a runaway sibling every chance to show itself.
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Items 0 and 1 started together. Item 0's worker may take item 2 before
    // item 1 fails, but nothing after the failure is ever started — the old
    // `Promise.all` let the sibling run through every remaining item.
    expect(started.length).toBeLessThanOrEqual(3);
    expect(started).not.toContain(9);
  });

  it('rejects only after the workers already busy have finished their item', async () => {
    const finished: number[] = [];
    const run = pooledMap([0, 1], 2, async (item) => {
      if (item === 0) {
        throw new Error('first fails at once');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      finished.push(item);
      return item;
    });

    await expect(run).rejects.toThrow('first fails at once');
    // The caller is told only once nothing is still writing behind its back.
    expect(finished).toEqual([1]);
  });

  it('stops taking items once the signal aborts', async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const run = pooledMap(
      [0, 1, 2, 3, 4],
      1,
      async (item) => {
        started.push(item);
        if (item === 1) {
          controller.abort();
        }
        await tick();
        return item;
      },
      controller.signal,
    );

    await expect(run).rejects.toThrow();
    expect(started).toEqual([0, 1]);
  });
});
