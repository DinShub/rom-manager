import {
  ESDE_MEDIA_DIRECTORY,
  LIBRARY_BIOS_DIRECTORY,
  LIBRARY_DATA_DIRECTORY,
  LIBRARY_ROMS_DIRECTORY,
} from '../library/model';
import { pathKey, samePath } from '../library/paths';

/**
 * Which folders the shell accepts as a library root, and how far the media
 * boundary reaches once one is open (M32, review 2026-12).
 *
 * `isInsideMediaRoot` is the only gate on the `rom-media://` handler,
 * `media:open-external` (which reaches `shell.openPath`) and `shell:reveal`.
 * Two handlers arm it — `library:open-root` and, at startup, `library:read-index`
 * — and they used to disagree: `open-root` took any folder that had a `Roms/`
 * subfolder, with no check that the user had ever chosen it, and accepted a
 * drive root; `read-index` refused drive roots outright. So a dedicated drive
 * (`E:\` holding `E:\Roms`) opened fine, and after a restart every tile was a
 * 403 and nothing was watched.
 *
 * One policy now serves both:
 *
 * - **A root must be one the user chose.** The open library, a remembered one,
 *   or the folder the native picker has just returned. Anything else is refused
 *   before it can arm anything, whatever is inside it.
 * - **A drive root is a legitimate library.** A disk given over to ROMs is a
 *   normal way to keep one. What made `C:\` dangerous was never the library — it
 *   was the media boundary then covering the whole disk. So for a volume root the
 *   boundary is scoped to the library's own folders (`Roms`, `Data`, the ES-DE media folder, `BIOS`),
 *   and an ordinary folder keeps the whole folder, exactly as before.
 *
 * Pure and Node-free (the testing boundary): paths are compared as strings, so
 * the caller resolves `..` and relative segments first — `path.resolve` in the
 * main process — and {@link isInsideScope} refuses a `..` it is still handed.
 */

/**
 * The folders a volume-root library serves from. The thumbnail cache is not
 * here: it is served by the source path it was made from, which is one of these.
 */
const VOLUME_ROOT_SCOPE = [
  LIBRARY_ROMS_DIRECTORY,
  LIBRARY_DATA_DIRECTORY,
  // An SD card holding an ES-DE export keeps its artwork here instead of `Data`.
  ESDE_MEDIA_DIRECTORY,
  LIBRARY_BIOS_DIRECTORY,
] as const;

/**
 * `C:\`, `D:/`, `/`, `\\server\share`, `\\?\C:\` — a root with nothing above it,
 * so a boundary drawn at it bounds nothing.
 */
export function isVolumeRoot(candidate: string): boolean {
  const normalised = candidate.trim().replace(/[\\/]+$/, '');
  if (normalised === '' || /^[A-Za-z]:$/.test(normalised)) {
    return true;
  }
  // `\\?\C:` and `\\.\C:` — the device-path spellings of a drive root.
  if (/^[\\/]{2}[?.][\\/][A-Za-z]:$/.test(normalised)) {
    return true;
  }
  // `\\server\share` and `\\?\UNC\server\share`: a share is a volume too.
  return (
    /^[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+$/.test(normalised) ||
    /^[\\/]{2}\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+$/i.test(normalised)
  );
}

/** The roots the app already knows: the open one and the remembered ones. */
export interface KnownRoots {
  readonly libraryRoot?: string;
  readonly recentRoots: readonly string[];
}

/**
 * The library root `requested` names, if the user has chosen it — otherwise
 * `undefined`, and nothing may be armed.
 *
 * "Chosen" is the open root, a remembered one, or one of `picked`: what the
 * native folder picker returned this session, which is how a new library
 * becomes known in the first place. Matching is `samePath`, so case and
 * trailing separators do not matter, and the *stored* spelling is returned so
 * everything downstream agrees on one form.
 */
export function admitLibraryRoot(
  requested: string,
  known: KnownRoots,
  picked: readonly string[] = [],
): string | undefined {
  const trimmed = requested.trim();
  if (trimmed === '') {
    return undefined;
  }
  const candidates = [
    ...(known.libraryRoot === undefined ? [] : [known.libraryRoot]),
    ...known.recentRoots,
    ...picked,
  ];
  return candidates.find((candidate) => candidate.trim() !== '' && samePath(candidate, trimmed));
}

/**
 * The folders media may be served from while `rootPath` is open: the whole
 * folder for an ordinary library, the library's own subfolders for a volume
 * root (see the module comment).
 */
export function mediaScopeFor(rootPath: string): readonly string[] {
  const root = rootPath.trim();
  if (root === '') {
    return [];
  }
  if (!isVolumeRoot(root)) {
    return [root];
  }
  return VOLUME_ROOT_SCOPE.map((folder) => childOf(root, folder));
}

/**
 * True when `candidate` is one of `scope` or inside one — the whole access rule.
 *
 * The separator check is what stops `D:/Library Backup` passing as a child of
 * `D:/Library`; `pathKey` has already folded case and separators. A `..`
 * segment is refused rather than trusted to have been resolved.
 */
export function isInsideScope(scope: readonly string[], candidate: string): boolean {
  if (/(^|[\\/])\.\.([\\/]|$)/.test(candidate)) {
    return false;
  }
  const key = pathKey(candidate);
  return scope.some((root) => {
    const rootKey = pathKey(root);
    if (rootKey === '' || isVolumeRoot(root)) {
      // Never a whole volume, however the scope was built.
      return false;
    }
    return key === rootKey || key.startsWith(`${rootKey}/`);
  });
}

/** `E:\` + `Roms` → `E:\Roms`, in the root's own separator. */
function childOf(root: string, name: string): string {
  const separator = root.includes('\\') || /^[A-Za-z]:/.test(root) ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${separator}${name.split('/').join(separator)}`;
}
