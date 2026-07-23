import type { IpcError } from '../ipc/errors';
import type { GamelistRemoval, GamelistWrite } from './gamelist';
import { gameKey } from './library-index';
import type { GameRef, IndexedGame, LibraryIndex } from './library-index';
import { MEDIA_TYPES } from './media';
import type { MediaType } from './media';
import type { SystemEntry } from './model';
import { directoryOf, extensionOf, fileNameOf, pathKey } from './paths';
import { deriveScrapeState } from './scrape-state';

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
  readonly writes: readonly GamelistWrite[];
  readonly removals: readonly GamelistRemoval[];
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
  const { media, mediaMtimeMs } = remapMedia(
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
        writes: [{ fileName: newFileName, matchName: oldFileName, metadata: game.metadata }],
        removals: [],
      },
    ],
    removeGame: refOf(game),
    newGame,
    changes: [...changes, { role: 'gamelist', action: 'update', name: 'Gamelist entry' }],
    warnings: [],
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
  const { media, mediaMtimeMs } = remapMedia(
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

  return {
    kind: 'move',
    system: game.system,
    basename: game.basename,
    targetSystem: target.key,
    moves,
    deletes: [],
    gamelists: [
      { system: source.key, writes: [], removals: [{ fileName }] },
      { system: target.key, writes: [{ fileName, metadata: game.metadata }], removals: [] },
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

  if (request.deleteMedia) {
    for (const type of MEDIA_TYPES) {
      const path = game.media[type];
      if (path !== undefined) {
        deletes.push(path);
        changes.push({ role: 'media', action: 'delete', name: fileNameOf(path), mediaType: type });
      }
    }
  }

  const gamelists: SystemGamelistPlan[] = request.deleteGamelistEntry
    ? [{ system: game.system, writes: [], removals: [{ fileName: fileNameOf(game.romPath) }] }]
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
    warnings: [],
  };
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
