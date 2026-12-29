import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryDiff } from '../../src/shared/library/diff';
import {
  applyGamelistChanges,
  detectGamelistStyle,
  emptyGamelistDocument,
  serializeGamelist,
} from '../../src/shared/library/gamelist';
import type { GamelistRemoval } from '../../src/shared/library/gamelist';
import { readSystemGamelist } from '../../src/shared/library/gamelist-io';
import { resolveLibraryLayout } from '../../src/shared/library/layout';
import type { GamelistLocation, LibraryLayout } from '../../src/shared/library/layout';
import { planRomOperation } from '../../src/shared/library/file-ops';
import type { RomOperationRequest, SystemGamelistPlan } from '../../src/shared/library/file-ops';
import { runFileTransaction } from '../../src/shared/library/file-transaction';
import type { LibraryMutateFs } from '../../src/shared/library/fs';
import type { GameRef, IndexPatch, IndexedGame } from '../../src/shared/library/library-index';
import { MEDIA_TYPES } from '../../src/shared/library/media';
import type { OrphanGamelistEntry } from '../../src/shared/library/model';
import { fileNameOf, pathKey, samePath } from '../../src/shared/library/paths';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';
import type { IndexStore } from './index-store';

/**
 * The one place a ROM and its files are renamed, moved, or deleted (§8.4,
 * tasks 8.2–8.4, 8.6, 8.8).
 *
 * It is the third of the write stores, after the gamelist writer and the media
 * writer, and it ends the same way they do — patch the index in place and tell
 * the renderer (task 3.10), so an operation shows without a rescan. What sets it
 * apart is that it moves the *bytes*, several files at once, and §8 requires the
 * whole set to be all-or-nothing: it hands the work to `FileTransaction`, which
 * rolls back anything already done if a later step fails (task 8.1).
 *
 * What each operation *is* — which files move where, what the gamelist edit is,
 * what the index becomes — is decided by the pure planner (`planRomOperation`),
 * so this file is orchestration: preflight against the live filesystem (§5.6),
 * run the transaction, re-stat the result, patch. Operations are queued for the
 * same reason the other stores queue their writes — two touching the same game,
 * or the same index, must not interleave.
 */
export class RomFileStore {
  readonly #fs: LibraryMutateFs;
  readonly #indexes: IndexStore;
  readonly #settings: SettingsStore;
  readonly #logger: Logger;
  readonly #onPatched: (rootPath: string, diff: LibraryDiff) => void;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    fs: LibraryMutateFs,
    indexes: IndexStore,
    settings: SettingsStore,
    logger: Logger,
    onPatched: (rootPath: string, diff: LibraryDiff) => void,
  ) {
    this.#fs = fs;
    this.#indexes = indexes;
    this.#settings = settings;
    this.#logger = logger.child('rom-files');
    this.#onPatched = onPatched;
  }

  rename(request: RenameRomRequest): Promise<RomOperationOutcome> {
    return this.#enqueue(() =>
      this.#run(request.rootPath, {
        kind: 'rename',
        system: request.system,
        romPath: request.romPath,
        newName: request.newName,
      }),
    );
  }

  move(request: MoveRomRequest): Promise<RomOperationOutcome> {
    return this.#enqueue(() =>
      this.#run(request.rootPath, {
        kind: 'move',
        system: request.system,
        romPath: request.romPath,
        targetSystem: request.targetSystem,
      }),
    );
  }

  delete(request: DeleteRomRequest): Promise<RomOperationOutcome> {
    return this.#enqueue(() =>
      this.#run(request.rootPath, {
        kind: 'delete',
        system: request.system,
        romPath: request.romPath,
        deleteMedia: request.deleteMedia,
        deleteGamelistEntry: request.deleteGamelistEntry,
      }),
    );
  }

  cleanupOrphans(request: OrphanCleanupRequest): Promise<OrphanCleanupOutcome> {
    return this.#enqueue(() => this.#cleanup(request));
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #run(rootPath: string, operation: RomOperationRequest): Promise<RomOperationOutcome> {
    const index = await this.#indexes.load(rootPath);
    if (index === undefined) {
      throw fail('not-found', `${rootPath} has no library index; rescan before changing files.`);
    }

    const plan = planRomOperation(index, operation);

    // §5.6 — the index is advisory. Re-stat before moving anything, and refuse
    // to overwrite a file the index did not know was there.
    if (plan.kind !== 'delete') {
      const romStat = await this.#fs.stat(plan.removeGame.romPath).catch(() => undefined);
      if (romStat === undefined || romStat.kind === 'directory') {
        throw fail(
          'not-found',
          `${plan.removeGame.romPath} is no longer on disk; rescan the library.`,
        );
      }
      for (const move of plan.moves) {
        if (samePath(move.from, move.to)) {
          continue; // a case-only rename lands on the same file
        }
        const clash = await this.#fs.stat(move.to).catch(() => undefined);
        if (clash !== undefined) {
          throw fail(
            'invalid-request',
            `“${fileNameOf(move.to)}” already exists; nothing was changed.`,
          );
        }
      }
    }

    const location = (await this.#settings.read()).gamelistLocation;
    const layout = await resolveLibraryLayout(this.#fs, rootPath);
    const gamelistWrites = await this.#resolveGamelistWrites(layout, location, plan.gamelists);

    const report = await runFileTransaction(this.#fs, async (tx) => {
      for (const move of plan.moves) {
        await tx.move(move.from, move.to);
      }
      for (const target of plan.deletes) {
        await tx.stageDelete(target);
      }
      for (const write of gamelistWrites) {
        await tx.writeText(write.path, write.text);
      }
    });

    let game: IndexedGame | undefined;
    let patch: IndexPatch;
    if (plan.newGame !== undefined) {
      game = await this.#freshen(plan.newGame);
      // A case-only rename keeps the same key, so it replaces in place; anything
      // else removes the old entry and adds the new one.
      const sameKey = samePath(plan.removeGame.romPath, game.romPath);
      patch = { upsertGames: [game], ...(sameKey ? {} : { removeGames: [plan.removeGame] }) };
    } else {
      patch = { removeGames: [plan.removeGame] };
    }

    this.#logger.info(`${plan.kind} ROM`, {
      system: plan.system,
      basename: plan.basename,
      ...(plan.targetSystem === undefined ? {} : { targetSystem: plan.targetSystem }),
      ...(plan.newBasename === undefined ? {} : { newBasename: plan.newBasename }),
      moved: report.moved,
      deleted: report.deleted,
      gamelists: report.written,
    });

    await this.#patch(rootPath, patch);
    return { kind: plan.kind, game, removed: plan.removeGame, warnings: plan.warnings };
  }

  async #cleanup(request: OrphanCleanupRequest): Promise<OrphanCleanupOutcome> {
    const { rootPath } = request;
    const index = await this.#indexes.load(rootPath);
    if (index === undefined) {
      throw fail('not-found', `${rootPath} has no library index; rescan first.`);
    }

    // Only files the index already knows to be orphans may be removed — a
    // renderer cannot name an arbitrary path to delete through this door.
    const knownMedia = new Map(
      index.orphans.media.map((entry) => [pathKey(entry.path), entry.path]),
    );
    const media = [...new Set((request.media ?? []).map(pathKey))]
      .map((key) => knownMedia.get(key))
      .filter((path): path is string => path !== undefined);

    const entries = (request.gamelistEntries ?? [])
      .map((ref) =>
        index.orphans.gamelistEntries.find(
          (entry) =>
            entry.system.toLowerCase() === ref.system.toLowerCase() &&
            entry.basename.toLowerCase() === ref.basename.toLowerCase(),
        ),
      )
      .filter((entry): entry is OrphanGamelistEntry => entry !== undefined);

    if (media.length === 0 && entries.length === 0) {
      return { removedMedia: 0, removedGamelistEntries: 0 };
    }

    const location = (await this.#settings.read()).gamelistLocation;
    const layout = await resolveLibraryLayout(this.#fs, rootPath);

    const bySystem = new Map<string, GamelistRemoval[]>();
    for (const entry of entries) {
      const removals = bySystem.get(entry.system) ?? [];
      removals.push({ fileName: fileNameOf(entry.path) });
      bySystem.set(entry.system, removals);
    }
    const plans: SystemGamelistPlan[] = [...bySystem].map(([system, removals]) => ({
      system,
      writes: [],
      removals,
    }));
    const gamelistWrites = await this.#resolveGamelistWrites(layout, location, plans);

    await runFileTransaction(this.#fs, async (tx) => {
      for (const path of media) {
        await tx.stageDelete(path);
      }
      for (const write of gamelistWrites) {
        await tx.writeText(write.path, write.text);
      }
    });

    this.#logger.info('Cleaned up orphans', {
      media: media.length,
      gamelistEntries: entries.length,
    });

    await this.#patch(rootPath, {
      removeOrphanMedia: media,
      removeOrphanGamelistEntries: entries.map((entry) => ({
        system: entry.system,
        basename: entry.basename,
      })),
    });

    return { removedMedia: media.length, removedGamelistEntries: entries.length };
  }

  /**
   * Turns each system's gamelist plan into the exact text to write, guarding —
   * like the gamelist writer — against overwriting a file that could not be read
   * (§6). The transaction then writes it, keeping the `.bak` and the undo.
   */
  async #resolveGamelistWrites(
    layout: LibraryLayout,
    location: GamelistLocation,
    plans: readonly SystemGamelistPlan[],
  ): Promise<{ path: string; text: string }[]> {
    const writes: { path: string; text: string }[] = [];
    for (const plan of plans) {
      if (plan.writes.length === 0 && plan.removals.length === 0) {
        continue;
      }
      const existing = await readSystemGamelist(this.#fs, layout, plan.system, { location });
      if (existing.unreadable !== undefined) {
        throw fail(
          'io',
          `Cannot update ${existing.sourcePath ?? existing.path}: the existing file could not be read.`,
        );
      }
      const base = existing.document ?? emptyGamelistDocument();
      const text = serializeGamelist(
        applyGamelistChanges(base, { writes: plan.writes, removals: plan.removals }),
        detectGamelistStyle(existing.text),
      );
      writes.push({ path: existing.path, text });
    }
    return writes;
  }

  /** Re-stats the moved ROM and media, so the index carries their real mtimes. */
  async #freshen(game: IndexedGame): Promise<IndexedGame> {
    const romStat = await this.#fs.stat(game.romPath).catch(() => undefined);
    const mediaMtimeMs = { ...game.mediaMtimeMs };
    for (const type of MEDIA_TYPES) {
      const path = game.media[type];
      if (path === undefined) {
        continue;
      }
      const stats = await this.#fs.stat(path).catch(() => undefined);
      if (stats !== undefined) {
        mediaMtimeMs[type] = stats.mtimeMs;
      }
    }
    return {
      ...game,
      romMtimeMs: romStat?.mtimeMs ?? game.romMtimeMs,
      romSize: romStat?.size ?? game.romSize,
      mediaMtimeMs,
    };
  }

  async #patch(rootPath: string, patch: IndexPatch): Promise<void> {
    const diff = await this.#indexes.patch(rootPath, patch);
    if (diff !== undefined) {
      this.#onPatched(rootPath, diff);
    }
  }
}

export interface RenameRomRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly newName: string;
}

export interface MoveRomRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly targetSystem: string;
}

export interface DeleteRomRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly deleteMedia: boolean;
  readonly deleteGamelistEntry: boolean;
}

export interface OrphanCleanupRequest {
  readonly rootPath: string;
  readonly media?: readonly string[];
  readonly gamelistEntries?: readonly { system: string; basename: string }[];
}

export interface RomOperationOutcome {
  readonly kind: 'rename' | 'move' | 'delete';
  /** The resulting entry for a rename or move; absent for a delete. */
  readonly game?: IndexedGame;
  readonly removed: GameRef;
  readonly warnings: readonly string[];
}

export interface OrphanCleanupOutcome {
  readonly removedMedia: number;
  readonly removedGamelistEntries: number;
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
