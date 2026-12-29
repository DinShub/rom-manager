import type { LibraryFs } from './fs';
import {
  ESDE_GAMELISTS_DIRECTORY,
  ESDE_MEDIA_DIRECTORY,
  GAMELIST_FILE_NAME,
  LIBRARY_BIOS_DIRECTORY,
  LIBRARY_DATA_DIRECTORY,
  LIBRARY_GAMELISTS_DIRECTORY,
  LIBRARY_ROMS_DIRECTORY,
} from './model';
import { isAbsolutePath, samePath } from './paths';

/**
 * The on-disk contract expressed as paths (§2). Every consumer derives its
 * paths here, so the layout is described in exactly one place.
 */

export interface LibraryLayout {
  readonly rootPath: string;
  readonly romsPath: string;
  readonly dataPath: string;
  readonly gamelistsPath: string;
}

export interface SystemLayout {
  readonly romPath: string;
  readonly mediaPath: string;
  readonly gamelistPath: string;
}

/**
 * Where `gamelist.xml` files live (§6, task 4.5).
 *
 * `gamelists` is the true ES-DE location and the default. The other two are
 * where older EmulationStation forks put them, and are common enough in a real
 * library that pointing the app at them beats copying files around. `custom`
 * covers a gamelist folder kept outside the library entirely — a synced folder,
 * or one shared between two libraries.
 */
export type GamelistLocationMode = 'gamelists' | 'roms' | 'data' | 'custom';

export interface GamelistLocation {
  readonly mode: GamelistLocationMode;
  /** Only meaningful for `custom`: a folder holding `<system>/gamelist.xml`. */
  readonly path?: string;
}

export const GAMELIST_LOCATION_MODES = [
  'gamelists',
  'roms',
  'data',
  'custom',
] as const satisfies readonly GamelistLocationMode[];

export const DEFAULT_GAMELIST_LOCATION: GamelistLocation = { mode: 'gamelists' };

/**
 * Coerces anything at all into a location the path helpers below can use.
 *
 * It lives next to the type rather than in the settings module because it is
 * the type's own invariant: a `custom` mode with no absolute folder behind it
 * is not a location, and every path built from one would contain `undefined`.
 * Settings is only one of its callers — IPC input is another.
 */
export function normaliseGamelistLocation(value: unknown): GamelistLocation {
  if (typeof value !== 'object' || value === null) {
    return DEFAULT_GAMELIST_LOCATION;
  }
  const raw = value as Record<string, unknown>;
  const mode = (GAMELIST_LOCATION_MODES as readonly unknown[]).includes(raw['mode'])
    ? (raw['mode'] as GamelistLocationMode)
    : DEFAULT_GAMELIST_LOCATION.mode;
  if (mode !== 'custom') {
    return { mode };
  }

  const path = typeof raw['path'] === 'string' ? raw['path'].trim() : '';
  return path === '' || !isAbsolutePath(path) ? DEFAULT_GAMELIST_LOCATION : { mode, path };
}

/**
 * The BIOS folder to scan (§10.2, task 12.2): the configured `biosPath` when set,
 * otherwise `<root>/BIOS`. The setting is already normalised to an absolute path
 * (or absent) upstream, so a non-empty value is used as-is — it may sit outside
 * the library root, since one BIOS set is often shared across libraries.
 */
export function biosDirectoryFor(fs: LibraryFs, rootPath: string, biosPath?: string): string {
  return biosPath !== undefined && biosPath.trim() !== ''
    ? biosPath
    : fs.join(rootPath, LIBRARY_BIOS_DIRECTORY);
}

/** This app's own folder names, with no look at the disk — see {@link resolveLibraryLayout}. */
export function libraryLayout(fs: LibraryFs, rootPath: string): LibraryLayout {
  return {
    rootPath,
    romsPath: fs.join(rootPath, LIBRARY_ROMS_DIRECTORY),
    dataPath: fs.join(rootPath, LIBRARY_DATA_DIRECTORY),
    gamelistsPath: fs.join(rootPath, LIBRARY_GAMELISTS_DIRECTORY),
  };
}

/**
 * The layout a root actually uses: this app's `Data/` + `gamelists/`, or the
 * `ES-DE/` folder an ES-DE export (§9) writes, so an exported card opens as a
 * library with its artwork and metadata.
 *
 * The app's own folders win as soon as either holds anything. A PC library often
 * has an ES-DE install beside it, and switching such a library over would hide
 * the user's data and write into another program's folder. An unreadable folder
 * counts as holding something, for the same reason.
 */
export async function resolveLibraryLayout(
  fs: LibraryFs,
  rootPath: string,
): Promise<LibraryLayout> {
  const own = libraryLayout(fs, rootPath);
  const esde: LibraryLayout = {
    ...own,
    dataPath: fs.join(rootPath, ...ESDE_MEDIA_DIRECTORY.split('/')),
    gamelistsPath: fs.join(rootPath, ...ESDE_GAMELISTS_DIRECTORY.split('/')),
  };

  const present = await Promise.all(
    [esde.dataPath, esde.gamelistsPath].map(
      async (directory) => (await fs.stat(directory).catch(() => undefined))?.kind === 'directory',
    ),
  );
  if (!present.includes(true)) {
    return own;
  }
  const used = await Promise.all(
    [own.dataPath, own.gamelistsPath].map((directory) =>
      fs.readDirectory(directory).then(
        (entries) => entries.length > 0,
        () => true,
      ),
    ),
  );
  return used.includes(true) ? own : esde;
}

export function systemLayout(
  fs: LibraryFs,
  layout: LibraryLayout,
  key: string,
  location: GamelistLocation = DEFAULT_GAMELIST_LOCATION,
): SystemLayout {
  return {
    romPath: fs.join(layout.romsPath, key),
    mediaPath: fs.join(layout.dataPath, key),
    gamelistPath: gamelistPathFor(fs, layout, key, location),
  };
}

/** The folder holding one system's `gamelist.xml`, per the configured location. */
export function gamelistDirectoryFor(
  fs: LibraryFs,
  layout: LibraryLayout,
  key: string,
  location: GamelistLocation = DEFAULT_GAMELIST_LOCATION,
): string {
  // `normaliseGamelistLocation` has already turned an unusable `custom` into
  // the default, so every mode here has a folder it can name.
  switch (normaliseGamelistLocation(location).mode) {
    case 'roms':
      return fs.join(layout.romsPath, key);
    case 'data':
      return fs.join(layout.dataPath, key);
    case 'custom':
      return fs.join(location.path ?? layout.gamelistsPath, key);
    case 'gamelists':
      return fs.join(layout.gamelistsPath, key);
  }
}

export function gamelistPathFor(
  fs: LibraryFs,
  layout: LibraryLayout,
  key: string,
  location: GamelistLocation = DEFAULT_GAMELIST_LOCATION,
): string {
  return fs.join(gamelistDirectoryFor(fs, layout, key, location), GAMELIST_FILE_NAME);
}

export interface GamelistCandidate {
  readonly mode: GamelistLocationMode;
  readonly path: string;
  /** True for the one a write would go to; the rest are read-only fallbacks. */
  readonly configured: boolean;
}

/**
 * Every place a system's gamelist may be, in the order to try (§6, task 4.2).
 *
 * Older EmulationStation builds — and the sync tools people run alongside them
 * — leave `gamelist.xml` next to the ROMs or inside the media folder. Those
 * copies are read and imported, never moved: the file belongs to whatever wrote
 * it, and moving it would break the tool the user is still using.
 */
export function gamelistCandidates(
  fs: LibraryFs,
  layout: LibraryLayout,
  key: string,
  location: GamelistLocation = DEFAULT_GAMELIST_LOCATION,
): GamelistCandidate[] {
  const configured = gamelistPathFor(fs, layout, key, location);

  return [
    { mode: normaliseGamelistLocation(location).mode, path: configured, configured: true },
    // Derived rather than transcribed: where a mode puts its file is decided
    // in exactly one place, so a read sweep can never look somewhere a write
    // would no longer go.
    ...GAMELIST_LOCATION_MODES.filter((mode) => mode !== 'custom')
      .map((mode): GamelistCandidate => ({
        mode,
        path: gamelistPathFor(fs, layout, key, { mode }),
        configured: false,
      }))
      .filter((candidate) => !samePath(candidate.path, configured)),
  ];
}
