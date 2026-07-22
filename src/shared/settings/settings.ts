import { DEFAULT_GAMELIST_LOCATION, normaliseGamelistLocation } from '../library/layout';
import type { GamelistLocation } from '../library/layout';
import { pathKey, samePath } from '../library/paths';

/**
 * Persisted user settings (§5.1) — `userData/settings.json`.
 *
 * Everything here is pure so the reducers are unit-testable; the main process
 * owns reading and writing the file. `normaliseSettings` is the only entry
 * point for on-disk data: a file that has been hand-edited into nonsense must
 * degrade to defaults, never crash the app.
 */

export const SETTINGS_SCHEMA_VERSION = 1;
export const MAX_RECENT_ROOTS = 8;
export const SETTINGS_FILE_NAME = 'settings.json';

export interface AppSettings {
  readonly schemaVersion: number;
  /** The library the app opens on start. Absent until one is chosen. */
  readonly libraryRoot?: string;
  /** Most-recently-opened first, capped at `MAX_RECENT_ROOTS`. */
  readonly recentRoots: readonly string[];
  /**
   * Watch the library folder and rescan when it changes behind the app's back
   * (§5.6, task 3.13). On by default; worth turning off on a network share,
   * where recursive watching is expensive or simply unsupported.
   */
  readonly watchLibrary: boolean;
  /** Where `gamelist.xml` files are read from and written to (§6, task 4.5). */
  readonly gamelistLocation: GamelistLocation;
}

export function defaultSettings(): AppSettings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    recentRoots: [],
    watchLibrary: true,
    gamelistLocation: DEFAULT_GAMELIST_LOCATION,
  };
}

/** Coerces anything at all into valid settings. */
export function normaliseSettings(value: unknown): AppSettings {
  if (typeof value !== 'object' || value === null) {
    return defaultSettings();
  }
  const raw = value as Record<string, unknown>;
  const libraryRoot = nonEmptyString(raw['libraryRoot']);
  const recentRoots = dedupePaths([
    ...(libraryRoot === undefined ? [] : [libraryRoot]),
    ...toStringArray(raw['recentRoots']),
  ]);

  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    ...(libraryRoot === undefined ? {} : { libraryRoot }),
    recentRoots,
    watchLibrary: raw['watchLibrary'] !== false,
    gamelistLocation: normaliseGamelistLocation(raw['gamelistLocation']),
  };
}

/** Points the app at a different gamelist folder (task 4.5). */
export function setGamelistLocation(
  settings: AppSettings,
  location: GamelistLocation,
): AppSettings {
  return { ...settings, gamelistLocation: normaliseGamelistLocation(location) };
}

/** Opening a library makes it current and moves it to the top of the list. */
export function rememberRoot(settings: AppSettings, rootPath: string): AppSettings {
  return {
    ...settings,
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    libraryRoot: rootPath,
    recentRoots: dedupePaths([rootPath, ...settings.recentRoots]),
  };
}

/**
 * Drops a root from the recents. If it was the current library, the app is
 * left with no library rather than silently opening a different one.
 */
export function forgetRoot(settings: AppSettings, rootPath: string): AppSettings {
  const recentRoots = settings.recentRoots.filter((recent) => !samePath(recent, rootPath));
  const keepCurrent =
    settings.libraryRoot !== undefined && !samePath(settings.libraryRoot, rootPath);

  return {
    ...settings,
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    ...(keepCurrent ? { libraryRoot: settings.libraryRoot } : { libraryRoot: undefined }),
    recentRoots,
  };
}

/** Case-insensitive (Windows) de-duplication, keeping the first spelling seen. */
function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const trimmed = path.trim();
    const key = pathKey(trimmed);
    if (trimmed === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
    if (result.length === MAX_RECENT_ROOTS) {
      break;
    }
  }
  return result;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
