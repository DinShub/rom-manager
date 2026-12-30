import { KeyedLock } from './keyed-lock';

/** A promise the test resolves by hand, to hold work open at a chosen point. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

describe('KeyedLock (review H2)', () => {
  it('runs read-modify-writes on one key one at a time, so neither loses the other', async () => {
    const lock = new KeyedLock();
    let file = 'original';
    const held = gate();

    // Two stores editing the same gamelist: each reads, waits, then writes back.
    const first = lock.run('D:\\Library', async () => {
      const read = file;
      await held.promise;
      file = `${read}+rename`;
    });
    const second = lock.run('d:/library/', async () => {
      const read = file;
      file = `${read}+scrape`;
    });
    held.open();
    await Promise.all([first, second]);

    // Interleaved, the scrape would have read `original` and one change would be gone.
    expect(file).toBe('original+rename+scrape');
  });

  it('lets different keys run side by side', async () => {
    const lock = new KeyedLock();
    const held = gate();
    const order: string[] = [];

    const blocked = lock.run('D:/a', async () => {
      await held.promise;
      order.push('a');
    });
    await lock.run('D:/b', async () => {
      order.push('b');
    });
    held.open();
    await blocked;

    expect(order).toEqual(['b', 'a']);
  });

  it('keeps going after a failure, and hands the failure to its own caller only', async () => {
    const lock = new KeyedLock();

    const failed = lock.run('k', () => Promise.reject(new Error('disk full')));
    const next = lock.run('k', async () => 'ran');

    await expect(failed).rejects.toThrow('disk full');
    await expect(next).resolves.toBe('ran');
  });

  it('forgets a key once its queue drains', async () => {
    const lock = new KeyedLock();

    await lock.run('k', async () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(lock.activeKeys).toBe(0);
  });
});
