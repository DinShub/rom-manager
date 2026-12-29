import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryWriteFs } from '../../src/shared/library/fs';
import { markManualFields } from '../../src/shared/library/gamelist';
import {
  gameMetadataWrite,
  readSystemGamelist,
  writeSystemGamelist,
} from '../../src/shared/library/gamelist-io';
import { resolveLibraryLayout } from '../../src/shared/library/layout';
import type { LibraryDiff } from '../../src/shared/library/diff';
import { findGame } from '../../src/shared/library/library-index';
import type { IndexedGame } from '../../src/shared/library/library-index';
import type { GameMetadata, SystemEntry } from '../../src/shared/library/model';
import { deriveScrapeState } from '../../src/shared/library/scrape-state';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';
import { gamelistLock } from './gamelist-lock';
import type { IndexStore } from './index-store';

/**
 * The one place `gamelist.xml` is written (§6, tasks 4.3 and 4.6).
 *
 * Everything that will ever change a game's metadata — inline editing (6.1),
 * flags (6.3), a scrape (7.16) — goes through here, so the rules that make a
 * write safe live in one file rather than in each feature: read the existing
 * file first so nothing another tool wrote is lost, keep a `.bak`, then hand
 * the caller the index entry the write produced.
 *
 * Writes are queued. Two edits landing together would otherwise both read the
 * same file, and the second would write back a document that never saw the
 * first — the classic lost update, on a file the user cares about. The queue is
 * the shared {@link gamelistLock}, not one of this store's own: `RomFileStore`
 * rewrites the same files, and a lock only one writer takes protects nothing.
 */
export class GamelistStore {
  readonly #fs: LibraryWriteFs;
  readonly #indexes: IndexStore;
  readonly #settings: SettingsStore;
  readonly #logger: Logger;
  readonly #onPatched: (rootPath: string, diff: LibraryDiff) => void;

  constructor(
    fs: LibraryWriteFs,
    indexes: IndexStore,
    settings: SettingsStore,
    logger: Logger,
    /** Tells the renderer what changed (task 3.10); injected so this stays
     * free of the IPC layer, which is what lets a task runner call it too. */
    onPatched: (rootPath: string, diff: LibraryDiff) => void,
  ) {
    this.#fs = fs;
    this.#indexes = indexes;
    this.#settings = settings;
    this.#logger = logger.child('gamelist');
    this.#onPatched = onPatched;
  }

  /**
   * Replaces one game's metadata. The caller sends the complete new set of
   * fields — a field it leaves out is a field the user cleared (§6).
   */
  async writeMetadata(request: WriteMetadataRequest): Promise<WriteMetadataOutcome> {
    return gamelistLock.run(request.rootPath, () => this.#write(request));
  }

  async #write(request: WriteMetadataRequest): Promise<WriteMetadataOutcome> {
    const { rootPath, system, romPath } = request;
    const index = await this.#indexes.load(rootPath);
    const game = index === undefined ? undefined : findGame(index, system, romPath);
    if (index === undefined || game === undefined) {
      // Writing metadata for a ROM the index has never seen would put an entry
      // in the gamelist for a file that may not exist.
      const error: IpcError = {
        code: 'not-found',
        message: `${romPath} is not in the library index; rescan before editing it.`,
      };
      throw error;
    }

    const location = (await this.#settings.read()).gamelistLocation;
    const layout = await resolveLibraryLayout(this.#fs, rootPath);
    const existing = await readSystemGamelist(this.#fs, layout, system, { location });
    const next = typeof request.metadata === 'function' ? request.metadata(game) : request.metadata;
    const metadata = withManualFields(game.metadata, next, request.manual === true);

    const result = await writeSystemGamelist(
      this.#fs,
      layout,
      system,
      [gameMetadataWrite(index, game, metadata)],
      { location, existing },
    );

    const written: IndexedGame = {
      ...game,
      metadata,
      scrapeState: deriveScrapeState(metadata, game.media, game.scrapeState),
    };
    // The gamelist's mtime belongs to the system, so the write moves it there —
    // recorded per game, this one edit would leave every *other* game in the
    // console looking out of date to the next rescan (§6).
    const indexed = index.systems.find((entry) => entry.key === system);
    const movedOn =
      indexed !== undefined && result.mtimeMs !== undefined
        ? { ...indexed, gamelist: { path: result.path, mtimeMs: result.mtimeMs } }
        : undefined;

    this.#logger.info('Wrote gamelist entry', {
      system,
      basename: game.basename,
      path: result.path,
      created: result.created,
      ...(result.importedFrom === undefined ? {} : { importedFrom: result.importedFrom }),
      bytes: result.bytes,
    });

    // Patched inside the queue, so "two edits cannot lose one another" covers
    // the index as well as the file — and so every caller gets it, not just
    // the ones that remember to (task 3.10).
    const diff = await this.#indexes.patch(rootPath, {
      upsertGames: [written],
      ...(movedOn === undefined ? {} : { upsertSystems: [movedOn] }),
    });
    if (diff !== undefined) {
      this.#onPatched(rootPath, diff);
    }

    return {
      gamelistPath: result.path,
      ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }),
      ...(result.importedFrom === undefined ? {} : { importedFrom: result.importedFrom }),
      game: written,
    };
  }

  /**
   * Applies several metadata edits together (§8.6, task 17.7). Grouped by system
   * so each gamelist is read and written once, and the index is patched a single
   * time — the batch seam Normalize needs so a whole-library pass does not rewrite
   * the whole index once per game. Best-effort: an edit for a ROM the index no
   * longer knows is skipped rather than failing the run. Queued like every write.
   */
  async writeMetadataBatch(request: WriteMetadataBatchRequest): Promise<WriteMetadataBatchOutcome> {
    return gamelistLock.run(request.rootPath, () => this.#writeBatch(request));
  }

  async #writeBatch(request: WriteMetadataBatchRequest): Promise<WriteMetadataBatchOutcome> {
    const { rootPath } = request;
    const index = await this.#indexes.load(rootPath);
    if (index === undefined) {
      const error: IpcError = {
        code: 'not-found',
        message: `${rootPath} has no library index; rescan before editing it.`,
      };
      throw error;
    }

    const location = (await this.#settings.read()).gamelistLocation;
    const layout = await resolveLibraryLayout(this.#fs, rootPath);

    // Resolve each edit to a game and its final metadata, grouped by system —
    // one gamelist file per system, so one read and one write covers a whole
    // console's worth of renames.
    const bySystem = new Map<string, { game: IndexedGame; metadata: GameMetadata }[]>();
    for (const edit of request.edits) {
      const game = findGame(index, edit.system, edit.romPath);
      if (game === undefined) {
        continue;
      }
      const metadata = withManualFields(game.metadata, edit.metadata, edit.manual === true);
      const group = bySystem.get(edit.system) ?? [];
      group.push({ game, metadata });
      bySystem.set(edit.system, group);
    }

    const upsertGames: IndexedGame[] = [];
    const upsertSystems: SystemEntry[] = [];
    for (const [system, group] of bySystem) {
      const existing = await readSystemGamelist(this.#fs, layout, system, { location });
      const result = await writeSystemGamelist(
        this.#fs,
        layout,
        system,
        group.map(({ game, metadata }) => gameMetadataWrite(index, game, metadata)),
        { location, existing },
      );
      for (const { game, metadata } of group) {
        upsertGames.push({
          ...game,
          metadata,
          scrapeState: deriveScrapeState(metadata, game.media, game.scrapeState),
        });
      }
      // The gamelist's mtime belongs to the system (§6) — move it so the next
      // rescan does not see the whole console as out of date.
      const indexed = index.systems.find((entry) => entry.key === system);
      if (indexed !== undefined && result.mtimeMs !== undefined) {
        upsertSystems.push({
          ...indexed,
          gamelist: { path: result.path, mtimeMs: result.mtimeMs },
        });
      }
      this.#logger.info('Wrote gamelist entries', {
        system,
        count: group.length,
        path: result.path,
        bytes: result.bytes,
      });
    }

    // One patch for the whole batch, inside the queue so it cannot interleave.
    if (upsertGames.length > 0) {
      const diff = await this.#indexes.patch(rootPath, {
        upsertGames,
        ...(upsertSystems.length === 0 ? {} : { upsertSystems }),
      });
      if (diff !== undefined) {
        this.#onPatched(rootPath, diff);
      }
    }

    return { written: upsertGames.length, games: upsertGames };
  }
}

export interface WriteMetadataRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  /**
   * The complete new set — or a function of the game as it stands once the lock
   * is held, for a writer whose answer depends on it and may have waited behind
   * someone else's edit.
   */
  readonly metadata: GameMetadata | ((current: IndexedGame) => GameMetadata);
  /** True when a person typed this, rather than a scraper filling a gap. */
  readonly manual?: boolean;
}

export interface WriteMetadataOutcome {
  readonly gamelistPath: string;
  readonly backupPath?: string;
  readonly importedFrom?: string;
  readonly game: IndexedGame;
}

export interface WriteMetadataBatchRequest {
  readonly rootPath: string;
  readonly edits: readonly {
    readonly system: string;
    readonly romPath: string;
    readonly metadata: GameMetadata;
    readonly manual?: boolean;
  }[];
}

export interface WriteMetadataBatchOutcome {
  /** How many edits were written — games the index still knows. */
  readonly written: number;
  readonly games: readonly IndexedGame[];
}

/**
 * Task 4.6 — a hand edit says so at the moment it happens, because a scraper
 * later cannot tell a value the user typed from one it wrote itself (§7.5).
 */
function withManualFields(
  previous: GameMetadata,
  next: GameMetadata,
  manual: boolean,
): GameMetadata {
  const { manualFields, ...rest } = next;
  const fields = manual ? markManualFields(previous, next) : manualFields;
  return fields === undefined || fields.length === 0 ? rest : { ...rest, manualFields: fields };
}
