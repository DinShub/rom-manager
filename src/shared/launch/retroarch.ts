/**
 * Managed-RetroArch acquisition constants and URL/name builders (§11.2–§11.3,
 * tasks 13.3–13.4).
 *
 * Pure and Node-free: the buildbot URLs and the file names inside a RetroArch
 * install are decided here and unit-tested, so the main-process installer
 * (`electron/launch`) is left with only the download, the extraction and the
 * spawn. Nothing here fetches or writes — the app **downloads** RetroArch and its
 * cores from the official libretro buildbot at the user's initiative and
 * redistributes nothing (§11.7).
 *
 * Local paths are expressed as **name segments** rather than joined here, since
 * joining a real absolute path is `node:path`'s job in the main process; the
 * URLs are always POSIX, so those are built in full.
 */

/**
 * The pinned stable build the app fetches when the user has set no version
 * (§11.2). Which version to pin, and the update cadence, is deliberately left
 * open (Q9, §16.9) — a working emulator is never auto-updated from under the user.
 * Verified present on the buildbot as `stable/<version>/windows/x86_64/RetroArch.7z`.
 */
export const DEFAULT_RETROARCH_VERSION = '1.22.2';

/** The libretro buildbot, the one host RetroArch and cores are fetched from. */
export const LIBRETRO_BUILDBOT = 'https://buildbot.libretro.com';

/**
 * Individual cores are only published under the **nightly** tree, not per stable
 * version (a stable folder ships one bundled `RetroArch_cores.7z`, no separate
 * `<core>.dll.zip`). This is exactly where RetroArch's own online core updater
 * fetches from, and cores are decoupled from the frontend version, so a pinned
 * stable frontend with a nightly-latest core is the normal, working combination.
 */
export const LIBRETRO_CORES_BASE = `${LIBRETRO_BUILDBOT}/nightly/windows/x86_64/latest`;

/** The Windows x86-64 RetroArch archive is a `.7z` (LZMA) — needs the 7-Zip extractor (§11.2). */
export const RETROARCH_ARCHIVE_NAME = 'RetroArch.7z';

/** The executable inside a Windows RetroArch install. */
export const RETROARCH_EXE_NAME = 'retroarch.exe';

/** Sub-folder of a RetroArch install where libretro cores live. */
export const RETROARCH_CORES_DIRNAME = 'cores';

/** The app's override-config file, passed with `--appendconfig` (§11.4, task 13.5). */
export const OVERRIDE_CONFIG_NAME = 'rommanager.cfg';

/**
 * The folder name a freshly unpacked RetroArch is moved into its install folder
 * under (M23): the archive's own wrapper (`RetroArch-Win64`), or `RetroArch`
 * when it had none. If that name is taken — a broken earlier attempt, something
 * of the user's — the first free `name (2)`, `name (3)`…, compared without case
 * as Windows does, so nothing already there is merged into or overwritten.
 */
export function retroarchPlacementName(
  wrapper: string | undefined,
  existing: readonly string[],
): string {
  const base = wrapper === undefined || wrapper.trim() === '' ? 'RetroArch' : wrapper;
  const taken = new Set(existing.map((name) => name.toLowerCase()));
  let candidate = base;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
    candidate = `${base} (${n})`;
  }
  return candidate;
}

/**
 * Whether `core` is a buildbot core name and nothing more. It becomes a file
 * name, a URL segment and a staging folder that is later deleted recursively,
 * and it can arrive over IPC, so a separator or a leading dot is refused.
 */
export function isCoreName(core: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(core);
}

/** `mgba` → `mgba_libretro.dll` — the file a core download inflates to (§11.3). */
export function coreDllName(core: string): string {
  return `${core}_libretro.dll`;
}

/** `mgba` → `mgba_libretro.dll.zip` — the buildbot archive for one core. */
export function coreArchiveName(core: string): string {
  return `${coreDllName(core)}.zip`;
}

/**
 * The full RetroArch `.7z` URL for a pinned version (§11.2):
 * `https://buildbot.libretro.com/stable/<version>/windows/x86_64/RetroArch.7z`.
 */
export function retroarchArchiveUrl(version: string = DEFAULT_RETROARCH_VERSION): string {
  return `${stableBase(version)}/${RETROARCH_ARCHIVE_NAME}`;
}

/**
 * The full URL of one core's `.zip` (§11.3):
 * `…/nightly/windows/x86_64/latest/<core>_libretro.dll.zip`. Cores come from the
 * nightly tree regardless of the pinned frontend version (see {@link LIBRETRO_CORES_BASE}).
 */
export function coreDownloadUrl(core: string): string {
  return `${LIBRETRO_CORES_BASE}/${coreArchiveName(core)}`;
}

/** The Windows x86-64 stable base URL for a version. */
function stableBase(version: string): string {
  const wanted = version.trim();
  const pinned = /^\d+(\.\d+){1,3}$/.test(wanted) ? wanted : DEFAULT_RETROARCH_VERSION;
  return `${LIBRETRO_BUILDBOT}/stable/${pinned}/windows/x86_64`;
}
