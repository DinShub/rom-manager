import { nativeImage } from 'electron';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { pathKey } from '../../src/shared/library/paths';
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

export interface Thumbnail {
  readonly bytes: Buffer;
  readonly contentType: string;
}

export class ThumbnailCache {
  #directory: string;
  readonly #logger: Logger;
  /**
   * Requests in flight, keyed by cache file. A grid scrolled quickly asks for
   * the same tile several times before the first answer lands, and decoding a
   * 4 MB PNG four times over is the one thing this class exists to avoid.
   */
  readonly #inFlight = new Map<string, Promise<Thumbnail | undefined>>();

  constructor(baseDir: string, logger: Logger) {
    this.#directory = path.join(baseDir, THUMBNAIL_DIRECTORY_NAME);
    this.#logger = logger.child('thumbnails');
  }

  get directory(): string {
    return this.#directory;
  }

  /**
   * Points the cache at a different base folder (task 10.1). Always a
   * `thumbnails` subfolder of whatever is chosen, so {@link clear} can wipe it
   * whole without ever touching a sibling the user also keeps there. In-flight
   * work keyed to the old folder is dropped — its answers would be written where
   * nothing now reads them.
   */
  setBaseDir(baseDir: string): void {
    const next = path.join(baseDir, THUMBNAIL_DIRECTORY_NAME);
    if (next === this.#directory) {
      return;
    }
    this.#directory = next;
    this.#inFlight.clear();
  }

  /**
   * Empties the cache (task 10.1). Every entry is derived from a source file and
   * rebuilt on the next miss, so this only ever costs a little re-decoding — the
   * escape hatch for a cache that has grown large or gone stale on odd files.
   */
  async clear(): Promise<number> {
    let count: number;
    try {
      count = (await readdir(this.#directory)).length;
    } catch {
      return 0; // Never written to yet — nothing to clear.
    }
    // One recursive remove rather than a concurrent unlink per file: a cache for
    // a large library can hold tens of thousands, and the next miss recreates the
    // folder (`writeFileAtomic` makes it), so removing it whole is safe.
    await rm(this.#directory, { recursive: true, force: true }).catch(() => undefined);
    this.#inFlight.clear();
    return count;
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
      return { bytes: await readFile(cachePath), contentType };
    } catch {
      // Not cached yet — the normal path on first sight of a game.
    }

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
      if (bytes.length === 0) {
        return undefined;
      }

      // Atomic, so a crash mid-write cannot leave a truncated image that would
      // be served as a broken tile for the rest of the file's life.
      await writeFileAtomic(cachePath, bytes);
      return { bytes, contentType };
    } catch (cause) {
      this.#logger.debug('Could not build a thumbnail', { filePath, cause: String(cause) });
      return undefined;
    }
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
