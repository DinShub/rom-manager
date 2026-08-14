import { isAbsolutePath } from '../library/paths';
import { defaultSharedSavesPath, saveDirsFor } from './save-layout';

/**
 * The persisted sync block (§23.14, task 27.3) — `settings.json`'s `sync`.
 *
 * Same shape as every other block (§20.5): a `default…`/`normalise…` pair, a
 * targeted patch, and a file hand-edited into nonsense degrading to defaults
 * rather than crashing the app. Added without a schema bump for the same reason
 * `launch` and `updates` were — an older `settings.json` simply normalises to
 * this block's defaults.
 *
 * What is deliberately **not** here: the API key. It is a credential, it is
 * re-read from Syncthing's own `config.xml` on demand so a rotated key needs no
 * user action, and only a *manual* endpoint override is ever stored — in the
 * encrypted credentials store beside the ScreenScraper account (§23.10). The
 * `manualEndpoint` below is the URL half of that override, which is not secret;
 * its key never touches this file.
 */

/** Short, lowercase, and retyped on a d-pad — so it is shown large (§23.4). */
export const DEFAULT_SAVES_FOLDER_ID = 'rommanager-saves';

export interface SyncSettings {
  /**
   * The shared saves folder, when the app created one: saves land in
   * `<shared>/file` and states in `<shared>/state`, muOS's own split (§23.4).
   *
   * **Absent means the app does not touch save directories at all** — see
   * {@link resolveSaveDirs}. `<library>/Saves` is what the *setup action*
   * proposes, not a default that applies to someone who never asked for save
   * syncing.
   */
  readonly sharedSavesPath?: string;
  /**
   * An adopted save folder that is **not** laid out as `<shared>/file` (task
   * 27.12). A user who set Syncthing up by hand typically has two folders —
   * `…/saves` and `…/states` — because that is the layout RetroArch produces and
   * the one the manual described. Adopting theirs is strictly better than asking
   * them to move: the folder is already shared, already accepted on the device,
   * and already full of their saves.
   *
   * Set as a pair with {@link stateDir}; either alone is ignored.
   */
  readonly saveDir?: string;
  readonly stateDir?: string;
  /**
   * Whether the adopted install sorts saves into per-core subfolders — its own
   * `sort_savefiles_enable`, recorded when the folders were adopted (§23.3).
   *
   * Only meaningful alongside {@link saveDir}. A folder this app created is
   * always sorted, because this app filled it; a folder taken over from the
   * user is laid out however *their* RetroArch left it, and a managed launch
   * has to agree. Turning sorting on for an install that had it off does not
   * lose a save, it makes every existing one invisible — RetroArch looks one
   * directory deeper — which the user reads as the app having eaten them.
   *
   * Absent on a setup adopted before this was recorded; see
   * {@link saveSortingFor} for what happens then.
   */
  readonly sortSavesByCore?: boolean;
  /** The Syncthing folder id this app created or adopted. */
  readonly folderId?: string;
  /** Device ids the user has paired, newest last. Display only — Syncthing owns the truth. */
  readonly deviceIds: readonly string[];
  /**
   * §23.7: savestates sync too, and are **opt-out**. Many users run the same
   * core on both ends and it works; refusing would be paternalistic about a case
   * that usually succeeds. Compiled to a `/state` ignore line when off.
   */
  readonly syncSavestates: boolean;
  /** §23.6's kick when a managed session ends — the highest value-per-line item. */
  readonly scanAfterPlay: boolean;
  /** §23.5's pre-launch check. Advisory always; it never blocks a launch (Q33). */
  readonly warnOnOutstanding: boolean;
  /** A hand-typed `http://host:port` when discovery cannot find the daemon (§23.10). */
  readonly manualEndpoint?: string;
}

export interface SyncSettingsPatch {
  /** An empty string clears it, so the app stops overriding save directories. */
  readonly sharedSavesPath?: string;
  /** Set as a pair; an empty string on either clears both. */
  readonly saveDir?: string;
  readonly stateDir?: string;
  readonly sortSavesByCore?: boolean;
  readonly folderId?: string;
  readonly deviceIds?: readonly string[];
  readonly syncSavestates?: boolean;
  readonly scanAfterPlay?: boolean;
  readonly warnOnOutstanding?: boolean;
  /** An empty string clears the manual endpoint and returns to discovery. */
  readonly manualEndpoint?: string;
}

export function defaultSyncSettings(): SyncSettings {
  return {
    deviceIds: [],
    syncSavestates: true,
    scanAfterPlay: true,
    warnOnOutstanding: true,
  };
}

/** Coerces anything at all into a valid sync block. */
export function normaliseSyncSettings(value: unknown): SyncSettings {
  if (typeof value !== 'object' || value === null) {
    return defaultSyncSettings();
  }
  const raw = value as Record<string, unknown>;
  const sharedSavesPath = absoluteDirectory(raw['sharedSavesPath']);
  const folderId = folderIdOf(raw['folderId']);
  const manualEndpoint = endpointUrl(raw['manualEndpoint']);
  // A half-set pair would put saves and states in unrelated places, so both or
  // neither — a partial write is dropped rather than half-honoured.
  const saveDir = absoluteDirectory(raw['saveDir']);
  const stateDir = absoluteDirectory(raw['stateDir']);
  const adopted = saveDir !== undefined && stateDir !== undefined;
  // Only meaningful for an adopted pair, and only when actually recorded — an
  // absent flag is not `false`, it is "this predates the record" (see
  // `saveSortingFor`), so it must survive normalisation as absent.
  const sortSavesByCore =
    typeof raw['sortSavesByCore'] === 'boolean' ? raw['sortSavesByCore'] : undefined;
  return {
    ...(sharedSavesPath === undefined ? {} : { sharedSavesPath }),
    ...(adopted ? { saveDir, stateDir } : {}),
    ...(adopted && sortSavesByCore !== undefined ? { sortSavesByCore } : {}),
    ...(folderId === undefined ? {} : { folderId }),
    deviceIds: dedupeDeviceIds(raw['deviceIds']),
    // Default-on throughout: only an explicit `false` turns one off, so a
    // settings file written before this block existed opts in.
    syncSavestates: raw['syncSavestates'] !== false,
    scanAfterPlay: raw['scanAfterPlay'] !== false,
    warnOnOutstanding: raw['warnOnOutstanding'] !== false,
    ...(manualEndpoint === undefined ? {} : { manualEndpoint }),
  };
}

/** Applies a targeted change and re-normalises (§20.5's pattern). */
export function applySyncPatch(settings: SyncSettings, patch: SyncSettingsPatch): SyncSettings {
  return normaliseSyncSettings({
    ...settings,
    ...(patch.sharedSavesPath === undefined ? {} : { sharedSavesPath: patch.sharedSavesPath }),
    ...(patch.saveDir === undefined ? {} : { saveDir: patch.saveDir }),
    ...(patch.stateDir === undefined ? {} : { stateDir: patch.stateDir }),
    ...(patch.sortSavesByCore === undefined ? {} : { sortSavesByCore: patch.sortSavesByCore }),
    ...(patch.folderId === undefined ? {} : { folderId: patch.folderId }),
    ...(patch.deviceIds === undefined ? {} : { deviceIds: patch.deviceIds }),
    ...(patch.syncSavestates === undefined ? {} : { syncSavestates: patch.syncSavestates }),
    ...(patch.scanAfterPlay === undefined ? {} : { scanAfterPlay: patch.scanAfterPlay }),
    ...(patch.warnOnOutstanding === undefined
      ? {}
      : { warnOnOutstanding: patch.warnOnOutstanding }),
    ...(patch.manualEndpoint === undefined ? {} : { manualEndpoint: patch.manualEndpoint }),
  });
}

/**
 * Where a managed launch should write saves — or **`undefined`, meaning leave
 * RetroArch's own directories alone** (task 27.12).
 *
 * That third answer is the important one, and it was missing. Phase 27 as first
 * built defaulted every library to `<library>/Saves` and pinned the sorting
 * flags, which quietly moved saves for anyone who had never asked for save
 * syncing — including, in the worst case, out of a folder they were already
 * synchronising by hand. RetroArch does not create a `savefile_directory` that
 * does not exist; it **silently falls back** to its own (verified, task 27.12),
 * which is why the old default appeared harmless right up until the app started
 * creating the folder.
 *
 * So the override is now a consequence of *configuring* save syncing, never a
 * default. Two configured shapes, and Q17's rule governs both: a path the user
 * chose is used exactly as typed, because it is one half of a folder pair
 * another program is synchronising.
 */
export function resolveSaveDirs(
  settings: SyncSettings,
  _libraryRoot?: string,
): { readonly saveDir: string; readonly stateDir: string } | undefined {
  if (settings.saveDir !== undefined && settings.stateDir !== undefined) {
    // An adopted pair — the user's own two folders, left where they are.
    return { saveDir: settings.saveDir, stateDir: settings.stateDir };
  }
  if (settings.sharedSavesPath !== undefined) {
    return saveDirsFor(settings.sharedSavesPath);
  }
  return undefined;
}

/** True once save syncing is configured, in either shape. */
export function isSyncConfigured(settings: SyncSettings): boolean {
  return resolveSaveDirs(settings) !== undefined;
}

/**
 * Whether a managed launch should pin `sort_savefiles_enable` **on** (§23.3).
 *
 * The override writes the save directories and this flag together, because the
 * two make one join: a save lives at `<saveDir>/<core>/<rom>.srm` when sorting
 * is on and `<saveDir>/<rom>.srm` when it is off, and getting it wrong points
 * RetroArch at a directory that does not hold the user's saves. Nothing is
 * deleted; the saves simply stop appearing, which is worse than an error
 * because it looks like the app lost them.
 *
 * Three answers, in order:
 *
 * - A folder **this app created** is sorted. It only ever contained saves this
 *   app's launches wrote, and they were written sorted.
 * - An **adopted** folder follows the record taken when it was adopted: those
 *   saves were laid out by the user's own RetroArch, and that layout does not
 *   change because a config key later does.
 * - An adopted folder with **no record** — configured before this was tracked —
 *   falls back to what the install says today, which is the same question asked
 *   a little later. RetroArch defaults sorting on, so an install that says
 *   nothing still answers `true`, and the behaviour is unchanged for everyone
 *   except the users this is for: the ones who turned it off.
 */
export function saveSortingFor(settings: SyncSettings, installSortsByCore?: boolean): boolean {
  if (!usesAdoptedFolders(settings)) {
    return true;
  }
  return settings.sortSavesByCore ?? installSortsByCore ?? true;
}

/**
 * The folder the **setup action** proposes when there is nothing to adopt:
 * `<library>/Saves`, beside the thing it belongs to, and travelling with a
 * library moved to another disk. A proposal, not a default (see above).
 */
export function proposedSavesPath(settings: SyncSettings, libraryRoot: string): string {
  return settings.sharedSavesPath ?? defaultSharedSavesPath(libraryRoot);
}

/** The folder id in use — the app's default until one is adopted or created. */
export function savesFolderId(settings: SyncSettings): string {
  return settings.folderId ?? DEFAULT_SAVES_FOLDER_ID;
}

/** True when the shared folder is the proposal rather than something the user chose. */
export function usesDefaultSavesPath(settings: SyncSettings): boolean {
  return settings.sharedSavesPath === undefined;
}

/** True when the configured folders are ones the app adopted, not ones it made. */
export function usesAdoptedFolders(settings: SyncSettings): boolean {
  return settings.saveDir !== undefined && settings.stateDir !== undefined;
}

function absoluteDirectory(value: unknown): string | undefined {
  const trimmed = nonEmptyString(value);
  return trimmed !== undefined && isAbsolutePath(trimmed) ? trimmed : undefined;
}

/**
 * A Syncthing folder id, as its own rules allow: it appears in paths and in the
 * REST API's query strings, so anything outside a conservative set is dropped
 * rather than escaped.
 */
function folderIdOf(value: unknown): string | undefined {
  const trimmed = nonEmptyString(value);
  if (trimmed === undefined || !/^[A-Za-z0-9._-]{1,64}$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/** `http://host:port`, normalised without a trailing slash; anything else dropped. */
function endpointUrl(value: unknown): string | undefined {
  const trimmed = nonEmptyString(value);
  if (trimmed === undefined) {
    return undefined;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }
    return `${url.protocol}//${url.host}`;
  } catch {
    return undefined;
  }
}

/**
 * Device ids, upper-cased and de-duplicated. Shape only — the dashes and the
 * check characters are `device-id.ts`'s business (§23.11), and this file must
 * not become a second, weaker validator of the same thing.
 */
function dedupeDeviceIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      continue;
    }
    const id = entry.trim().toUpperCase();
    if (id === '' || seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
