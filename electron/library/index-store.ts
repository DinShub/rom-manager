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
export class IndexStore {
  readonly directory: string;
  readonly #logger: Logger;
  /** The index for the open root, so a rescan never re-parses megabytes. */
  #cached: LibraryIndex | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #revisions = 0;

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
    // Reading megabytes of JSON is not instant, and a save or patch can land in
    // the meantime. What came off the disk is by definition older than that, so
    // it is adopted only if nothing arrived while this was in flight.
    const fresher = this.current(rootPath);
    if (fresher !== undefined) {
      return fresher;
    }
    this.#cached = index;
    return index;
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
      this.#cached = index;
      await this.#writeToDisk(index, extra);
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
   */
  async patch(
    rootPath: string,
    patch: IndexPatch,
    extra: { durationMs?: number; appVersion?: string } = {},
  ): Promise<LibraryDiff | undefined> {
    return this.#run(async () => {
      // The current in-memory index reflects every patch already applied ahead
      // of this one in the queue; only fall back to disk when nothing is cached.
      const previous = this.current(rootPath) ?? (await this.load(rootPath));
      if (previous === undefined) {
        return undefined;
      }
      const next = patchIndex(previous, patch, this.nextRevision(previous.scannedAt));
      this.#cached = next;
      await this.#writeToDisk(next, { durationMs: extra.durationMs ?? 0, ...extra });
      return diffIndexes(previous, next);
    });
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
