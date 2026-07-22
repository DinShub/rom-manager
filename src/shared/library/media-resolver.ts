import { MEDIA_EXTENSIONS, MEDIA_TYPES } from './media';
import type { MediaType } from './media';
import { isFileLike, pooledMap } from './fs';
import type { LibraryFs } from './fs';
import type { OrphanMedia } from './model';
import { extensionOf, stemOf } from './paths';

/**
 * Resolves a ROM basename to its media files (§2.2, task 2.7) and, from what
 * is left over, to the orphans (task 2.8).
 *
 * One catalogue is built per system by reading the eleven `Data/<system>/<type>`
 * folders once. Every ROM then *claims* its files; whatever nothing claimed is
 * media whose ROM is gone.
 */

export interface MediaFile {
  readonly type: MediaType;
  /** File name without extension, exactly as it appears on disk. */
  readonly basename: string;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface ResolvedMedia {
  readonly media: Partial<Record<MediaType, string>>;
  readonly mediaMtimeMs: Partial<Record<MediaType, number>>;
}

export interface MediaCatalogOptions {
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
}

const DEFAULT_CONCURRENCY = 32;

/**
 * Every media file for one system, indexed by lower-cased basename.
 *
 * Matching is case-insensitive because Windows is (§2.2); when several files
 * share a basename, an exact-case match wins over a differently-cased one, and
 * otherwise the media type's extension preference order decides.
 */
export class MediaCatalog {
  readonly #byBasename = new Map<string, MediaFile[]>();
  readonly #claimed = new Set<MediaFile>();
  #fileCount = 0;
  #totalBytes = 0;

  constructor(
    readonly system: string,
    files: readonly MediaFile[],
  ) {
    for (const file of files) {
      const key = file.basename.toLowerCase();
      const bucket = this.#byBasename.get(key);
      if (bucket === undefined) {
        this.#byBasename.set(key, [file]);
      } else {
        bucket.push(file);
      }
      this.#fileCount++;
      this.#totalBytes += file.size;
    }
  }

  get fileCount(): number {
    return this.#fileCount;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  /** Resolves one ROM's media and marks the files as accounted for. */
  claim(basename: string): ResolvedMedia {
    const candidates = this.#byBasename.get(basename.toLowerCase());
    const media: Partial<Record<MediaType, string>> = {};
    const mediaMtimeMs: Partial<Record<MediaType, number>> = {};
    if (candidates === undefined) {
      return { media, mediaMtimeMs };
    }

    for (const type of MEDIA_TYPES) {
      const best = pickBest(candidates, type, basename);
      if (best !== undefined) {
        media[type] = best.path;
        mediaMtimeMs[type] = best.mtimeMs;
      }
    }
    // Every file under this basename is accounted for, including the runners-up
    // — a second cover for the same game is a duplicate, not an orphan.
    for (const candidate of candidates) {
      this.#claimed.add(candidate);
    }
    return { media, mediaMtimeMs };
  }

  /** Media no ROM claimed (§2.3), sorted for a stable report. */
  orphans(): OrphanMedia[] {
    const orphans: OrphanMedia[] = [];
    for (const bucket of this.#byBasename.values()) {
      for (const file of bucket) {
        if (!this.#claimed.has(file)) {
          orphans.push({
            system: this.system,
            type: file.type,
            basename: file.basename,
            path: file.path,
            size: file.size,
          });
        }
      }
    }
    return orphans.sort(
      (a, b) => a.basename.localeCompare(b.basename) || a.type.localeCompare(b.type),
    );
  }
}

/** Reads all eleven media folders for one system. */
export async function readMediaCatalog(
  fs: LibraryFs,
  system: string,
  mediaPath: string,
  options: MediaCatalogOptions = {},
): Promise<MediaCatalog> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const perType = await pooledMap(
    MEDIA_TYPES,
    Math.min(concurrency, MEDIA_TYPES.length),
    (type) => readMediaFolder(fs, type, fs.join(mediaPath, type), concurrency, options.signal),
    options.signal,
  );
  return new MediaCatalog(system, perType.flat());
}

async function readMediaFolder(
  fs: LibraryFs,
  type: MediaType,
  folderPath: string,
  concurrency: number,
  signal?: AbortSignal,
): Promise<MediaFile[]> {
  const accepted = MEDIA_EXTENSIONS[type];
  const entries = await fs.readDirectory(folderPath);
  const names = entries
    .filter((entry) => isFileLike(entry.kind) && accepted.includes(extensionOf(entry.name)))
    .map((entry) => entry.name);

  const files = await pooledMap(
    names,
    concurrency,
    async (name): Promise<MediaFile | undefined> => {
      const path = fs.join(folderPath, name);
      const stats = await fs.stat(path);
      // Deleted between the listing and the stat — treat as never there.
      return stats?.kind !== 'file'
        ? undefined
        : {
            type,
            basename: stemOf(name),
            path,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
          };
    },
    signal,
  );

  return files.filter((file): file is MediaFile => file !== undefined);
}

function pickBest(
  candidates: readonly MediaFile[],
  type: MediaType,
  basename: string,
): MediaFile | undefined {
  const order = MEDIA_EXTENSIONS[type];
  let best: MediaFile | undefined;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    if (candidate.type !== type) {
      continue;
    }
    const extensionRank = order.indexOf(extensionOf(candidate.path));
    if (extensionRank === -1) {
      continue;
    }
    // Exact-case basenames sort ahead of every differently-cased one.
    const score = (candidate.basename === basename ? 0 : order.length) + extensionRank;
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return best;
}
