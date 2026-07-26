/**
 * 7-Zip / bsdtar command-line argument building (§8.5.2, §16.8).
 *
 * Pure and Node-free so the argv is unit-tested; the subprocess spawn and the
 * executable resolution live in `electron/archive`. Shared by managed RetroArch's
 * `.7z` extraction (task 13.3) and, later, ROM import's archive handling (task
 * 14.1). Nothing is quoted here — the args are passed to `spawn` as an array, so
 * a path with spaces is one argument with no shell escaping.
 */

/**
 * Extract an archive with full paths into `destDir` (7-Zip console). `-o` takes
 * the folder with **no space** (a 7-Zip quirk); `-y` assumes yes to prompts;
 * `-bso0 -bsp0` silence the stdout stream and the progress bar so the child's
 * output stays parseable.
 */
export function sevenZipExtractArgs(archivePath: string, destDir: string): string[] {
  return ['x', archivePath, `-o${destDir}`, '-y', '-bso0', '-bsp0'];
}

/** A technical listing of an archive's entries (`-slt`) — parsed by ROM import (14.1). */
export function sevenZipListArgs(archivePath: string): string[] {
  return ['l', '-slt', archivePath];
}

/**
 * The bsdtar (Windows `tar.exe`, libarchive) fallback for a `.7z` (§16.8): it can
 * read LZMA/LZMA2 7-Zip archives, so a machine without a 7-Zip console can still
 * unpack RetroArch's build. Extraction lands in the current directory (no `-C`):
 * Windows bsdtar mishandles a drive-letter path in both `-f` and `-C` as an rsh
 * `host:path`, so the caller runs it from the destination and passes the archive
 * as a colon-free relative path (see `electron/archive/seven-zip.ts`).
 */
export function tarExtractArgs(archivePath: string): string[] {
  return ['-x', '-f', archivePath];
}
