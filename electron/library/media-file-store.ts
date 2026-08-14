import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryDiff } from '../../src/shared/library/diff';
import { findGame } from '../../src/shared/library/library-index';
import type { IndexedGame } from '../../src/shared/library/library-index';
import { acceptsMediaExtension } from '../../src/shared/library/media';
import type { MediaType } from '../../src/shared/library/media';
import { extensionOf, pathKey, stemOf } from '../../src/shared/library/paths';
import { deriveScrapeState } from '../../src/shared/library/scrape-state';
import { copyFileAtomic } from '../fs-atomic';
import { noteSelfWrite } from './self-writes';
import type { Logger } from '../logger';
import { isInsideMediaRoot } from '../media/protocol';
import type { IndexStore } from './index-store';

/**
 * The one place a media *file* is written or removed (§8.3, tasks 6.5 and 6.6).
 *
 * The gamelist writer (`GamelistStore`) owns metadata; this owns the bytes in
 * `Data/<system>/<type>/`. Both end the same way — patch the index in place and
 * tell the renderer — so an artwork change appears without a rescan, exactly
 * like an edit does (task 3.10).
 *
 * Writes are queued for the same reason the gamelist writer's are: two changes
 * to the same game landing together would each read the index before the other
 * wrote it, and the second would patch a base that never saw the first.
 */
export class MediaFileStore {
  readonly #indexes: IndexStore;
  readonly #logger: Logger;
  readonly #onPatched: (rootPath: string, diff: LibraryDiff) => void;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    indexes: IndexStore,
    logger: Logger,
    onPatched: (rootPath: string, diff: LibraryDiff) => void,
  ) {
    this.#indexes = indexes;
    this.#logger = logger.child('media-files');
    this.#onPatched = onPatched;
  }

  /**
   * Copies a local file into a game's media slot (task 6.5). The destination is
   * always `Data/<system>/<type>/<basename>.<ext>` under the ROM's own basename,
   * so the media/ROM join holds however the source file was named.
   */
  async replace(request: MediaReplaceRequest): Promise<MediaChangeOutcome> {
    const run = this.#queue.then(() => this.#replace(request));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Removes one media file (task 6.6). */
  async delete(request: MediaDeleteRequest): Promise<MediaChangeOutcome> {
    const run = this.#queue.then(() => this.#delete(request));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #replace(request: MediaReplaceRequest): Promise<MediaChangeOutcome> {
    const { rootPath, type, sourcePath } = request;
    const { game, mediaPath } = await this.#locate(request);

    const source = await stat(sourcePath).catch(() => undefined);
    if (source === undefined || !source.isFile()) {
      throw fail('not-found', `${sourcePath} is not a file that can be imported.`);
    }
    const extension = extensionOf(sourcePath);
    if (!acceptsMediaExtension(type, extension)) {
      throw fail('unsupported', `A ${extension || 'file'} is not valid artwork for ${type}.`);
    }

    const folder = path.join(mediaPath, type);
    const destination = path.join(folder, `${game.basename}${extension}`);

    // Anything else under this basename would shadow, or be shadowed by, the new
    // file when the resolver next runs (§2.2). Remove it so "replace" replaces.
    const replaced = await siblingsToRemove(folder, game.basename, type, destination, sourcePath);

    await copyFileAtomic(sourcePath, destination);
    for (const sibling of replaced) {
      noteSelfWrite(sibling); // ours, so the watcher does not ask for a rescan
      await rm(sibling, { force: true }).catch((cause: unknown) => {
        this.#logger.warn('Could not remove a shadowed media file', {
          sibling,
          cause: describe(cause),
        });
      });
    }

    const written = await stat(destination).catch(() => undefined);
    const media = { ...game.media, [type]: destination };
    const mediaMtimeMs = { ...game.mediaMtimeMs, [type]: written?.mtimeMs ?? source.mtimeMs };
    const next: IndexedGame = {
      ...game,
      media,
      mediaMtimeMs,
      scrapeState: deriveScrapeState(game.metadata, media, game.scrapeState),
    };

    this.#logger.info('Imported media file', {
      system: game.system,
      basename: game.basename,
      type,
      path: destination,
      replaced: replaced.length,
    });

    await this.#patch(rootPath, next);
    return { game: next, path: destination, replaced };
  }

  async #delete(request: MediaDeleteRequest): Promise<MediaChangeOutcome> {
    const { rootPath, type } = request;
    const { game } = await this.#locate(request);

    const target = game.media[type];
    if (target === undefined) {
      throw fail('not-found', `${game.basename} has no ${type} to delete.`);
    }
    // The same rule as the media protocol: only files inside the open library
    // can be touched. The path came from our own index, so this is a guard, not
    // a gate — but a corrupt index must not become a delete-anything.
    if (!isInsideMediaRoot(target)) {
      throw fail('invalid-request', 'That file is not inside the open library.');
    }

    noteSelfWrite(target);
    await rm(target, { force: true });

    const media = { ...game.media };
    delete media[type];
    const mediaMtimeMs = { ...game.mediaMtimeMs };
    delete mediaMtimeMs[type];
    const next: IndexedGame = {
      ...game,
      media,
      mediaMtimeMs,
      scrapeState: deriveScrapeState(game.metadata, media, game.scrapeState),
    };

    this.#logger.info('Deleted media file', {
      system: game.system,
      basename: game.basename,
      type,
      path: target,
    });

    await this.#patch(rootPath, next);
    return { game: next, path: target };
  }

  /** The game and its media folder, or a `not-found` the caller reports. */
  async #locate(
    request: MediaReplaceRequest | MediaDeleteRequest,
  ): Promise<{ game: IndexedGame; mediaPath: string }> {
    const { rootPath, system, romPath } = request;
    const index = await this.#indexes.load(rootPath);
    const game = index === undefined ? undefined : findGame(index, system, romPath);
    if (index === undefined || game === undefined) {
      throw fail('not-found', `${romPath} is not in the library index; rescan before editing it.`);
    }
    const entry = index.systems.find((candidate) => candidate.key === system);
    if (entry === undefined) {
      throw fail('not-found', `${system} is not a system in the library index.`);
    }
    return { game, mediaPath: entry.mediaPath };
  }

  async #patch(rootPath: string, game: IndexedGame): Promise<void> {
    const diff = await this.#indexes.patch(rootPath, { upsertGames: [game] });
    if (diff !== undefined) {
      this.#onPatched(rootPath, diff);
    }
  }
}

export interface MediaReplaceRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly type: MediaType;
  readonly sourcePath: string;
}

export interface MediaDeleteRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly type: MediaType;
}

export interface MediaChangeOutcome {
  readonly game: IndexedGame;
  readonly path?: string;
  readonly replaced?: readonly string[];
}

/**
 * Files in `folder` sharing `basename` that this write must clear so the new
 * file is the one the resolver picks — a differently-cased spelling, or the
 * same name with another accepted extension. The destination itself is excluded
 * (the atomic copy replaces it), and so is the source, which was just copied in.
 */
async function siblingsToRemove(
  folder: string,
  basename: string,
  type: MediaType,
  destination: string,
  sourcePath: string,
): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const wanted = basename.toLowerCase();
  const skip = new Set([pathKey(destination), pathKey(sourcePath)]);
  const siblings: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || stemOf(entry.name).toLowerCase() !== wanted) {
      continue;
    }
    if (!acceptsMediaExtension(type, extensionOf(entry.name))) {
      continue;
    }
    const full = path.join(folder, entry.name);
    if (!skip.has(pathKey(full))) {
      siblings.push(full);
    }
  }
  return siblings;
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
