import { isAbsolutePath } from '../library/paths';
import { RETROARCH_CORES_DIRNAME } from './retroarch';

/**
 * Reading RetroArch's own configuration (§22.4, task 23.1) — **read-only**.
 *
 * The app has appended to `retroarch.cfg` since §11.4 and never read it, which
 * was safe but left §21 assuming a layout: cores live in `<root>/cores`. A user
 * who moved theirs has an install the inventory reads as **empty** and would
 * re-download into a folder RetroArch never looks in. One key fixes that, and it
 * is the reason this file exists — the `system_directory` half (§22.4, task
 * 23.2) is the smaller prize.
 *
 * Everything here is pure and Node-free: `electron/launch/retroarch-install.ts`
 * reads the file, this decides what its values mean. Nothing writes: the config
 * is the user's, and appending per launch (§11.4) has always been safe precisely
 * because the file itself is left alone. Playlists stay unread too (§21.7).
 */

/** The file, beside `retroarch.exe`. */
export const RETROARCH_CONFIG_NAME = 'retroarch.cfg';

/**
 * RetroArch's own token for "the folder RetroArch lives in", which is what a
 * stock Windows install actually writes: `libretro_directory = ":\cores"`.
 * Missing this would resolve a perfectly ordinary install to a nonsense path —
 * it is the single most important case in this file.
 */
const BASE_DIR_TOKEN = ':';

/**
 * The value RetroArch writes for "no explicit choice, work it out yourself"
 * (`rgui_browser_directory = "default"`). It is not a folder called *default*.
 */
const UNSET_VALUE = 'default';

/** Every `key = value` pair in the file, values already unquoted. */
export interface RetroArchConfig {
  readonly values: Readonly<Record<string, string>>;
}

/**
 * The flat `key = "value"` text both `retroarch.cfg` and `*.info` use: one pair
 * per line, `#` comments, blank lines, CRLF or LF, values usually quoted. A line
 * that does not parse is skipped rather than failing the file — a truncated
 * config (a machine that lost power mid-write) must still yield the keys that
 * did survive.
 */
export function parseKeyValueLines(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (typeof text !== 'string') {
    return values;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    // The **first** `=` splits: a value may contain more (a URL, a filter chain).
    const split = trimmed.indexOf('=');
    if (split <= 0) {
      continue;
    }
    const key = trimmed.slice(0, split).trim();
    if (key === '') {
      continue;
    }
    // Last wins, matching RetroArch: a key repeated later in the file overrides.
    values[key] = unquote(trimmed.slice(split + 1).trim());
  }
  return values;
}

export function parseRetroArchConfig(text: string): RetroArchConfig {
  return { values: parseKeyValueLines(text) };
}

/** A raw value, or `undefined` when absent, empty or RetroArch's `default`. */
export function configValue(config: RetroArchConfig | undefined, key: string): string | undefined {
  const raw = config?.values[key];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === '' || trimmed.toLowerCase() === UNSET_VALUE ? undefined : trimmed;
}

/**
 * A configured path as an absolute folder, resolved the way RetroArch resolves
 * it: `:` is the install root, an absolute path is itself, anything else hangs
 * off the install root. `undefined` when the key says nothing — the caller's
 * default then stands, which is what keeps a missing or mangled config from
 * changing any §21.2 verdict.
 *
 * `~` is treated as the install root too. A pure function cannot know a home
 * directory, and the alternative — resolving it to the literal string `~` — is
 * the one answer guaranteed to be wrong. Windows RetroArch does not emit it.
 */
export function resolveConfigPath(root: string, value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.toLowerCase() === UNSET_VALUE) {
    return undefined;
  }
  if (trimmed === BASE_DIR_TOKEN || trimmed === '~') {
    return root;
  }
  if (trimmed.startsWith(BASE_DIR_TOKEN) && isSeparator(trimmed[1])) {
    return joinFrom(root, trimmed.slice(2));
  }
  if (trimmed.startsWith('~') && isSeparator(trimmed[1])) {
    return joinFrom(root, trimmed.slice(2));
  }
  if (isAbsolutePath(trimmed)) {
    // Kept verbatim, forward slashes and all: `D:/Emulators Stuff/BIOS` is what
    // RetroArch writes and what the filesystem accepts.
    return /^[a-z]:[\\/]+$/i.test(trimmed)
      ? trimmed.slice(0, 3) // `C:` alone would be the drive's current folder
      : stripTrailing(trimmed);
  }
  return joinFrom(root, trimmed);
}

/**
 * Where this install's cores actually live (§22.4): the configured
 * `libretro_directory` when it says something, else `<root>/cores` — §21's
 * assumption, now a fallback rather than a rule.
 */
export function coresDirFor(root: string, config?: RetroArchConfig): string {
  return (
    resolveConfigPath(root, configValue(config, 'libretro_directory')) ??
    joinFrom(root, RETROARCH_CORES_DIRNAME)
  );
}

/**
 * Where this install's `*.info` files live (§22.2) — `libretro_info_path`, else
 * `<root>/info`. Used for **labels only**; the `CORE_TABLE` join is untouched.
 */
export function coreInfoDirFor(root: string, config?: RetroArchConfig): string {
  return (
    resolveConfigPath(root, configValue(config, 'libretro_info_path')) ?? joinFrom(root, 'info')
  );
}

/**
 * The BIOS folder RetroArch itself is pointed at (§22.4), or `undefined` when it
 * has none. Only ever **reported and offered** (§10.2 makes the library's BIOS
 * folder the user's decision), never adopted — and `--appendconfig` keeps
 * overriding it per launch either way (§11.4).
 */
export function systemDirFor(root: string, config?: RetroArchConfig): string | undefined {
  return resolveConfigPath(root, configValue(config, 'system_directory'));
}

/**
 * Where this install writes saves and savestates **today** (§23.3, task 27.12),
 * with the `:` install-root token resolved, or `undefined` when it says nothing.
 *
 * This is the number that decides whether save syncing has anything to adopt.
 * RetroArch's stock Windows config writes `savefile_directory = ":\saves"`, so
 * an install left alone still has a real answer here — and if the user already
 * synchronises that folder, moving their saves out of it would be the worst
 * thing this app could do to them.
 */
export function saveDirFor(root: string, config?: RetroArchConfig): string | undefined {
  return resolveConfigPath(root, configValue(config, 'savefile_directory'));
}

export function stateDirFor(root: string, config?: RetroArchConfig): string | undefined {
  return resolveConfigPath(root, configValue(config, 'savestate_directory'));
}

/**
 * Whether this install already sorts saves into per-core subfolders — §23.2's
 * first join, as the user's own config already answers it.
 *
 * RetroArch's default is **on**, so an absent key reads as on. Getting this
 * backwards matters: turning sorting on for an install that had it off would
 * make every existing flat save invisible, because RetroArch would then look
 * one directory deeper.
 */
export function sortsSavesByCore(config?: RetroArchConfig): boolean {
  return configValue(config, 'sort_savefiles_enable') !== 'false';
}

/** True when RetroArch's own BIOS folder is already the one the library uses. */
export function sameSystemDir(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) {
    return false;
  }
  return normaliseForCompare(a) === normaliseForCompare(b);
}

function normaliseForCompare(value: string): string {
  return stripTrailing(value).replace(/\\/g, '/').toLowerCase();
}

function isSeparator(character: string | undefined): boolean {
  return character === '\\' || character === '/';
}

function stripTrailing(value: string): string {
  return value.length > 1 ? value.replace(/[\\/]+$/, '') : value;
}

/**
 * Joins a configured fragment onto the install root. Local rather than in
 * `paths.ts`, which deliberately only takes paths apart — and the separator is
 * taken from the root so the result reads like the rest of the install's paths.
 * Node normalises either way when it finally touches the disk.
 */
function joinFrom(base: string, rest: string): string {
  const separator = base.includes('\\') || !base.includes('/') ? '\\' : '/';
  const left = stripTrailing(base);
  const right = stripTrailing(rest.replace(/^[\\/]+/, ''));
  return right === '' ? left : `${left}${separator}${right}`;
}

/**
 * RetroArch quotes its values; a bare one is taken as written.
 *
 * A quoted value is the text up to the **next** `"`, verbatim — RetroArch's own
 * parser (`config_file_extract_value` in libretro-common) has no escape
 * sequences at all. Treating `\\` as one would turn the UNC path
 * `"\\NAS\retro\cores"` into `\NAS\retro\cores`, which Windows resolves against
 * the current drive: cores installed where RetroArch never looks. An unclosed
 * quote (a truncated line) keeps the rest of the line, as RetroArch does.
 */
function unquote(value: string): string {
  if (!value.startsWith('"')) {
    return value;
  }
  const close = value.indexOf('"', 1);
  return close === -1 ? value.slice(1) : value.slice(1, close);
}
