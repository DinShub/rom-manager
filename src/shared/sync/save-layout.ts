import { labelFor } from '../launch/core-info';
import type { CoreInfo, CoreInfoIndex } from '../launch/core-info';
import { compareNames } from '../library/paths';

/**
 * The three joins, pinned (§23.2, task 27.3).
 *
 * A save crosses between the PC and the handheld only if **the directory**, **the
 * core folder** and **the ROM basename** all agree. Miss any one and Syncthing
 * does its job perfectly on two trees that never meet: no error, no warning, just
 * two save histories the user discovers a month later. That silence is why this
 * file exists and why it is pure — every rule here is a unit test rather than
 * something learned from a lost afternoon.
 *
 * muOS pins the layout in its shipped `retroarch.default.cfg` (§23.15), so the PC
 * is the side that has to match:
 *
 * ```
 * <shared>/file /<Core>/<ROM basename>.srm     ⟷  /run/muos/storage/save/file /<Core>/…
 * <shared>/state/<Core>/<ROM basename>.state   ⟷  /run/muos/storage/save/state/<Core>/…
 * ```
 *
 * **The core folder is the core's `corename`, not its `display_name`** — this is
 * the one place §23.2 was wrong, and it was wrong in the direction that fails
 * silently. Verified against RetroArch itself (2026-07-31, task 27.3): launched
 * with `--appendconfig` pointing `savefile_directory` at an empty folder, it
 * logged
 *
 * ```
 * [INFO] [Overrides]: Redirecting save file to ".../probe-saves/mGBA/Advance Wars (USA).srm".
 * ```
 *
 * and created `mGBA/` — `corename` from `mgba_libretro.info`, where
 * `display_name` reads "Nintendo - Game Boy Advance (mGBA)". The same run
 * confirmed the other half of §23.3: `--appendconfig` really does move both save
 * directories, so the PC's layout is the app's to choose.
 */

/** muOS's split under one `save/` parent (§23.4) — the PC mirrors both names. */
export const SAVE_FILE_DIRECTORY = 'file';
export const SAVE_STATE_DIRECTORY = 'state';

/** The default shared folder, beside the library it belongs to (§23.3). */
export const DEFAULT_SHARED_SAVES_DIRNAME = 'Saves';

/** Where the device keeps the same tree — the other end of the folder pair. */
export const MUOS_SAVE_ROOT = '/run/muos/storage/save';

/**
 * Suffixes RetroArch appends to the content's basename. Used **only** to strip a
 * file name back to the ROM it belongs to, never to decide whether a file is a
 * save: everything under the saves tree is one, and a core with a suffix nobody
 * listed here still joins through the fallback in `saveBasenameOf`.
 */
const SAVE_SUFFIXES = [
  '.srm',
  '.sav',
  '.rtc',
  '.eep',
  '.fla',
  '.mpk',
  '.mcr',
  '.dsv',
  '.bsv',
] as const;

/** `.state`, `.state1`…`.state9`, and `.state.auto` — muOS writes the last on every exit. */
const STATE_SUFFIX = /\.state\d*$/i;

/**
 * The two directories a launch writes to. Split out from {@link SaveDirs}
 * because an **adopted** setup has no shared root at all (task 27.12): a user
 * who configured Syncthing by hand typically shares `…/saves` and `…/states`
 * separately, and those two paths need not be siblings.
 */
export interface SaveDirPair {
  /** `savefile_directory` for a managed launch. */
  readonly saveDir: string;
  /** `savestate_directory` for a managed launch. */
  readonly stateDir: string;
}

export interface SaveDirs extends SaveDirPair {
  /** The shared folder itself — the one directory Syncthing is pointed at. */
  readonly root: string;
}

/**
 * The two directories a shared saves folder holds (§23.4). Forward slashes
 * throughout: these become RetroArch config values, where a backslash is an
 * escape character, and `toConfigPath` would convert them anyway.
 */
export function saveDirsFor(sharedRoot: string): SaveDirs {
  const root = trimTrailingSeparator(sharedRoot.replace(/\\/g, '/'));
  return {
    root,
    saveDir: `${root}/${SAVE_FILE_DIRECTORY}`,
    stateDir: `${root}/${SAVE_STATE_DIRECTORY}`,
  };
}

/** The default shared folder for a library — `<library>/Saves` (§23.3). */
export function defaultSharedSavesPath(libraryRoot: string): string {
  return `${trimTrailingSeparator(libraryRoot.replace(/\\/g, '/'))}/${DEFAULT_SHARED_SAVES_DIRNAME}`;
}

/**
 * The per-core subfolder `sort_savefiles_enable` produces — the core's own
 * library name, which the `.info` file records as `corename`.
 *
 * With no info file the buildbot basename is returned, which is a *guess*
 * (`mgba` where RetroArch will write `mGBA`). Callers that compare folders
 * against a card must ask `knowsCoreFolder` first and say "unknown" rather than
 * report a mismatch they cannot stand behind.
 */
export function coreFolderName(core: string, info?: CoreInfo | CoreInfoIndex): string {
  const trimmed = core.trim();
  const known = coreNameFrom(trimmed, info);
  return known ?? trimmed;
}

/** Whether `coreFolderName` read the folder rather than guessing it. */
export function knowsCoreFolder(core: string, info?: CoreInfo | CoreInfoIndex): boolean {
  return coreNameFrom(core.trim(), info) !== undefined;
}

/**
 * `corename` for a core, or `undefined`. Deliberately **not** `labelFor`, which
 * prefers `display_name` — that is the picker's label, and using it here would
 * name the folder "Nintendo - Game Boy Advance (mGBA)".
 */
function coreNameFrom(core: string, info?: CoreInfo | CoreInfoIndex): string | undefined {
  if (info === undefined || core === '') {
    return undefined;
  }
  const entry = isSingleInfo(info)
    ? info.core.toLowerCase() === core.toLowerCase()
      ? info
      : undefined
    : (info[core] ?? info[core.toLowerCase()]);
  const name = entry?.coreName?.trim();
  return name === undefined || name === '' ? undefined : name;
}

function isSingleInfo(info: CoreInfo | CoreInfoIndex): info is CoreInfo {
  return typeof (info as CoreInfo).core === 'string';
}

export interface SavePathInput {
  readonly sharedRoot: string;
  /** The buildbot basename, as everything else in the app speaks it (§21.5). */
  readonly core: string;
  /** The ROM's basename — the third join (§23.2). */
  readonly basename: string;
  readonly info?: CoreInfo | CoreInfoIndex;
}

export interface SavePaths {
  readonly coreFolder: string;
  /** True when the core folder was read from an `.info`, not guessed. */
  readonly predicted: boolean;
  readonly savePath: string;
  readonly statePath: string;
}

/**
 * The exact paths a managed launch will produce — predicted, without launching.
 * That is what makes §23.9's "has a save" answerable from the index and §23.2's
 * core-folder join checkable against a card in a reader.
 */
export function savePathsFor(input: SavePathInput): SavePaths {
  const dirs = saveDirsFor(input.sharedRoot);
  const coreFolder = coreFolderName(input.core, input.info);
  return {
    coreFolder,
    predicted: knowsCoreFolder(input.core, input.info),
    savePath: `${dirs.saveDir}/${coreFolder}/${input.basename}.srm`,
    statePath: `${dirs.stateDir}/${coreFolder}/${input.basename}.state`,
  };
}

/**
 * The ROM basename a save file belongs to.
 *
 * Only **recognised** suffixes are stripped, one layer at a time: a ROM called
 * `Mr. Do!` must not lose anything to a generic "drop the last extension", and
 * `Advance Wars (USA).state.auto` must come back as `Advance Wars (USA)` rather
 * than as a game nobody owns.
 */
export function saveBasenameOf(fileName: string): string {
  let name = fileName;
  // A savestate thumbnail (`savestate_thumbnail_enable`, on by default on muOS).
  if (name.toLowerCase().endsWith('.png')) {
    name = name.slice(0, -4);
  }
  // muOS's `savestate_auto_save` writes this on every exit (§23.5).
  if (name.toLowerCase().endsWith('.auto')) {
    name = name.slice(0, -5);
  }
  if (STATE_SUFFIX.test(name)) {
    return name.replace(STATE_SUFFIX, '');
  }
  const suffix = SAVE_SUFFIXES.find((candidate) => name.toLowerCase().endsWith(candidate));
  return suffix === undefined ? name : name.slice(0, -suffix.length);
}

/** What kind of file a save-tree entry is — they live in separate directories. */
export type SaveKind = 'save' | 'state';

/** One file the saves folder holds, as a logic-free listing reports it (§23.14). */
export interface SaveListingEntry {
  readonly kind: SaveKind;
  /** The `<Core>` folder it sat in; empty when the tree is not sorted by core. */
  readonly coreFolder: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  /**
   * Absolute path on disk.
   *
   * The join has never needed it; `findSaveConflicts` does. Pairing a
   * `.sync-conflict-…` copy with the file it is a copy of means having the
   * *original* in the same list, and the resolution dialog then offers to keep
   * one side and delete the other — which it cannot do to a file it cannot name.
   */
  readonly path: string;
}

/** A library game, as much of it as the join needs. */
export interface SaveJoinGame {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
  /** The core the app would launch it with; absent when none resolves. */
  readonly core?: string;
}

/** What one game's saves amount to — the details pane's block (§23.9). */
export interface GameSaves {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
  readonly saveCount: number;
  readonly stateCount: number;
  /** The newest mtime across both kinds — "last written 2 hours ago". */
  readonly lastWrittenMs?: number;
  readonly bytes: number;
  /** Core folders these files were found under — more than one is a split history. */
  readonly coreFolders: readonly string[];
}

/** A save whose basename matches no game in the library (§23.9). */
export interface OrphanSave {
  readonly kind: SaveKind;
  readonly coreFolder: string;
  readonly fileName: string;
  readonly basename: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/** §23.2's second join, caught before it splits a save history (§23.9). */
export interface CoreMismatch {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
  /** What the app would produce for this game — always known, or this is not reported. */
  readonly expected: string;
  /** The folder the save is actually under, i.e. what the other device used. */
  readonly found: string;
  readonly kind: SaveKind;
  readonly fileName: string;
}

export interface SaveJoin {
  readonly matched: readonly GameSaves[];
  readonly orphans: readonly OrphanSave[];
  readonly coreMismatches: readonly CoreMismatch[];
}

export interface JoinSavesOptions {
  /** `core → info`, so the expected folder is read rather than guessed. */
  readonly info?: CoreInfoIndex;
}

/**
 * Joins a saves listing to the library by ROM basename (§23.2's third join).
 *
 * Three outcomes, and the reason all three are *reported* rather than acted on is
 * §8.4's: a save is the user's data, an orphan is usually a renamed ROM, and a
 * core mismatch may be a deliberate choice on the other device. Nothing here
 * deletes, moves or rewrites anything.
 *
 * Matching is case-insensitive because Windows is, and because a card formatted
 * FAT32 or exFAT is too — the *device* is the case-sensitive one (§18.1), and it
 * is not what this join reads.
 */
export function joinSavesToLibrary(
  games: readonly SaveJoinGame[],
  listing: readonly SaveListingEntry[],
  options: JoinSavesOptions = {},
): SaveJoin {
  const byBasename = new Map<string, SaveJoinGame>();
  for (const game of games) {
    // First writer wins: two systems holding a same-named ROM is real (a game on
    // both the GBA and the SNES), and picking either is better than dropping the
    // save into the orphan list where it plainly does not belong.
    const key = game.basename.toLowerCase();
    if (!byBasename.has(key)) {
      byBasename.set(key, game);
    }
  }

  const accumulated = new Map<string, MutableGameSaves>();
  const orphans: OrphanSave[] = [];
  const coreMismatches: CoreMismatch[] = [];

  for (const entry of listing) {
    const basename = saveBasenameOf(entry.fileName);
    // Two keys, because the suffix list cannot be complete: a core with an
    // unlisted extension still joins on the whole file name.
    const game =
      byBasename.get(basename.toLowerCase()) ?? byBasename.get(entry.fileName.toLowerCase());
    if (game === undefined) {
      orphans.push({
        kind: entry.kind,
        coreFolder: entry.coreFolder,
        fileName: entry.fileName,
        basename,
        sizeBytes: entry.sizeBytes,
        mtimeMs: entry.mtimeMs,
      });
      continue;
    }

    const current = accumulated.get(game.romPath) ?? {
      system: game.system,
      basename: game.basename,
      romPath: game.romPath,
      saveCount: 0,
      stateCount: 0,
      bytes: 0,
      coreFolders: new Set<string>(),
    };
    if (entry.kind === 'save') {
      current.saveCount += 1;
    } else {
      current.stateCount += 1;
    }
    current.bytes += entry.sizeBytes;
    if (entry.coreFolder !== '') {
      current.coreFolders.add(entry.coreFolder);
    }
    current.lastWrittenMs =
      current.lastWrittenMs === undefined
        ? entry.mtimeMs
        : Math.max(current.lastWrittenMs, entry.mtimeMs);
    accumulated.set(game.romPath, current);

    // Only ever reported when the expectation is *read* rather than guessed:
    // telling someone their perfectly good `mGBA` folder is wrong because the
    // app had no `.info` file to hand would be a mismatch the app invented.
    if (game.core !== undefined && entry.coreFolder !== '') {
      const expected = coreFolderName(game.core, options.info);
      if (
        knowsCoreFolder(game.core, options.info) &&
        expected.toLowerCase() !== entry.coreFolder.toLowerCase()
      ) {
        coreMismatches.push({
          system: game.system,
          basename: game.basename,
          romPath: game.romPath,
          expected,
          found: entry.coreFolder,
          kind: entry.kind,
          fileName: entry.fileName,
        });
      }
    }
  }

  const matched = [...accumulated.values()]
    .map(
      (entry): GameSaves => ({
        system: entry.system,
        basename: entry.basename,
        romPath: entry.romPath,
        saveCount: entry.saveCount,
        stateCount: entry.stateCount,
        ...(entry.lastWrittenMs === undefined ? {} : { lastWrittenMs: entry.lastWrittenMs }),
        bytes: entry.bytes,
        coreFolders: [...entry.coreFolders].sort(compareNames),
      }),
    )
    .sort((a, b) => compareNames(a.system, b.system) || compareNames(a.basename, b.basename));

  orphans.sort((a, b) => compareNames(a.fileName, b.fileName));
  coreMismatches.sort(
    (a, b) => compareNames(a.system, b.system) || compareNames(a.basename, b.basename),
  );
  return { matched, orphans, coreMismatches };
}

interface MutableGameSaves {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
  saveCount: number;
  stateCount: number;
  lastWrittenMs?: number;
  bytes: number;
  readonly coreFolders: Set<string>;
}

/**
 * The details pane's one line (§23.9): *has a save · 3 savestates*. Kept here
 * beside the join so the phrasing and the counting cannot drift apart, and so a
 * game with nothing reads as nothing rather than as "0 saves".
 */
export function describeGameSaves(saves: GameSaves | undefined): string | undefined {
  if (saves === undefined || (saves.saveCount === 0 && saves.stateCount === 0)) {
    return undefined;
  }
  const parts: string[] = [];
  if (saves.saveCount > 0) {
    parts.push(saves.saveCount === 1 ? 'has a save' : `${saves.saveCount} save files`);
  }
  if (saves.stateCount > 0) {
    parts.push(`${saves.stateCount} savestate${saves.stateCount === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

/**
 * The sentence a core mismatch gets (§23.2's second join). It names both
 * folders, because the fix is a decision — align the app's core or leave the
 * device's alone — and neither is obviously right (Q32).
 */
export function describeCoreMismatch(mismatch: CoreMismatch): string {
  return (
    `${mismatch.basename}: this PC saves under "${mismatch.expected}", ` +
    `but "${mismatch.found}" is what is in the folder. Two cores means two save ` +
    `histories that never meet — pick one core on both devices.`
  );
}

/** The picker's label for a core, kept beside the folder name it is *not*. */
export function describeCoreFolder(core: string, info?: CoreInfo | CoreInfoIndex): string {
  const folder = coreFolderName(core, info);
  const label = labelFor(core, info);
  return label === folder ? folder : `${folder} — ${label}`;
}

function trimTrailingSeparator(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}
