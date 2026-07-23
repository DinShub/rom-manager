import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';

import type {
  DirectoryEntry,
  FileKind,
  FileStat,
  LibraryMutateFs,
} from '../../src/shared/library/fs';
import { copyFileAtomic, writeFileAtomic } from '../fs-atomic';

/**
 * The real filesystem behind the scanner's `LibraryFs` port.
 *
 * A path that is not there is answered, not thrown: a library folder can be
 * deleted or a drive unplugged between two steps of a scan, and that must
 * degrade the entry rather than abort the run (§10 Resilience). Every other
 * failure — permissions, a busy file, a dead drive — propagates.
 */

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR']);

export const nodeLibraryFs: LibraryMutateFs = {
  join: (...segments) => path.join(...segments),

  readDirectory: async (directoryPath) => {
    let entries: Dirent[];
    try {
      entries = await readdir(directoryPath, { withFileTypes: true });
    } catch (cause) {
      if (isMissing(cause)) {
        return [];
      }
      throw cause;
    }
    return entries.map((entry): DirectoryEntry => ({ name: entry.name, kind: direntKind(entry) }));
  },

  stat: async (targetPath) => {
    try {
      return toFileStat(await stat(targetPath));
    } catch (cause) {
      if (isMissing(cause)) {
        return undefined;
      }
      throw cause;
    }
  },

  readTextFile: async (filePath) => {
    try {
      return await readFile(filePath, 'utf8');
    } catch (cause) {
      if (isMissing(cause)) {
        return undefined;
      }
      throw cause;
    }
  },

  ensureDirectory: async (directoryPath) => {
    await mkdir(directoryPath, { recursive: true });
  },

  // Temp sibling plus rename: the gamelist a user has spent an evening editing
  // must survive the app being killed halfway through saving it.
  writeTextFile: (filePath, contents) => writeFileAtomic(filePath, contents),

  // A rename is atomic on one volume; a ROM folder junctioned onto another
  // drive is not, so `EXDEV` falls back to copy-then-remove. Either way the
  // invariant `FileTransaction` relies on holds — on failure the source is
  // left intact and the destination does not appear.
  moveFile: async (fromPath, toPath) => {
    await mkdir(path.dirname(toPath), { recursive: true });
    try {
      await rename(fromPath, toPath);
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'EXDEV') {
        throw cause;
      }
      await copyFileAtomic(fromPath, toPath);
      try {
        await rm(fromPath);
      } catch (removeCause) {
        await rm(toPath, { force: true }).catch(() => undefined);
        throw removeCause;
      }
    }
  },

  // `force` so a file already gone is not an error — the staged-delete cleanup
  // and the port contract both depend on that.
  deleteFile: async (filePath) => {
    await rm(filePath, { force: true });
  },
};

function isMissing(cause: unknown): boolean {
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' && MISSING_CODES.has(code);
}

function direntKind(entry: Dirent): FileKind {
  if (entry.isDirectory()) {
    return 'directory';
  }
  if (entry.isFile()) {
    return 'file';
  }
  // Junctions and symlinks: only a `stat` can say what is on the other end.
  return entry.isSymbolicLink() ? 'symlink' : 'other';
}

function toFileStat(stats: Stats): FileStat {
  return {
    kind: stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other',
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  };
}
