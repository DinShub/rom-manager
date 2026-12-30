import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { diffIndexes } from '../../src/shared/library/diff';
import type { LibraryDiff } from '../../src/shared/library/diff';
import {
  INDEX_DIRECTORY_NAME,
  indexKeyForRoot,
  indexMeta,
  parseLibraryIndex,
  patchIndex,
  patchedGameKeys,
} from '../../src/shared/library/library-index';
import type { IndexPatch, LibraryIndex } from '../../src/shared/library/library-index';
import { samePath } from '../../src/shared/library/paths';
import { writeJsonAtomic } from '../fs-atomic';
import type { Logger } from '../logger';

/**
 * Owns `userData/indexes/` (tasks 3.2, 3.3).
 *
 * One `<hash-of-root>.json` per library root, plus a `.meta.json` sidecar that
 * says what the big file next to it is (§5.1). Writes go through the same
 * temp-file-and-rename dance as the settings file, because a half-written index
 * that still parses is the one failure this whole phase exists to avoid.
 *
 * Loads never throw. Missing, truncated, hand-edited, or written by an older
 * schema all mean the same thing to the caller — there is no index, scan (3.3).
 */
/**
 * How long a patched index may live only in memory.
 *
 * Long enough that a batch scrape's stream of per-game patches collapses into
 * one write; short enough that an idle app is never more than this behind. The
 * cost of the window is bounded and small: the *files* a patch describes —
 * gamelist, artwork, the ROM itself — are already on disk when the patch is
 * made, so an index that misses them is stale, not wrong, and a scan finds them
 * again. That is the whole reason the index is allowed to be lossy and settings
 * are not.
 */
const FLUSH_DEBOUNCE_MS = 2_000;

/** A scan in flight, and the game keys patched since it began (M4). */
export interface ScanWindow {
  readonly rootPath: string;
  readonly keys: Set<string>;
}

export class IndexStore {
  readonly directory: string;
  readonly #logger: Logger;
  /** The index for the open root, so a rescan never re-parses megabytes. */
  #cached: LibraryIndex | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #revisions = 0;
  /** Set when `#cached` holds changes the file does not, with the meta to write. */
  #unwritten: { durationMs: number; appVersion?: string } | undefined;
  #flushTimer: NodeJS.Timeout | undefined;
  /** Scans in flight, each collecting the games patched since it began (M4). */
  readonly #scans = new Set<ScanWindow>();

  constructor(userDataPath: string, logger: Logger) {
    this.directory = path.join(userDataPath, INDEX_DIRECTORY_NAME);
    this.#logger = logger.child('index');
  }

  indexPath(rootPath: string): string {
    return path.join(this.directory, `${indexKeyForRoot(rootPath)}.json`);
  }

  metaPath(rootPath: string): string {
    return path.join(this.directory, `${indexKeyForRoot(rootPath)}.meta.json`);
  }

  /** A revision no other write in this session can collide with. */
  nextRevision(scannedAt: string): string {
    return `${scannedAt}#${++this.#revisions}`;
  }

  /** The cached index for `rootPath`, without touching the disk. */
  current(rootPath: string): LibraryIndex | undefined {
    return this.#cached !== undefined && samePath(this.#cached.rootPath, rootPath)
      ? this.#cached
      : undefined;
  }

  async load(rootPath: string): Promise<LibraryIndex | undefined> {
    // Reading adopts what it read, so it takes its turn like every other change
    // to `#cached`; an index already in memory needs neither.
    return this.current(rootPath) ?? this.#run(() => this.#load(rootPath));
  }

  /** {@link load}, for callers already inside {@link #run}. */
  async #load(rootPath: string): Promise<LibraryIndex | undefined> {
    const cached = this.current(rootPath);
    if (cached !== undefined) {
      return cached;
    }

    const filePath = this.indexPath(rootPath);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'ENOENT') {
        this.#logger.warn('Could not read the library index; a scan will rebuild it', {
          filePath,
          cause: describe(cause),
        });
      }
      return undefined;
    }

    const index = parse(raw, rootPath);
    if (index === undefined) {
      this.#logger.warn('Ignoring an unusable library index; a scan will rebuild it', {
        filePath,
        bytes: raw.length,
      });
      return undefined;
    }

    this.#logger.info('Loaded library index', {
      rootPath,
      revision: index.revision,
      systems: index.systems.length,
      games: index.gameCount,
      scannedAt: index.scannedAt,
    });
    await this.#adopt(index);
    return index;
  }

  /**
   * Opened by a scan before it reads the disk. Every patch to the same root
   * from then until {@link endScan} records the games it touched, and the
   * scan's commit lets those win over what it read (M4): its view of a game
   * patched mid-walk may predate the write.
   */
  beginScan(rootPath: string): ScanWindow {
    const window: ScanWindow = { rootPath, keys: new Set<string>() };
    this.#scans.add(window);
    return window;
  }

  endScan(window: ScanWindow): void {
    this.#scans.delete(window);
  }

  /**
   * Makes `index` the cached one. Only one root is cached at a time, so if the
   * one being replaced still has patches the file has not seen, they are
   * written first — switching libraries used to drop them, and the next start
   * then loaded the older file.
   */
  async #adopt(index: LibraryIndex): Promise<void> {
    const previous = this.#cached;
    const pending = this.#unwritten;
    this.#cached = index;
    if (
      previous !== undefined &&
      pending !== undefined &&
      !samePath(previous.rootPath, index.rootPath)
    ) {
      this.#unwritten = undefined;
      this.#cancelFlush();
      await this.#writeToDisk(previous, pending);
    }
  }

  /**
   * Persists an index and adopts it as current.
   *
   * The in-memory copy is updated even if the write fails: the session should
   * still show what it just scanned rather than pretending the scan never
   * happened. The next start simply pays for a full scan again.
   *
   * Adopting it happens **inside** the queue, with the write. It used to happen
   * on the way in, ahead of everything already queued, which let a scan and a
   * patch disagree about what the index was: the patch read the scan's index as
   * its base, wrote its result, and then the scan's own write — still waiting
   * its turn behind it — landed on top and erased the patch from disk while
   * `#cached` went on holding it. Memory and disk then differed until the next
   * start, which is the point at which the patch was silently gone.
   */
  async save(
    index: LibraryIndex,
    extra: { durationMs: number; appVersion?: string },
  ): Promise<void> {
    await this.#run(async () => {
      await this.#adopt(index);
      // A scan is a milestone and happens once, so it writes through rather
      // than joining the debounce below. Anything still unwritten for this
      // same root is dropped rather than flushed first: this index replaces
      // `#cached` wholesale, so flushing the old one would only write bytes
      // that are about to be overwritten. A full scan superseding a patch is
      // the existing contract. (Another root's pending patches were written by
      // `#adopt` — those bytes go to a different file.)
      this.#unwritten = undefined;
      this.#cancelFlush();
      await this.#writeToDisk(index, extra);
    });
  }

  /**
   * Folds a finished scan into the index **as it stands now**, and persists it.
   *
   * A scan takes time, and the app patches its own index while one is running —
   * at startup a BIOS scan runs alongside the first incremental scan and does
   * exactly that. Merging the scan onto the snapshot it *started* from therefore
   * had two consequences, and the second is the expensive one:
   *
   * - the patches made in between were dropped, because `next` was built from a
   *   base that predates them and then replaced the cache wholesale; and
   * - the diff's base was a revision that no longer existed anywhere, so the
   *   renderer — which had been following those same patches over
   *   `library:patched` and was correctly *ahead* — could not apply it and
   *   reloaded the whole index instead. The app's own log recorded that on every
   *   launch, 27 times across three weeks: the diff mechanism the architecture
   *   is built around, never once taking effect.
   *
   * Running the merge inside the queue is what makes "as it stands now" true:
   * nothing can patch between reading the base and writing the result.
   */
  async commitScan(
    rootPath: string,
    merge: (base: LibraryIndex | undefined) => LibraryIndex,
    extra: { durationMs: number; appVersion?: string },
  ): Promise<{ index: LibraryIndex; diff: LibraryDiff | undefined }> {
    return this.#run(async () => {
      const base = await this.#load(rootPath);
      const next = merge(base);
      await this.#adopt(next);
      // Written through, like `save` — a scan is a milestone, and the debounce
      // exists for streams of small patches, not for this.
      this.#unwritten = undefined;
      this.#cancelFlush();
      await this.#writeToDisk(next, extra);
      return { index: next, diff: base === undefined ? undefined : diffIndexes(base, next) };
    });
  }

  /**
   * Applies a change the app itself made, with no rescan (§5.5, task 3.10).
   *
   * Every write ROM Manager performs — a scrape, a metadata edit, a rename —
   * already knows exactly which entries it touched, so rediscovering them by
   * re-walking the filesystem would be pure waste. Returns the diff to push to
   * the renderer, or `undefined` when there is no index for that root to patch.
   *
   * The whole read-modify-write runs inside the same queue as `save`, so two
   * patches that land together — a batch scrape's parallel games writing
   * metadata and media at once (§7.6) — cannot both read the same base and have
   * the second silently drop the first's entry. This is the concurrent-writer
   * seam Phases 4 and 6 deferred `IndexStore.patch`'s serialisation to.
   *
   * **The disk write is debounced; the in-memory index is not.** Each patch used
   * to rewrite the whole index file, pretty-printed, with no coalescing — and a
   * batch scrape issues at least two patches per game. At a measured 3 118 bytes
   * per fully-scraped game that is ~15 MB re-serialised and re-written per patch
   * at 5 000 games, twice per game: on the order of an hour of blocked main
   * thread and a terabyte written, for a file whose final state is the only one
   * anybody wanted. The queue's serialisation also meant the scraper's
   * concurrency of 4 bought nothing, because every worker ended up waiting on
   * the same rewrite.
   *
   * A patch that depends on what the index says now is passed as a function, so
   * nothing can change the index between reading it and applying the patch.
   *
   * The returned diff is unaffected — the renderer still sees each change the
   * moment it happens. Only the file lags, by at most {@link FLUSH_DEBOUNCE_MS},
   * and {@link flush} closes that at the end of a task and on quit.
   */
  async patch(
    rootPath: string,
    change: IndexPatch | ((current: LibraryIndex) => IndexPatch | undefined),
    extra: { durationMs?: number; appVersion?: string } = {},
  ): Promise<LibraryDiff | undefined> {
    return this.#run(async () => {
      // The current in-memory index reflects every patch already applied ahead
      // of this one in the queue; only fall back to disk when nothing is cached.
      const previous = await this.#load(rootPath);
      if (previous === undefined) {
        return undefined;
      }
      const patch = typeof change === 'function' ? change(previous) : change;
      if (patch === undefined) {
        return undefined;
      }
      const next = patchIndex(previous, patch, this.nextRevision(previous.scannedAt));
      this.#cached = next;
      this.#markUnwritten({ durationMs: extra.durationMs ?? 0, ...extra });
      for (const scan of this.#scans) {
        if (samePath(scan.rootPath, rootPath)) {
          for (const key of patchedGameKeys(patch)) {
            scan.keys.add(key);
          }
        }
      }
      return diffIndexes(previous, next);
    });
  }

  /**
   * Writes the in-memory index out now, if it is ahead of the file.
   *
   * Called at the end of every task and on `before-quit`, which is what keeps
   * the debounce above a latency optimisation rather than a durability change:
   * by the time anything reports itself finished, the file matches.
   */
  async flush(): Promise<void> {
    await this.#run(async () => {
      const extra = this.#unwritten;
      const index = this.#cached;
      if (extra === undefined || index === undefined) {
        return;
      }
      this.#unwritten = undefined;
      this.#cancelFlush();
      await this.#writeToDisk(index, extra);
    });
  }

  /** Marks the cache ahead of the file and (re)arms the trailing flush. */
  #markUnwritten(extra: { durationMs: number; appVersion?: string }): void {
    this.#unwritten = extra;
    this.#cancelFlush();
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      void this.flush();
    }, FLUSH_DEBOUNCE_MS);
    // Never a reason to hold the process open for it; quit flushes explicitly.
    this.#flushTimer.unref?.();
  }

  #cancelFlush(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
  }

  /**
   * Serialises every disk write **and every mutation of `#cached`** — a save, a
   * patch's read-modify-write, a discard. One ordered path in, so what is in
   * memory and what is on disk can never be the results of two different
   * orderings of the same operations.
   */
  #run<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #writeToDisk(
    index: LibraryIndex,
    extra: { durationMs: number; appVersion?: string },
  ): Promise<void> {
    try {
      await writeJsonAtomic(this.indexPath(index.rootPath), index);
      await writeJsonAtomic(this.metaPath(index.rootPath), indexMeta(index, extra));
    } catch (cause) {
      this.#logger.error('Could not write the library index', cause);
    }
  }

  /**
   * Forgets a library entirely — the index for a root the user removed.
   *
   * Queued like the rest: a patch still waiting would otherwise re-cache the
   * root just after it was dropped, and write its file back out behind the
   * delete.
   */
  async discard(rootPath: string): Promise<void> {
    await this.#run(async () => {
      if (this.current(rootPath) !== undefined) {
        this.#cached = undefined;
        // Whatever was pending belonged to the index just dropped; flushing it
        // would write the file back out behind the delete.
        this.#unwritten = undefined;
        this.#cancelFlush();
      }
      await Promise.all(
        [this.indexPath(rootPath), this.metaPath(rootPath)].map((filePath) =>
          rm(filePath, { force: true }).catch((cause: unknown) => {
            this.#logger.warn('Could not delete a library index', {
              filePath,
              cause: describe(cause),
            });
          }),
        ),
      );
    });
  }
}

/** Parsing megabytes of JSON is the one step here that can throw on garbage. */
function parse(raw: string, rootPath: string): LibraryIndex | undefined {
  try {
    return parseLibraryIndex(JSON.parse(raw), rootPath);
  } catch {
    return undefined;
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
