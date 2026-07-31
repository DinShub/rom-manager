import { isAbsolutePath } from '../library/paths';
import { defaultSharedSavesPath } from './save-layout';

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
   * The shared saves folder. Absent means `<library>/Saves` (§23.3) — a
   * user-visible folder beside the thing it belongs to, never `userData`, which
   * portable mode relocates and another program must not have to follow.
   */
  readonly sharedSavesPath?: string;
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
  /** An empty string clears the override and returns to `<library>/Saves`. */
  readonly sharedSavesPath?: string;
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
  return {
    ...(sharedSavesPath === undefined ? {} : { sharedSavesPath }),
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
    ...(patch.folderId === undefined ? {} : { folderId: patch.folderId }),
    ...(patch.deviceIds === undefined ? {} : { deviceIds: patch.deviceIds }),
    ...(patch.syncSavestates === undefined ? {} : { syncSavestates: patch.syncSavestates }),
    ...(patch.scanAfterPlay === undefined ? {} : { scanAfterPlay: patch.scanAfterPlay }),
    ...(patch.warnOnOutstanding === undefined ? {} : { warnOnOutstanding: patch.warnOnOutstanding }),
    ...(patch.manualEndpoint === undefined ? {} : { manualEndpoint: patch.manualEndpoint }),
  });
}

/**
 * Where saves actually go for a library: the user's folder if they set one,
 * `<library>/Saves` otherwise.
 *
 * A user-set path is **absolute and left exactly as typed** — Q17's rule, which
 * matters more here than anywhere else: this path is one half of a folder pair
 * another program is synchronising, so rewriting it behind the user's back
 * would silently re-point a live sync.
 */
export function sharedSavesPathFor(settings: SyncSettings, libraryRoot: string): string {
  return settings.sharedSavesPath ?? defaultSharedSavesPath(libraryRoot);
}

/** The folder id in use — the app's default until one is adopted or created. */
export function savesFolderId(settings: SyncSettings): string {
  return settings.folderId ?? DEFAULT_SAVES_FOLDER_ID;
}

/** True when the shared folder is the default rather than something the user chose. */
export function usesDefaultSavesPath(settings: SyncSettings): boolean {
  return settings.sharedSavesPath === undefined;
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
