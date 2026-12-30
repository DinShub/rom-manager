import type { IpcError } from '../ipc/errors';
import {
  applyGamelistChanges,
  detectGamelistStyle,
  emptyGamelistDocument,
  findGamelistGame,
  gamelistGames,
  gamelistPathValue,
  serializeGamelist,
} from './gamelist';
import type { GamelistRemoval, GamelistWrite } from './gamelist';
import { assertGamelistWritable } from './gamelist-io';
import type { SystemGamelist } from './gamelist-io';
import { basenameSiblings, gameKey } from './library-index';
import type { GameRef, IndexedGame, LibraryIndex } from './library-index';
import { MEDIA_TYPES } from './media';
import type { MediaType } from './media';
import type { SystemEntry } from './model';
import { directoryOf, extensionOf, fileNameOf, pathKey, stemOf } from './paths';
import { deriveScrapeState } from './scrape-state';
import type { XmlElement } from './xml';

/**
 * Planning ROM file operations (§8.4, tasks 8.2–8.5).
 *
 * Everything that decides *what* a rename, move, or delete does — which files
 * change, what the gamelist edit is, what the index becomes — is here, pure and
 * Node-free, so it is unit-testable and so the renderer can compute the very
 * same plan the main process will execute. That is what lets the confirmation
 * dialog list exactly the files about to change (task 8.5) without a round trip:
 * the plan it shows *is* the plan that runs.
 *
 * The plan does not touch the filesystem. Execution — moving the bytes with
 * rollback — is `FileTransaction`'s job (task 8.1); applying it and re-stating
 * the result is `RomFileStore`'s (task 8.8).
 */

export type RomOperationKind = 'rename' | 'move' | 'delete';

export interface RenameRomRequest {
  readonly kind: 'rename';
  readonly system: string;
  readonly romPath: string;
  /** The new file name without extension; the ROM's own extension is kept. */
  readonly newName: string;
}

export interface MoveRomRequest {
  readonly kind: 'move';
  readonly system: string;
  readonly romPath: string;
  readonly targetSystem: string;
}

export interface DeleteRomRequest {
  readonly kind: 'delete';
  readonly system: string;
  readonly romPath: string;
  /** Delete the game's media files too, not only the ROM. */
  readonly deleteMedia: boolean;
  /** Drop the game's `<game>` entry from `gamelist.xml`. */
  readonly deleteGamelistEntry: boolean;
}

export type RomOperationRequest = RenameRomRequest | MoveRomRequest | DeleteRomRequest;

/** One ROM or media file moved from `from` to `to`. */
export interface FileMove {
  readonly from: string;
  readonly to: string;
  readonly role: 'rom' | 'media';
  readonly mediaType?: MediaType;
}

/** Writes and removals for one system's `gamelist.xml`. */
export interface SystemGamelistPlan {
  readonly system: string;
  readonly writes: readonly PlannedGamelistWrite[];
  readonly removals: readonly GamelistRemoval[];
}

/**
 * A gamelist write as planned. `carryFrom` names the `<game>` whose unmanaged
 * fields the written entry should keep — a moved ROM's entry in the system it
 * left (M6). The plan cannot hold the element itself: it is computed from the
 * index alone, renderer and all, so the element is looked up when the plan is
 * rendered against the files ({@link renderGamelistPlans}).
 */
export interface PlannedGamelistWrite extends GamelistWrite {
  readonly carryFrom?: {
    readonly system: string;
    readonly fileName: string;
    /** Exact `<path>` only — another ROM in that system shares the basename. */
    readonly exact: boolean;
  };
}

/**
 * One line for the confirmation dialog (§8.4, task 8.5) — a file, and what is
 * about to happen to it. Structured rather than pre-formatted so the renderer
 * decides how to draw it and this stays testable.
 */
export interface PlannedChange {
  readonly role: 'rom' | 'media' | 'gamelist';
  readonly action: 'rename' | 'move' | 'delete' | 'update';
  /** File name for a ROM/media change; a short label for a gamelist change. */
  readonly name: string;
  /** The resulting file name, for a rename or move. */
  readonly newName?: string;
  readonly mediaType?: MediaType;
  /** The system a move lands in. */
  readonly toSystem?: string;
}

export interface RomOperationPlan {
  readonly kind: RomOperationKind;
  readonly system: string;
  readonly basename: string;
  readonly targetSystem?: string;
  readonly newBasename?: string;
  /** ROM + media moves, ROM first (order is immaterial — the whole set is atomic). */
  readonly moves: readonly FileMove[];
  /** ROM + optionally media files to delete. */
  readonly deletes: readonly string[];
  readonly gamelists: readonly SystemGamelistPlan[];
  /** The index entry to drop — the game as it was before the operation. */
  readonly removeGame: GameRef;
  /**
   * The resulting index entry for a rename or move, with the new paths. Its
   * mtimes are provisional — the store re-stats the moved files and overrides
   * them, since a cross-volume move rewrites them. Absent for a delete.
   */
  readonly newGame?: IndexedGame;
  /** Every file that changes, for the confirmation dialog (task 8.5). */
  readonly changes: readonly PlannedChange[];
  /** Things worth telling the user before they confirm — not hard errors. */
  readonly warnings: readonly string[];
}

/** Builds the plan for any ROM operation, or throws an `IpcError` if it cannot. */
export function planRomOperation(
  index: LibraryIndex,
  request: RomOperationRequest,
): RomOperationPlan {
  switch (request.kind) {
    case 'rename':
      return planRename(index, request);
    case 'move':
      return planMove(index, request);
    case 'delete':
      return planDelete(index, request);
  }
}

function planRename(index: LibraryIndex, request: RenameRomRequest): RomOperationPlan {
  const game = findGame(index, request.system, request.romPath);
  const extension = game.extension || extensionOf(game.romPath);
  const newBasename = cleanRomBaseName(request.newName, extension);
  if (newBasename === '') {
    throw fail('invalid-request', 'Enter a name for the ROM.');
  }

  const oldFileName = fileNameOf(game.romPath);
  const newFileName = `${newBasename}${extension}`;
  if (newFileName === oldFileName) {
    throw fail('invalid-request', 'That is already the ROM’s name.');
  }

  const separator = separatorOf(game.romPath);
  const newRomPath = join(separator, directoryOf(game.romPath), newFileName);
  assertNoSuchRom(
    index,
    game.system,
    newRomPath,
    game,
    `A ROM named “${newFileName}” already exists.`,
  );

  const moves: FileMove[] = [{ from: game.romPath, to: newRomPath, role: 'rom' }];
  const changes: PlannedChange[] = [
    { role: 'rom', action: 'rename', name: oldFileName, newName: newFileName },
  ];
  // M5: media is matched by basename, so a sibling with the same basename uses
  // the very same files. Renaming them would take the sibling's art with it.
  const siblings = basenameSiblings(index, game);
  const shared = siblings.length > 0;
  // A change of case alone still answers to the shared files, so it keeps them.
  const sameName = newBasename.toLowerCase() === game.basename.toLowerCase();
  const { media, mediaMtimeMs } = shared
    ? sameName
      ? { media: game.media, mediaMtimeMs: game.mediaMtimeMs }
      : { media: {}, mediaMtimeMs: {} }
    : remapMedia(
        game,
        (oldPath) => {
          const mediaFileName = `${newBasename}${extensionOf(oldPath)}`;
          const to = join(separator, directoryOf(oldPath), mediaFileName);
          return { to, fileName: mediaFileName };
        },
        moves,
        changes,
        'rename',
      );

  const newGame = withPaths(game, {
    basename: newBasename,
    romPath: newRomPath,
    media,
    mediaMtimeMs,
  });

  return {
    kind: 'rename',
    system: game.system,
    basename: game.basename,
    newBasename,
    moves,
    deletes: [],
    gamelists: [
      {
        system: game.system,
        writes: [
          {
            fileName: newFileName,
            matchName: oldFileName,
            metadata: game.metadata,
            ...(shared ? { exact: true } : {}),
          },
        ],
        removals: [],
      },
    ],
    removeGame: refOf(game),
    newGame,
    changes: [...changes, { role: 'gamelist', action: 'update', name: 'Gamelist entry' }],
    warnings: shared ? [sharedNameWarning(siblings, 'renamed')] : [],
  };
}

function planMove(index: LibraryIndex, request: MoveRomRequest): RomOperationPlan {
  const game = findGame(index, request.system, request.romPath);
  const source = findSystem(index, request.system);
  const target = findSystem(index, request.targetSystem);
  if (source.key.toLowerCase() === target.key.toLowerCase()) {
    throw fail('invalid-request', 'The ROM is already in that system.');
  }

  const fileName = fileNameOf(game.romPath);
  const separator = separatorOf(target.romPath);
  const newRomPath = join(separator, target.romPath, fileName);
  assertNoSuchRom(
    index,
    target.key,
    newRomPath,
    undefined,
    `${target.displayName} already has a ROM named “${fileName}”.`,
  );

  const moves: FileMove[] = [{ from: game.romPath, to: newRomPath, role: 'rom' }];
  const changes: PlannedChange[] = [
    { role: 'rom', action: 'move', name: fileName, toSystem: target.key },
  ];
  // M5: a sibling sharing the basename shares the media too, and leaves the
  // source gamelist's basename fallback a choice between two games; a game in
  // the target with this basename does the same to the target's.
  const siblings = basenameSiblings(index, game);
  const shared = siblings.length > 0;
  const targetShared = index.games[target.key]?.some(
    (other) => other.basename.toLowerCase() === game.basename.toLowerCase(),
  );
  const { media, mediaMtimeMs } = shared
    ? { media: {}, mediaMtimeMs: {} }
    : remapMedia(
        game,
        (oldPath, type) => {
          const mediaFileName = fileNameOf(oldPath);
          const to = join(separator, join(separator, target.mediaPath, type), mediaFileName);
          return { to, fileName: mediaFileName };
        },
        moves,
        changes,
        'move',
        target.key,
      );

  const newGame = withPaths(game, {
    system: target.key,
    romPath: newRomPath,
    media,
    mediaMtimeMs,
  });

  const warnings: string[] = [];
  if (!target.extensions.includes(game.extension || extensionOf(game.romPath))) {
    warnings.push(
      `${target.displayName} does not list “${game.extension || extensionOf(game.romPath)}” as a ROM extension, so a later rescan may not show this game there.`,
    );
  }
  if (shared) {
    warnings.push(sharedNameWarning(siblings, 'moved'));
  }

  return {
    kind: 'move',
    system: game.system,
    basename: game.basename,
    targetSystem: target.key,
    moves,
    deletes: [],
    gamelists: [
      {
        system: source.key,
        writes: [],
        removals: [{ fileName, ...(shared ? { exact: true } : {}) }],
      },
      {
        system: target.key,
        writes: [
          {
            fileName,
            metadata: game.metadata,
            ...(targetShared === true ? { exact: true } : {}),
            // M6: the entry arrives with everything it had, not only the
            // fields this app manages.
            carryFrom: { system: source.key, fileName, exact: shared },
          },
        ],
        removals: [],
      },
    ],
    removeGame: refOf(game),
    newGame,
    changes: [
      ...changes,
      { role: 'gamelist', action: 'move', name: 'Gamelist entry', toSystem: target.key },
    ],
    warnings,
  };
}

function planDelete(index: LibraryIndex, request: DeleteRomRequest): RomOperationPlan {
  const game = findGame(index, request.system, request.romPath);
  const deletes: string[] = [game.romPath];
  const changes: PlannedChange[] = [
    { role: 'rom', action: 'delete', name: fileNameOf(game.romPath) },
  ];

  // M5: with a sibling of the same basename still in the system, its media is
  // this game's media (same files) and the basename fallback could pick its
  // `<game>`. Delete `Game.zip` + media when only `./Game.7z` had an entry used
  // to take the 7z's entry and art with it.
  const siblings = basenameSiblings(index, game);
  const shared = siblings.length > 0;
  if (request.deleteMedia && !shared) {
    for (const type of MEDIA_TYPES) {
      const path = game.media[type];
      if (path !== undefined) {
        deletes.push(path);
        changes.push({ role: 'media', action: 'delete', name: fileNameOf(path), mediaType: type });
      }
    }
  }

  const gamelists: SystemGamelistPlan[] = request.deleteGamelistEntry
    ? [
        {
          system: game.system,
          writes: [],
          removals: [{ fileName: fileNameOf(game.romPath), ...(shared ? { exact: true } : {}) }],
        },
      ]
    : [];
  if (request.deleteGamelistEntry) {
    changes.push({ role: 'gamelist', action: 'delete', name: 'Gamelist entry' });
  }

  return {
    kind: 'delete',
    system: game.system,
    basename: game.basename,
    moves: [],
    deletes,
    gamelists,
    removeGame: refOf(game),
    changes,
    warnings:
      shared && (request.deleteMedia || request.deleteGamelistEntry)
        ? [sharedNameWarning(siblings, 'deleted')]
        : [],
  };
}

function sharedNameWarning(
  siblings: readonly IndexedGame[],
  action: 'renamed' | 'moved' | 'deleted',
): string {
  const names = siblings.map((sibling) => `“${fileNameOf(sibling.romPath)}”`).join(', ');
  return (
    `${names} shares this game’s name, and with it the same artwork, so the artwork ` +
    `stays where it is for ${siblings.length === 1 ? 'it' : 'them'}; only a gamelist ` +
    `entry written for this exact file is ${action === 'deleted' ? 'removed' : action}.`
  );
}

/** One system's gamelist, rendered from a plan and ready to write. */
export interface RenderedGamelist {
  readonly system: string;
  readonly path: string;
  readonly text: string;
  /** The file being replaced had to be recovered — its backup must not be the plain `.bak`. */
  readonly malformed: boolean;
}

/**
 * Turns each system's gamelist plan into the exact text to write (§6, §8.4).
 *
 * `read` answers with the system gamelists already read for this operation,
 * including any a write carries from. Refuses — before a single file moves — a
 * gamelist that could not be read or has no `<gameList>` (M12), since writing
 * over either would replace what it holds. A planned `carryFrom` is resolved
 * here, against the source file, into the element whose unmanaged fields the
 * write keeps (M6).
 */
export function renderGamelistPlans(
  plans: readonly SystemGamelistPlan[],
  read: (system: string) => SystemGamelist,
): RenderedGamelist[] {
  const rendered: RenderedGamelist[] = [];
  for (const plan of plans) {
    if (plan.writes.length === 0 && plan.removals.length === 0) {
      continue;
    }
    const existing = read(plan.system);
    assertGamelistWritable(existing);
    const writes = plan.writes.map(({ carryFrom, ...write }): GamelistWrite => {
      if (carryFrom === undefined) {
        return write;
      }
      const carry = carriedElement(read(carryFrom.system), carryFrom.fileName, carryFrom.exact);
      return carry === undefined ? write : { ...write, carry };
    });
    const text = serializeGamelist(
      applyGamelistChanges(existing.document ?? emptyGamelistDocument(), {
        writes,
        removals: plan.removals,
      }),
      detectGamelistStyle(existing.text),
    );
    rendered.push({
      system: plan.system,
      path: existing.path,
      text,
      malformed: existing.malformed,
    });
  }
  return rendered;
}

function carriedElement(
  source: SystemGamelist,
  fileName: string,
  exact: boolean,
): XmlElement | undefined {
  if (source.document === undefined) {
    return undefined;
  }
  const games = gamelistGames(source.document);
  if (!exact) {
    return findGamelistGame(games, fileName)?.element;
  }
  const wanted = pathKey(gamelistPathValue(fileName));
  return games.find((game) => pathKey(gamelistPathValue(game.entry.path)) === wanted)?.element;
}

/**
 * Whether an orphan the last scan reported is still one (M8): no ROM in its
 * system — in the index as it is now, or in the folder as it is now — has its
 * basename. The orphan list is only as fresh as the last scan, and an import
 * since then does not touch it; cleaning up on its word deleted the new
 * game's cover and `<game>`. Any name in the folder counts, folder games
 * included, because being wrong here deletes something.
 */
export function isStillOrphaned(
  index: LibraryIndex,
  system: string,
  basename: string,
  romFolderNames: readonly string[],
): boolean {
  const wanted = basename.toLowerCase();
  const indexed = Object.entries(index.games)
    .filter(([key]) => key.toLowerCase() === system.toLowerCase())
    .some(([, games]) => games.some((game) => game.basename.toLowerCase() === wanted));
  return !indexed && !romFolderNames.some((name) => stemOf(name).toLowerCase() === wanted);
}

/**
 * Remaps a game's media to new paths, appending a move and a change per file.
 * `resolve` returns where a media file goes and what it will be called there.
 */
function remapMedia(
  game: IndexedGame,
  resolve: (oldPath: string, type: MediaType) => { to: string; fileName: string },
  moves: FileMove[],
  changes: PlannedChange[],
  action: 'rename' | 'move',
  toSystem?: string,
): { media: IndexedGame['media']; mediaMtimeMs: IndexedGame['mediaMtimeMs'] } {
  const media: Record<string, string> = {};
  const mediaMtimeMs: Record<string, number> = {};
  for (const type of MEDIA_TYPES) {
    const from = game.media[type];
    if (from === undefined) {
      continue;
    }
    const { to, fileName } = resolve(from, type);
    media[type] = to;
    const mtime = game.mediaMtimeMs[type];
    if (mtime !== undefined) {
      mediaMtimeMs[type] = mtime;
    }
    moves.push({ from, to, role: 'media', mediaType: type });
    changes.push({
      role: 'media',
      action,
      name: fileNameOf(from),
      newName: action === 'rename' ? fileName : undefined,
      mediaType: type,
      ...(toSystem === undefined ? {} : { toSystem }),
    });
  }
  return {
    media: media as IndexedGame['media'],
    mediaMtimeMs: mediaMtimeMs as IndexedGame['mediaMtimeMs'],
  };
}

/** The resulting entry after a rename or move, with paths replaced. */
function withPaths(
  game: IndexedGame,
  patch: Partial<Pick<IndexedGame, 'system' | 'basename' | 'romPath' | 'media' | 'mediaMtimeMs'>>,
): IndexedGame {
  const media = patch.media ?? game.media;
  const next: IndexedGame = { ...game, ...patch };
  return { ...next, scrapeState: deriveScrapeState(next.metadata, media, game.scrapeState) };
}

function refOf(game: IndexedGame): GameRef {
  return { system: game.system, basename: game.basename, romPath: game.romPath };
}

function findGame(index: LibraryIndex, system: string, romPath: string): IndexedGame {
  const key = pathKey(romPath);
  const game = (index.games[system] ?? []).find((candidate) => gameKey(candidate) === key);
  if (game === undefined) {
    throw fail('not-found', `${romPath} is not in the library index; rescan before changing it.`);
  }
  return game;
}

function findSystem(index: LibraryIndex, key: string): SystemEntry {
  const system = index.systems.find(
    (candidate) => candidate.key.toLowerCase() === key.toLowerCase(),
  );
  if (system === undefined) {
    throw fail('not-found', `${key} is not a system in the library.`);
  }
  return system;
}

/** Rejects a destination a different game already occupies. */
function assertNoSuchRom(
  index: LibraryIndex,
  system: string,
  romPath: string,
  self: IndexedGame | undefined,
  message: string,
): void {
  const key = pathKey(romPath);
  const clash = (index.games[system] ?? []).some(
    (game) => gameKey(game) === key && (self === undefined || gameKey(game) !== gameKey(self)),
  );
  if (clash) {
    throw fail('invalid-request', message);
  }
}

/**
 * A ROM base name safe to write to disk: no path separators, none of the
 * characters Windows forbids in a name, no trailing dots or spaces, and not the
 * extension typed twice.
 */
export function cleanRomBaseName(input: string, extension: string): string {
  let name = input
    .trim()
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (extension !== '' && name.toLowerCase().endsWith(extension.toLowerCase())) {
    name = name
      .slice(0, name.length - extension.length)
      .replace(/[. ]+$/, '')
      .trim();
  }
  return name;
}

function separatorOf(path: string): string {
  return path.includes('\\') ? '\\' : '/';
}

function join(separator: string, base: string, segment: string): string {
  return base === '' ? segment : `${base}${separator}${segment}`;
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
