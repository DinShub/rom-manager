import { applyUpdatePatch, defaultUpdateSettings, normaliseUpdateSettings } from '../app/update';
import type { UpdateSettings, UpdateSettingsPatch } from '../app/update';
import {
  applyLaunchPatch,
  defaultLaunchSettings,
  normaliseLaunchSettings,
} from '../launch/launch-settings';
import type { LaunchSettings, LaunchSettingsPatch } from '../launch/launch-settings';
import { DEFAULT_GAMELIST_LOCATION, normaliseGamelistLocation } from '../library/layout';
import type { GamelistLocation } from '../library/layout';
import { isAbsolutePath, pathKey, samePath } from '../library/paths';
import { normaliseRegionChain } from '../scrape/region';
import { applySyncPatch, defaultSyncSettings, normaliseSyncSettings } from '../sync/sync-settings';
import type { SyncSettings, SyncSettingsPatch } from '../sync/sync-settings';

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
/**
 * The last copy of `settings.json` that parsed, refreshed on every clean load.
 *
 * The index has a rescan to fall back on; settings have nothing behind them but
 * this file, and `writeJsonAtomic`'s rename window is a real, if small, place
 * for a crash to land.
 */
export const SETTINGS_BACKUP_FILE_NAME = `${SETTINGS_FILE_NAME}.bak`;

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
  /**
   * A region preference spliced into every scrape's inferred chain (§7.3, task
   * 10.1). Empty by default — the filename's own tags and the USA/EN fallback
   * already decide well; this is for a user who always wants, say, European art.
   */
  readonly scraperRegionChain: readonly string[];
  /**
   * A folder to keep the thumbnail cache in, instead of `userData` (task 10.1,
   * open question Q3). Absent means the default; a `thumbnails` subfolder is used
   * inside whichever folder this names, so clearing the cache is always safe.
   */
  readonly thumbnailCacheDir?: string;
  /**
   * Where the BIOS collection lives (§10.2, task 12.2). Absent means the default
   * `<root>/BIOS`; an absolute folder overrides it, and may sit **outside** the
   * library root, since one BIOS set is commonly shared across several libraries.
   */
  readonly biosPath?: string;
  /**
   * How games are launched (§11.1, task 13.1): the default emulator kind, the
   * managed-RetroArch install, and per-system overrides. Edited through the
   * dedicated `launch:configure` seam rather than the scalar patch, since a
   * per-system override is a targeted change, not a whole-object replacement.
   */
  readonly launch: LaunchSettings;
  /**
   * Auto-update for the installed build (§20.3, task 20.3): the single
   * automatic-check switch, when it last checked, and a version the user
   * dismissed. No schema bump — an added block normalises to its defaults on an
   * older `settings.json`, exactly as `launch` did.
   */
  readonly updates: UpdateSettings;
  /**
   * Save syncing (§23.14, task 27.3): the shared saves folder, the Syncthing
   * folder id, and three switches. No schema bump — an added block normalises to
   * its defaults on an older `settings.json`, exactly as `launch` and `updates`
   * did. The API key is **not** here and never will be (§23.10).
   */
  readonly sync: SyncSettings;
}

/** The subset of settings the settings UI edits directly (task 10.1). */
export interface SettingsPatch {
  readonly watchLibrary?: boolean;
  readonly scraperRegionChain?: readonly string[];
  /** An empty string clears the override and returns to the default location. */
  readonly thumbnailCacheDir?: string;
  /** An empty string clears the override and returns to `<root>/BIOS` (§10.2). */
  readonly biosPath?: string;
  /** The §20 update block — the automatic-check switch, a dismissed version. */
  readonly updates?: UpdateSettingsPatch;
  /** The §23 sync block — the shared saves folder and its three switches. */
  readonly sync?: SyncSettingsPatch;
}

export function defaultSettings(): AppSettings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    recentRoots: [],
    watchLibrary: true,
    gamelistLocation: DEFAULT_GAMELIST_LOCATION,
    scraperRegionChain: [],
    launch: defaultLaunchSettings(),
    updates: defaultUpdateSettings(),
    sync: defaultSyncSettings(),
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

  const thumbnailCacheDir = absoluteDirectory(raw['thumbnailCacheDir']);
  const biosPath = absoluteDirectory(raw['biosPath']);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    ...(libraryRoot === undefined ? {} : { libraryRoot }),
    recentRoots,
    watchLibrary: raw['watchLibrary'] !== false,
    gamelistLocation: normaliseGamelistLocation(raw['gamelistLocation']),
    scraperRegionChain: normaliseRegionChain(raw['scraperRegionChain']),
    ...(thumbnailCacheDir === undefined ? {} : { thumbnailCacheDir }),
    ...(biosPath === undefined ? {} : { biosPath }),
    launch: normaliseLaunchSettings(raw['launch']),
    updates: normaliseUpdateSettings(raw['updates']),
    sync: normaliseSyncSettings(raw['sync']),
  };
}

/**
 * One candidate settings file, as the caller found it.
 *
 * `absent` and `error` are kept apart deliberately: a file that is not there is
 * a first run, and a file that would not *read* is a file that exists and is
 * holding the user's library roots hostage. Folding the two together is how a
 * locked or half-written settings.json came to look exactly like a fresh
 * install.
 */
export type SettingsSource =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly detail: string };

/** Why the settings on disk could not be used. */
export type SettingsLoadFailure =
  /** It exists but could not be read — a lock, a permissions change, bad media. */
  | 'unreadable'
  /** It read, but is not JSON the app can make settings out of. */
  | 'invalid'
  /** It is gone, though the app had settings before — a delete, an unmounted drive. */
  | 'missing';

export interface SettingsRecovery {
  readonly settings: AppSettings;
  /** Where the settings in hand actually came from. */
  readonly source: 'file' | 'backup' | 'defaults' | 'first-run';
  /** Absent on a clean load and on a genuine first run. */
  readonly failure?: SettingsLoadFailure;
  /** Developer-facing, for the log and the notice's `details`. */
  readonly detail?: string;
}

/**
 * Decides what to start from, given the settings file and its backup.
 *
 * Settings, unlike the library index, cannot be rebuilt by rescanning: the
 * library roots, the sync configuration and the pane widths exist nowhere else.
 * Falling back to defaults therefore is not a recovery, it is a loss that
 * happens to look like a first run — the app would show the onboarding screen
 * and the only trace would be one warn line in a log that rotates at 2 MB. So
 * the backup is tried first, and any fallback that is not a real first run is
 * something the user is told about.
 */
export function recoverSettings(file: SettingsSource, backup: SettingsSource): SettingsRecovery {
  if (file.kind === 'text') {
    const parsed = parseSettingsText(file.text);
    if (parsed !== undefined) {
      return { settings: parsed, source: 'file' };
    }
  }
  if (file.kind === 'absent' && backup.kind !== 'text') {
    // Nothing here and nothing behind it: a genuine first run, quietly.
    return { settings: defaultSettings(), source: 'first-run' };
  }

  const failure: SettingsLoadFailure =
    file.kind === 'error' ? 'unreadable' : file.kind === 'absent' ? 'missing' : 'invalid';
  const detail =
    file.kind === 'error'
      ? file.detail
      : file.kind === 'absent'
        ? 'settings.json is missing, but a backup is present.'
        : `settings.json is not valid JSON (${file.text.length} bytes).`;

  if (backup.kind === 'text') {
    const restored = parseSettingsText(backup.text);
    if (restored !== undefined) {
      return { settings: restored, source: 'backup', failure, detail };
    }
  }
  return { settings: defaultSettings(), source: 'defaults', failure, detail };
}

/** Settings from JSON text, or `undefined` when the text is not usable. */
export function parseSettingsText(text: string): AppSettings | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  // `normaliseSettings` coerces anything, including a JSON `null` or a bare
  // number, into defaults — which would make a mangled file indistinguishable
  // from an empty one. Only an object was ever really settings.
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? normaliseSettings(value)
    : undefined;
}

/** What to tell the user about a recovery. `undefined` when there is nothing to say. */
export function settingsRecoveryMessage(recovery: SettingsRecovery): string | undefined {
  if (recovery.source === 'file' || recovery.source === 'first-run') {
    return undefined;
  }
  const cause =
    recovery.failure === 'unreadable'
      ? 'Your settings file could not be read'
      : recovery.failure === 'missing'
        ? 'Your settings file had gone missing'
        : 'Your settings file was damaged';
  return recovery.source === 'backup'
    ? `${cause}, so ROM Manager restored the last good copy. Check that your library and sync settings are as you left them.`
    : `${cause} and there was no usable backup, so ROM Manager has started from defaults. Your library folders and sync settings will need setting up again.`;
}

/**
 * The name to move an unusable `settings.json` aside to before the first save
 * overwrites it, or `undefined` when there is nothing on disk worth keeping.
 *
 * A recovery from the backup or from defaults is held in memory, and the next
 * save used to write it straight over the file that would not load — which made
 * a passing lock, or a hand-edit with one stray comma, permanent. The file that
 * failed is the user's real configuration as far as anyone knows; it is kept,
 * renamed, and the app moves on. `missing` has nothing to keep.
 *
 * The stamp is filesystem-safe (no `:`), and sorts in time order.
 */
export function unusablePrimaryName(recovery: SettingsRecovery, now: Date): string | undefined {
  if (recovery.failure !== 'unreadable' && recovery.failure !== 'invalid') {
    return undefined;
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const kind = recovery.failure === 'unreadable' ? 'unreadable' : 'damaged';
  return `${SETTINGS_FILE_NAME}.${kind}-${stamp}`;
}

/** Points the app at a different gamelist folder (task 4.5). */
export function setGamelistLocation(
  settings: AppSettings,
  location: GamelistLocation,
): AppSettings {
  return { ...settings, gamelistLocation: normaliseGamelistLocation(location) };
}

/**
 * Applies a targeted launch-settings change (§11.1, task 13.1) — the default
 * emulator kind, the RetroArch folder, or a per-system override. One authority
 * for what a valid launch config is: `applyLaunchPatch` normalises, so an invalid
 * custom emulator (no executable) is dropped here rather than trusted because it
 * arrived over IPC.
 */
export function updateLaunchSettings(
  settings: AppSettings,
  patch: LaunchSettingsPatch,
): AppSettings {
  return { ...settings, launch: applyLaunchPatch(settings.launch, patch) };
}

/**
 * Applies a settings-page change and re-normalises (task 10.1). A single seam
 * for the scalar preferences, so the same validation that guards the on-disk
 * file guards a live edit — an unknown region code or a relative cache folder
 * is dropped here rather than trusted because it came over IPC.
 */
export function applySettingsPatch(settings: AppSettings, patch: SettingsPatch): AppSettings {
  return normaliseSettings({
    ...settings,
    ...(patch.watchLibrary === undefined ? {} : { watchLibrary: patch.watchLibrary }),
    ...(patch.scraperRegionChain === undefined
      ? {}
      : { scraperRegionChain: patch.scraperRegionChain }),
    // An explicit empty string is how the UI clears the override; anything that
    // is not a usable absolute folder falls back to the default all the same.
    ...(patch.thumbnailCacheDir === undefined
      ? {}
      : { thumbnailCacheDir: patch.thumbnailCacheDir }),
    ...(patch.biosPath === undefined ? {} : { biosPath: patch.biosPath }),
    // The update block is a nested object, so it merges through its own reducer
    // rather than being replaced wholesale by a partial patch (§20.3).
    ...(patch.updates === undefined
      ? {}
      : { updates: applyUpdatePatch(settings.updates, patch.updates) }),
    // Likewise nested, and likewise merged through its own reducer (§23.14) —
    // a patch that only flips `scanAfterPlay` must not drop the folder id.
    ...(patch.sync === undefined ? {} : { sync: applySyncPatch(settings.sync, patch.sync) }),
  });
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

/** An absolute folder path, or `undefined` for anything that is not one. */
function absoluteDirectory(value: unknown): string | undefined {
  const trimmed = nonEmptyString(value);
  return trimmed !== undefined && isAbsolutePath(trimmed) ? trimmed : undefined;
}
