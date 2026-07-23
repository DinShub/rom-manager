/**
 * Path string helpers that work on both separators without importing
 * `node:path` — everything under `src/shared` has to stay bundleable into the
 * renderer. Joining real paths is the filesystem port's job (`LibraryFs.join`);
 * this file only takes paths apart.
 */

const SEPARATORS = /[\\/]/;

/** Last segment of a path: `D:\Roms\gba\Golden Sun.gba` → `Golden Sun.gba`. */
export function fileNameOf(filePath: string): string {
  const trimmed = stripTrailingSeparators(filePath);
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

/**
 * Lower-cased extension including the dot, or `''` when there is none.
 * Matches `path.extname`: a leading dot is part of the name, not an extension.
 */
export function extensionOf(fileName: string): string {
  const name = fileNameOf(fileName);
  const index = name.lastIndexOf('.');
  return index <= 0 ? '' : name.slice(index).toLowerCase();
}

/** File name without its extension — the media/gamelist join key (§2.2). */
export function stemOf(fileName: string): string {
  const name = fileNameOf(fileName);
  const index = name.lastIndexOf('.');
  return index <= 0 ? name : name.slice(0, index);
}

/**
 * The parent directory of a path: `D:\Roms\gba\Golden Sun.gba` → `D:\Roms\gba`.
 * Returns `''` for a bare file name, matching what `join` would undo. Like the
 * rest of this file it only takes the path apart — a file operation joins real
 * paths through the filesystem port.
 */
export function directoryOf(filePath: string): string {
  const trimmed = stripTrailingSeparators(filePath);
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return index <= 0 ? '' : trimmed.slice(0, index);
}

/**
 * Comparison key for a path. Windows is the primary target and its filesystem
 * is case-insensitive, so two spellings of the same folder must not become two
 * recent entries or two systems.
 */
export function pathKey(filePath: string): string {
  return stripTrailingSeparators(filePath).replace(/\\/g, '/').toLowerCase();
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** True when the string looks like an absolute Windows or POSIX path. */
export function isAbsolutePath(filePath: string): boolean {
  return /^([a-zA-Z]:[\\/]|[\\/])/.test(filePath);
}

/**
 * Natural-ish name ordering: case-insensitive, digits compared as numbers so
 * `Mega Man 10` sorts after `Mega Man 9`.
 */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareNames(a: string, b: string): number {
  const result = collator.compare(a, b);
  // Stable tiebreak so equal-under-collation names keep a deterministic order.
  return result !== 0 ? result : a < b ? -1 : a > b ? 1 : 0;
}

function stripTrailingSeparators(filePath: string): string {
  let end = filePath.length;
  while (end > 1 && SEPARATORS.test(filePath[end - 1] ?? '')) {
    end--;
  }
  return filePath.slice(0, end);
}
