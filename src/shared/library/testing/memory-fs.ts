import type { DirectoryEntry, FileStat, LibraryMutateFs } from '../fs';
import { fileNameOf } from '../paths';

/**
 * An in-memory `LibraryFs`, used to drive the scan pipeline in tests.
 *
 * Paths use `/`, comparisons are case-insensitive (Windows is the primary
 * target and the real quirks the scanner has to survive are case quirks), and
 * every failure mode the port declares can be simulated: missing paths,
 * unreadable files, and files that vanish mid-scan.
 */

const DEFAULT_MTIME_MS = 1_700_000_000_000;

export interface MemoryFile {
  readonly content?: string;
  readonly size?: number;
  readonly mtimeMs?: number;
  /** Makes `readTextFile`/`stat` throw, standing in for a permissions error. */
  readonly unreadable?: boolean;
}

export class MemoryFs implements LibraryMutateFs {
  readonly #files = new Map<string, MemoryFile & { path: string }>();
  /** Lower-cased path → the path as it was written, so case is preserved. */
  readonly #directories = new Map<string, string>();
  /** Every call, in order — lets tests assert that work is not repeated. */
  readonly calls: string[] = [];

  addFile(path: string, file: MemoryFile = {}): this {
    const normalised = normalise(path);
    this.#files.set(key(normalised), { ...file, path: normalised });
    this.addDirectory(parentOf(normalised));
    return this;
  }

  addDirectory(path: string): this {
    let current = normalise(path);
    while (current !== '' && !this.#directories.has(key(current))) {
      this.#directories.set(key(current), current);
      current = parentOf(current);
    }
    return this;
  }

  removeFile(path: string): this {
    this.#files.delete(key(normalise(path)));
    return this;
  }

  join(...segments: string[]): string {
    return normalise(segments.filter((segment) => segment !== '').join('/'));
  }

  async readDirectory(directoryPath: string): Promise<readonly DirectoryEntry[]> {
    this.calls.push(`readDirectory ${directoryPath}`);
    const prefix = `${key(normalise(directoryPath))}/`;
    const names = new Map<string, DirectoryEntry>();

    for (const file of this.#files.values()) {
      const path = key(file.path);
      if (path.startsWith(prefix)) {
        const rest = file.path.slice(prefix.length);
        const [head] = rest.split('/');
        names.set(key(head ?? ''), {
          name: head ?? '',
          kind: rest.includes('/') ? 'directory' : 'file',
        });
      }
    }
    for (const [lowered, directory] of this.#directories) {
      if (lowered.startsWith(prefix)) {
        const rest = directory.slice(prefix.length);
        if (!rest.includes('/')) {
          names.set(key(rest), { name: rest, kind: 'directory' });
        }
      }
    }
    return [...names.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async stat(targetPath: string): Promise<FileStat | undefined> {
    this.calls.push(`stat ${targetPath}`);
    const normalised = key(normalise(targetPath));
    const file = this.#files.get(normalised);
    if (file !== undefined) {
      if (file.unreadable === true) {
        throw permissionDenied(targetPath);
      }
      return {
        kind: 'file',
        size: file.size ?? file.content?.length ?? 0,
        mtimeMs: file.mtimeMs ?? DEFAULT_MTIME_MS,
      };
    }
    if (this.#directories.has(normalised)) {
      return { kind: 'directory', size: 0, mtimeMs: DEFAULT_MTIME_MS };
    }
    return undefined;
  }

  async readTextFile(filePath: string): Promise<string | undefined> {
    this.calls.push(`readTextFile ${filePath}`);
    const file = this.#files.get(key(normalise(filePath)));
    if (file === undefined) {
      return undefined;
    }
    if (file.unreadable === true) {
      throw permissionDenied(filePath);
    }
    return file.content ?? '';
  }

  async ensureDirectory(directoryPath: string): Promise<void> {
    this.calls.push(`ensureDirectory ${directoryPath}`);
    this.addDirectory(directoryPath);
  }

  async writeTextFile(filePath: string, contents: string): Promise<void> {
    this.calls.push(`writeTextFile ${filePath}`);
    const existing = this.#files.get(key(normalise(filePath)));
    if (existing?.unreadable === true) {
      throw permissionDenied(filePath);
    }
    // A rewrite moves the file's mtime on, as a real one does — the index's
    // staleness checks are built on exactly that.
    this.addFile(filePath, {
      content: contents,
      size: contents.length,
      mtimeMs: (existing?.mtimeMs ?? DEFAULT_MTIME_MS) + 1_000,
    });
  }

  /**
   * Moves a file, creating the destination's directory. An unreadable source
   * throws — the lever a transaction test pulls to fail a step mid-way and
   * prove the earlier ones roll back.
   */
  async moveFile(fromPath: string, toPath: string): Promise<void> {
    this.calls.push(`moveFile ${fromPath} ${toPath}`);
    const fromKey = key(normalise(fromPath));
    const file = this.#files.get(fromKey);
    if (file === undefined) {
      throw notFound(fromPath);
    }
    if (file.unreadable === true) {
      throw permissionDenied(fromPath);
    }
    const to = normalise(toPath);
    this.#files.delete(fromKey);
    this.#files.set(key(to), { ...file, path: to });
    this.addDirectory(parentOf(to));
  }

  /** Removes a file; a path that is already gone is not an error. */
  async deleteFile(filePath: string): Promise<void> {
    this.calls.push(`deleteFile ${filePath}`);
    this.#files.delete(key(normalise(filePath)));
  }

  /** The contents of a file as the code under test left it. */
  contentOf(filePath: string): string | undefined {
    return this.#files.get(key(normalise(filePath)))?.content;
  }
}

function permissionDenied(path: string): Error {
  const error = new Error(`EACCES: permission denied, open '${path}'`) as Error & { code: string };
  error.code = 'EACCES';
  return error;
}

function notFound(path: string): Error {
  const error = new Error(`ENOENT: no such file, rename '${path}'`) as Error & { code: string };
  error.code = 'ENOENT';
  return error;
}

function normalise(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
}

function parentOf(path: string): string {
  const name = fileNameOf(path);
  return path.length > name.length ? path.slice(0, path.length - name.length - 1) : '';
}

function key(path: string): string {
  return path.toLowerCase();
}
