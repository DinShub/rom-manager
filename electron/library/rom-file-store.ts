import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryDiff } from '../../src/shared/library/diff';
import type { GamelistRemoval } from '../../src/shared/library/gamelist';
import { gamelistBackupPath, readSystemGamelist } from '../../src/shared/library/gamelist-io';
import type { SystemGamelist } from '../../src/shared/library/gamelist-io';
import { resolveLibraryLayout, systemLayout } from '../../src/shared/library/layout';
import type { GamelistLocation, LibraryLayout } from '../../src/shared/library/layout';
import {
  isStillOrphaned,
  planRomOperation,
  renderGamelistPlans,
} from '../../src/shared/library/file-ops';
import type { RomOperationRequest, SystemGamelistPlan } from '../../src/shared/library/file-ops';
import { runFileTransaction } from '../../src/shared/library/file-transaction';
import type { LibraryMutateFs } from '../../src/shared/library/fs';
import type { GameRef, IndexPatch, IndexedGame } from '../../src/shared/library/library-index';
import { MEDIA_TYPES } from '../../src/shared/library/media';
import type { OrphanGamelistEntry, OrphanMedia } from '../../src/shared/library/model';
import { fileNameOf, pathKey, samePath } from '../../src/shared/library/paths';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';
import { gamelistLock } from './gamelist-lock';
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
    return this.#enqueue(request.rootPath, () =>
      this.#run(request.rootPath, {
        kind: 'rename',
        system: request.system,
        romPath: request.romPath,
        newName: request.newName,
      }),
    );
  }

  move(request: MoveRomRequest): Promise<RomOperationOutcome> {
    return this.#enqueue(request.rootPath, () =>
      this.#run(request.rootPath, {
        kind: 'move',
        system: request.system,
        romPath: request.romPath,
        targetSystem: request.targetSystem,
      }),
    );
  }

  delete(request: DeleteRomRequest): Promise<RomOperationOutcome> {
    return this.#enqueue(request.rootPath, () =>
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
    return this.#enqueue(request.rootPath, () => this.#cleanup(request));
  }

  /**
   * This store's own queue keeps its transactions from sharing staging names;
   * inside it, the shared {@link gamelistLock} keeps the gamelist reads and
   * writes from interleaving with `GamelistStore`'s (H2) — held across the
   * whole operation, since the gamelist is read before the files move and
   * written after.
   */
  #enqueue<T>(rootPath: string, work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(() => gamelistLock.run(rootPath, work));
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
        await tx.writeText(write.path, write.text, write.backupPath);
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
    const knownMedia = new Map(index.orphans.media.map((entry) => [pathKey(entry.path), entry]));
    const candidateMedia = [...new Set((request.media ?? []).map(pathKey))]
      .map((key) => knownMedia.get(key))
      .filter((entry): entry is OrphanMedia => entry !== undefined);

    // Every entry of that name: `Zelda.gb` and `Zelda.gbc` can both be orphans, and
    // the index drops a name whole, so the file must too.
    const entryKey = (entry: { readonly system: string; readonly basename: string }): string =>
      `${entry.system}/${entry.basename}`.toLowerCase();
    const requested = new Set((request.gamelistEntries ?? []).map(entryKey));
    const candidateEntries = index.orphans.gamelistEntries.filter((entry) =>
      requested.has(entryKey(entry)),
    );

    if (candidateMedia.length === 0 && candidateEntries.length === 0) {
      return { removedMedia: 0, removedGamelistEntries: 0 };
    }

    const location = (await this.#settings.read()).gamelistLocation;
    const layout = await resolveLibraryLayout(this.#fs, rootPath);

    // M8: the orphan list is as old as the last scan. Each one is checked again
    // now — against the index as it stands and the ROM folder as it is — and one
    // a ROM has since claimed (an import, a file copied in) is left alone.
    const folders = new Map<string, readonly string[]>();
    const stillOrphaned = async (system: string, basename: string): Promise<boolean> => {
      const key = system.toLowerCase();
      let names = folders.get(key);
      if (names === undefined) {
        const listing = await this.#fs.readDirectory(
          systemLayout(this.#fs, layout, system).romPath,
        );
        names = listing.map((entry) => entry.name);
        folders.set(key, names);
      }
      return isStillOrphaned(index, system, basename, names);
    };
    const media: string[] = [];
    const claimed: string[] = [];
    for (const entry of candidateMedia) {
      ((await stillOrphaned(entry.system, entry.basename)) ? media : claimed).push(entry.path);
    }
    const entries: OrphanGamelistEntry[] = [];
    const claimedEntries: OrphanGamelistEntry[] = [];
    for (const entry of candidateEntries) {
      ((await stillOrphaned(entry.system, entry.basename)) ? entries : claimedEntries).push(entry);
    }
    if (claimed.length > 0 || claimedEntries.length > 0) {
      this.#logger.info('Left alone orphans a ROM has claimed since the last scan', {
        media: claimed.length,
        gamelistEntries: claimedEntries.length,
      });
    }

    const bySystem = new Map<string, GamelistRemoval[]>();
    for (const entry of entries) {
      const removals = bySystem.get(entry.system) ?? [];
      // By the `<path>` the entry itself holds, exactly: the basename fallback
      // is the one guess an orphan cleanup must never make.
      removals.push({ fileName: entry.path, exact: true });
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
        await tx.writeText(write.path, write.text, write.backupPath);
      }
    });

    this.#logger.info('Cleaned up orphans', {
      media: media.length,
      gamelistEntries: entries.length,
    });

    // The ones a ROM has claimed are not orphans any more either, so they leave
    // the list too; the next scan files them under their game.
    await this.#patch(rootPath, {
      removeOrphanMedia: [...media, ...claimed],
      removeOrphanGamelistEntries: [...entries, ...claimedEntries].map((entry) => ({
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
  ): Promise<{ path: string; text: string; backupPath: string }[]> {
    // Every gamelist the plans touch or carry an entry from, read once.
    const systems = new Set<string>();
    for (const plan of plans) {
      if (plan.writes.length > 0 || plan.removals.length > 0) {
        systems.add(plan.system);
        for (const write of plan.writes) {
          if (write.carryFrom !== undefined) {
            systems.add(write.carryFrom.system);
          }
        }
      }
    }
    const read = new Map<string, SystemGamelist>();
    for (const system of systems) {
      read.set(system, await readSystemGamelist(this.#fs, layout, system, { location }));
    }

    const rendered = renderGamelistPlans(plans, (system) => {
      const gamelist = read.get(system);
      if (gamelist === undefined) {
        throw fail('io', `The ${system} gamelist was not read before rendering it.`);
      }
      return gamelist;
    });
    const writes: { path: string; text: string; backupPath: string }[] = [];
    for (const gamelist of rendered) {
      writes.push({
        path: gamelist.path,
        text: gamelist.text,
        backupPath: await gamelistBackupPath(this.#fs, gamelist.path, gamelist.malformed),
      });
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
