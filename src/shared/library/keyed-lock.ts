import { pathKey } from './paths';

/**
 * A queue per key: work under one key runs one at a time, in arrival order;
 * work under different keys runs freely (H2).
 *
 * Every read-modify-write of a library's `gamelist.xml` files in the main
 * process goes through one of these, keyed by the library root. Before it,
 * `GamelistStore` and `RomFileStore` each kept a queue of their own, so a
 * rename or orphan cleanup overlapping a scrape or a play-count write read the
 * same file as the other, and whichever wrote second erased the first's
 * change. Two private queues are two locks, which is to say none.
 *
 * Keys compare the way Windows paths do, so two spellings of one root are one
 * key. A key's entry is dropped once its queue drains, so the map only ever
 * holds roots with work in flight.
 */
export class KeyedLock {
  readonly #tails = new Map<string, Promise<unknown>>();

  /** Runs `work` once everything queued before it under `key` has settled. */
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const id = pathKey(key);
    const previous = this.#tails.get(id) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.catch(() => undefined);
    this.#tails.set(id, tail);
    void tail.then(() => {
      if (this.#tails.get(id) === tail) {
        this.#tails.delete(id);
      }
    });
    return result;
  }

  /** How many keys have work queued or running — for tests and diagnostics. */
  get activeKeys(): number {
    return this.#tails.size;
  }
}
