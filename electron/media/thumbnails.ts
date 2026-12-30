import { nativeImage } from 'electron';
import { readFile, readdir, rm, stat, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';

import type { IpcError } from '../../src/shared/ipc/errors';
import { pathKey } from '../../src/shared/library/paths';
import {
  THUMBNAIL_FOLDER_MARKER,
  THUMBNAIL_FOLDER_MARKER_TEXT,
  isThumbnailEntryName,
  thumbnailFolderOwnership,
} from '../../src/shared/media/thumbnail-folder';
import { writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';

/**
 * The on-disk thumbnail cache (task 5.6, open question Q3).
 *
 * **Q3 is resolved here: the cache lives in `userData`, not in the library.**
 * `Data/` is the user's own tree — it is what gets exported to a device and
 * what ES-DE reads — so writing derived files into it would put our cache into
 * their backups, their syncs, and their exports. `userData` is ours to fill and
 * safe to delete, which is exactly what a cache should be.
 *
 * A cover is a 600 px PNG that a 180 px tile does not need. Decoding a full
 * console's worth of them is what makes a grid stutter, so each one is resized
 * once and re-read from here after that. The key includes the source's size and
 * mtime, so replacing artwork invalidates its thumbnail without anything having
 * to remember to.
 */

export const THUMBNAIL_DIRECTORY_NAME = 'thumbnails';

/** What `nativeImage` can actually decode; anything else is served as-is. */
const RESIZABLE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.ico']);

/**
 * Formats worth keeping as PNG. A resized JPEG is a fraction of the bytes, but
 * marquees and 3dboxes are transparent PNGs, and flattening those onto black
 * shows up as a halo around every logo in the grid.
 */
const TRANSPARENT_EXTENSIONS = new Set(['.png', '.webp', '.ico']);

const JPEG_QUALITY = 82;

/**
 * How large the cache may get before entries start being dropped.
 *
 * There was no ceiling at all: `clear()` was the only removal path and its only
 * caller is the button in Settings, so the cache grew forever and kept every
 * thumbnail of every cover that had since been replaced. Measured on the
 * author's machine at 20 MB across 271 files for 68 games — about 75 KB a game,
 * which is roughly 1.5 GB at 20 000 and unbounded after that, since the cache
 * key includes the source's mtime and a re-scrape orphans the old entry rather
 * than replacing it.
 *
 * 2 GiB is deliberately generous for files this size: the cap exists to stop a
 * cache eating a disk, not to keep it small. Re-deriving an evicted tile costs
 * one decode.
 */
const DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * How far under the cap a sweep goes. Evicting exactly to the line would mean
 * another full sweep on the very next write; a fifth of the cache buys a long
 * quiet period for one pass.
 */
const EVICTION_TARGET_RATIO = 0.8;

/**
 * How many thumbnails may be generated at once.
 *
 * A **memory** bound, and stated as one because that is all the evidence
 * supports. Each in-flight generation holds a fully decoded bitmap — a
 * 2400×2400 source is 23 MB of RGBA — and a grid asks for a screenful at once,
 * so uncapped this is a transient of several hundred megabytes. Two at a time
 * bounds that at tens.
 *
 * It was *not* shown to reduce main-thread stalls: with the cap and without it,
 * eight concurrent generations measured within a few milliseconds of each other
 * (74 ms against 81 ms, either way round on repeat runs). The stall in that
 * measurement is dominated by collecting the bitmaps, not by holding them, and
 * the honest reading is that this bounds a spike rather than removing a pause.
 */
const MAX_CONCURRENT_ENCODES = 2;

export interface Thumbnail {
  readonly bytes: Buffer;
  readonly contentType: string;
}

export class ThumbnailCache {
  #directory: string;
  readonly #logger: Logger;
  readonly #maxBytes: number;
  /**
   * Requests in flight, keyed by cache file. A grid scrolled quickly asks for
   * the same tile several times before the first answer lands, and decoding a
   * 4 MB PNG four times over is the one thing this class exists to avoid.
   */
  readonly #inFlight = new Map<string, Promise<Thumbnail | undefined>>();
  /**
   * Bytes on disk, or `undefined` until something has counted them.
   *
   * Counting means stat-ing every file in the folder, which for a large library
   * is tens of thousands of them — far too much to do at startup for a number
   * that only matters once the cache is big. So it is measured lazily, on the
   * first write, and tracked from there.
   */
  #totalBytes: number | undefined;
  /** True while a sweep is running, so writes during it do not start another. */
  #sweeping = false;
  /** Generations running right now, and the calls waiting for a slot. */
  #encoding = 0;
  readonly #waiting: (() => void)[] = [];
  /**
   * Whether the current folder is the cache's own to write into — settled once
   * per folder, on the first write, by `#claim`. See `thumbnail-folder.ts`.
   */
  #owned: Promise<boolean> | undefined;

  constructor(baseDir: string, logger: Logger, maxBytes = DEFAULT_MAX_CACHE_BYTES) {
    this.#directory = path.join(baseDir, THUMBNAIL_DIRECTORY_NAME);
    this.#logger = logger.child('thumbnails');
    this.#maxBytes = maxBytes;
  }

  get directory(): string {
    return this.#directory;
  }

  /**
   * Points the cache at a different base folder (task 10.1). Always a
   * `thumbnails` subfolder of whatever is chosen, so {@link clear} never touches
   * a sibling the user also keeps there — and that subfolder is only cleared,
   * trimmed or written to when it is marked as the cache's own (see
   * `thumbnail-folder.ts`). In-flight work keyed to the old folder is dropped —
   * its answers would be written where nothing now reads them.
   */
  setBaseDir(baseDir: string): void {
    const next = path.join(baseDir, THUMBNAIL_DIRECTORY_NAME);
    if (next === this.#directory) {
      return;
    }
    this.#directory = next;
    this.#inFlight.clear();
    this.#totalBytes = undefined; // a different folder, a different total
    this.#owned = undefined; // and a different owner, possibly
  }

  /**
   * Empties the cache (task 10.1). Every entry is derived from a source file and
   * rebuilt on the next miss, so this only ever costs a little re-decoding — the
   * escape hatch for a cache that has grown large or gone stale on odd files.
   *
   * Refused, with the reason, when the folder is not the cache's: it used to
   * delete `<chosen folder>/thumbnails` whole, whoever had made it.
   */
  async clear(): Promise<number> {
    // Everything below is about this folder, even if Settings picks another while
    // it runs: the check above a delete must be about the folder deleted.
    const directory = this.#directory;
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return 0; // Never written to yet — nothing to clear.
    }
    if (thumbnailFolderOwnership(names) === 'foreign') {
      this.#logger.warn('Refused to clear a thumbnail folder the app did not create', {
        directory,
      });
      const refusal: IpcError = {
        code: 'invalid-request',
        message: `${directory} holds files ROM Manager did not create, so it was left alone. Choose a different thumbnail cache folder in Settings.`,
      };
      throw refusal;
    }
    // One recursive remove rather than a concurrent unlink per file: a cache for
    // a large library can hold tens of thousands, and the next miss recreates
    // and re-marks the folder (`#claim`), so removing it whole is safe — it holds
    // nothing but the cache's own files.
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    if (directory === this.#directory) {
      this.#inFlight.clear();
      this.#totalBytes = 0;
      this.#owned = undefined;
    }
    return names.filter(isThumbnailEntryName).length;
  }

  /**
   * Whether the cache may write into its folder, deciding — and marking — once.
   *
   * A missing or empty folder is created and marked, and so is an unmarked one
   * that holds nothing but cache entries (a cache from before the marker). Any
   * other folder is somebody else's: nothing is written there, so nothing of
   * the cache's is there for a sweep to trim, and thumbnails are served from
   * memory without being kept.
   */
  #claim(): Promise<boolean> {
    if (this.#owned === undefined) {
      const pending: Promise<boolean> = this.#decideOwnership(this.#directory).then((verdict) => {
        // A failure to look or to mark may be passing; the next write asks
        // again — unless the folder has changed since, and so has the question.
        if (verdict === 'retry' && this.#owned === pending) {
          this.#owned = undefined;
        }
        return verdict === 'ours';
      });
      this.#owned = pending;
    }
    return this.#owned;
  }

  async #decideOwnership(directory: string): Promise<'ours' | 'foreign' | 'retry'> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'ENOENT') {
        return 'retry';
      }
      names = [];
    }
    const ownership = thumbnailFolderOwnership(names);
    if (ownership === 'foreign') {
      this.#logger.warn('The thumbnail folder holds files the app did not create; not caching', {
        directory,
      });
      return 'foreign';
    }
    if (ownership !== 'ours') {
      try {
        await writeFileAtomic(
          path.join(directory, THUMBNAIL_FOLDER_MARKER),
          THUMBNAIL_FOLDER_MARKER_TEXT,
        );
      } catch (cause) {
        this.#logger.debug('Could not mark the thumbnail folder', { cause: String(cause) });
        return 'retry';
      }
    }
    return 'ours';
  }

  /**
   * A thumbnail of `filePath` whose longest edge is `size`, or `undefined` when
   * one cannot be made — an unsupported format, a corrupt file, an image
   * already smaller than the box. Every one of those means "serve the original",
   * which the caller can always do.
   */
  async get(filePath: string, size: number): Promise<Thumbnail | undefined> {
    const extension = path.extname(filePath).toLowerCase();
    if (!RESIZABLE_EXTENSIONS.has(extension)) {
      return undefined;
    }

    let source: { size: number; mtimeMs: number };
    try {
      const stats = await stat(filePath);
      source = { size: stats.size, mtimeMs: stats.mtimeMs };
    } catch {
      return undefined;
    }

    const png = TRANSPARENT_EXTENSIONS.has(extension);
    const cachePath = path.join(
      this.#directory,
      `${cacheKey(filePath, source.size, source.mtimeMs, size)}.${png ? 'png' : 'jpg'}`,
    );

    const running = this.#inFlight.get(cachePath);
    if (running !== undefined) {
      return running;
    }

    const work = this.#produce(filePath, cachePath, size, png).finally(() => {
      this.#inFlight.delete(cachePath);
    });
    this.#inFlight.set(cachePath, work);
    return work;
  }

  async #produce(
    filePath: string,
    cachePath: string,
    size: number,
    png: boolean,
  ): Promise<Thumbnail | undefined> {
    const contentType = png ? 'image/png' : 'image/jpeg';
    try {
      const bytes = await readFile(cachePath);
      this.#touch(cachePath);
      return { bytes, contentType };
    } catch {
      // Not cached yet — the normal path on first sight of a game.
    }

    try {
      const bytes = await this.#encode(filePath, size, png);
      if (bytes === undefined) {
        return undefined;
      }

      // Only into a folder that is the cache's own; otherwise the tile is still
      // served, just not kept.
      // Only while it is still *the* folder: the tile was keyed to it before the
      // encode, and the claim is about whichever folder is current.
      const isCurrent = (): boolean => path.dirname(cachePath) === this.#directory;
      if (isCurrent() && (await this.#claim()) && isCurrent()) {
        // Atomic, so a crash mid-write cannot leave a truncated image that would
        // be served as a broken tile for the rest of the file's life.
        await writeFileAtomic(cachePath, Buffer.from(bytes));
        if (isCurrent()) {
          this.#account(bytes.length);
        }
      }
      return { bytes: Buffer.from(bytes), contentType };
    } catch (cause) {
      this.#logger.debug('Could not build a thumbnail', { filePath, cause: String(cause) });
      return undefined;
    }
  }

  /**
   * Decodes, resizes and encodes, synchronously, on the main process.
   *
   * **This is deliberately unchanged, and the reasoning is worth keeping.** The
   * 2026-08 review filed it as a freeze — every cache miss blocking every IPC
   * reply, because the main process is single-threaded — and proposed moving
   * the work to an Electron `utilityProcess` or a worker pool. Two things came
   * out of trying it:
   *
   * 1. **It cannot be moved.** `resize` and `toPNG` are `nativeImage`, a
   *    main-process API. A `worker_thread` does not have it, and neither does a
   *    `utilityProcess` — verified rather than assumed: `require('electron')`
   *    inside one returns a module carrying exactly `net` and
   *    `systemPreferences`. The only route off this thread is an image
   *    dependency, which §8's no-dependency ethos exists to refuse.
   * 2. **It is not costing what the card thought.** Measured under Electron on
   *    a 2400×2400 source — a scanned box front, the size that should hurt
   *    most — eight tiles take about 16 ms *in total* once the codecs are warm,
   *    roughly 2 ms each. A screenful of thirty misses is tens of milliseconds,
   *    not the hundreds the card projected. An earlier reading of 14 ms a tile
   *    was a cold first call averaged into five runs.
   *
   * Yielding between the three steps was written and measured, and made the
   * longest stall slightly *worse* — three timer hops per tile against about
   * 2 ms of work. It is not here, because a change that only helps in theory is
   * how a codebase accumulates machinery nobody can later justify.
   */
  async #encode(filePath: string, size: number, png: boolean): Promise<Uint8Array | undefined> {
    await this.#acquire();
    try {
      const image = nativeImage.createFromPath(filePath);
      if (image.isEmpty()) {
        return undefined;
      }
      const { width, height } = image.getSize();
      if (width <= size && height <= size) {
        // Already tile-sized. Re-encoding it would cost bytes and quality for
        // nothing, and the original serves perfectly well.
        return undefined;
      }
      const resized = image.resize(
        width >= height ? { width: size, quality: 'good' } : { height: size, quality: 'good' },
      );
      const bytes = png ? resized.toPNG() : resized.toJPEG(JPEG_QUALITY);
      return bytes.length === 0 ? undefined : bytes;
    } finally {
      this.#release();
    }
  }

  /** Waits for a generation slot. See {@link MAX_CONCURRENT_ENCODES}. */
  async #acquire(): Promise<void> {
    if (this.#encoding < MAX_CONCURRENT_ENCODES) {
      this.#encoding++;
      return;
    }
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#encoding++;
  }

  #release(): void {
    this.#encoding--;
    this.#waiting.shift()?.();
  }

  /**
   * Marks a cache file as used, now, on disk.
   *
   * Eviction below orders by mtime, and without this that would be *oldest
   * created* rather than *least recently used* — which for a cache means
   * throwing away the tiles of the system browsed most, because it was scraped
   * first. Deliberately not awaited: it is bookkeeping on the fast path, and a
   * hit that could not be stamped is still a hit.
   */
  #touch(cachePath: string): void {
    const now = new Date();
    void utimes(cachePath, now, now).catch(() => undefined);
  }

  /** Adds a written entry to the running total, sweeping if that puts it over. */
  #account(bytes: number): void {
    if (this.#totalBytes === undefined) {
      // First write of the session: find out what is already there, then let
      // the sweep decide. Unawaited — a thumbnail must not wait on a headcount.
      void this.#measureThenSweep(bytes);
      return;
    }
    this.#totalBytes += bytes;
    if (this.#totalBytes > this.#maxBytes) {
      void this.#sweep();
    }
  }

  async #measureThenSweep(justWritten: number): Promise<void> {
    if (this.#totalBytes !== undefined) {
      return;
    }
    this.#totalBytes = justWritten; // a floor, so a second write does not re-measure
    const directory = this.#directory;
    const entries = await this.#listEntries(directory);
    if (directory !== this.#directory) {
      return;
    }
    this.#totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (this.#totalBytes > this.#maxBytes) {
      await this.#sweep();
    }
  }

  /**
   * Drops least-recently-used entries until the cache is comfortably under the
   * cap. Everything here is derived and rebuilt on the next miss, so the only
   * cost of being wrong about what to drop is one decode.
   */
  async #sweep(): Promise<void> {
    if (this.#sweeping) {
      return;
    }
    this.#sweeping = true;
    const directory = this.#directory;
    const settle = (total: number): void => {
      if (directory === this.#directory) {
        this.#totalBytes = total;
      }
    };
    try {
      const entries = await this.#listEntries(directory);
      let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      const target = this.#maxBytes * EVICTION_TARGET_RATIO;
      if (total <= target) {
        settle(total);
        return;
      }

      // Oldest first — `#touch` is what makes that mean "least recently used".
      entries.sort((a, b) => a.usedAt - b.usedAt);
      let removed = 0;
      for (const entry of entries) {
        if (total <= target) {
          break;
        }
        try {
          await unlink(entry.path);
          total -= entry.bytes;
          removed++;
        } catch {
          // Being read right now, most likely. It will be caught next sweep.
        }
      }
      settle(total);
      this.#logger.info('Trimmed the thumbnail cache', {
        removed,
        remainingBytes: total,
        capBytes: this.#maxBytes,
      });
    } catch (cause) {
      this.#logger.debug('Could not trim the thumbnail cache', { cause: String(cause) });
    } finally {
      this.#sweeping = false;
    }
  }

  /**
   * Every cache file with its size and last-used time — cache entries only, so
   * neither the marker nor anything else in the folder is ever trimmed.
   */
  async #listEntries(
    directory: string,
  ): Promise<{ path: string; bytes: number; usedAt: number }[]> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return []; // never written to
    }
    const entries: { path: string; bytes: number; usedAt: number }[] = [];
    for (const name of names.filter(isThumbnailEntryName)) {
      const filePath = path.join(directory, name);
      try {
        const stats = await stat(filePath);
        if (stats.isFile()) {
          entries.push({ path: filePath, bytes: stats.size, usedAt: stats.mtimeMs });
        }
      } catch {
        // Vanished between the listing and the stat; nothing to account for.
      }
    }
    return entries;
  }
}

/**
 * FNV-1a over everything that decides what the thumbnail looks like. Same
 * function as the index's root key, for the same reasons: short, stable, and
 * filesystem-safe. A collision costs one wrong tile, never a wrong file — the
 * cache is disposable and rebuilt from the source on the next miss.
 */
function cacheKey(filePath: string, size: number, mtimeMs: number, edge: number): string {
  const material = `${pathKey(filePath)}|${size}|${Math.round(mtimeMs)}|${edge}`;
  let hash = 0xcbf29ce484222325n;
  for (let position = 0; position < material.length; position++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(material.charCodeAt(position))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}
