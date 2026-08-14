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

/**
 * Which half of a move a rule applies to.
 *
 * A move has two paths and the interesting failures are asymmetric: a rollback
 * that cannot put a file *back* is a different bug from one that could not move
 * it in the first place, and only `'from'`/`'to'` can tell them apart.
 */
export type MoveDirection = 'from' | 'to' | 'both';

/** What a {@link MemoryFs.failOn} rule breaks. Anything omitted still works. */
export interface FailureRule {
  readonly onMove?: MoveDirection;
  readonly onDelete?: boolean;
  readonly onStat?: boolean;
  readonly onRead?: boolean;
  readonly onWrite?: boolean;
  /**
   * Fail only the first `times` matching calls, then behave normally — the way
   * a transient lock does. Unlimited when omitted.
   */
  readonly times?: number;
}

interface ActiveRule extends FailureRule {
  readonly code: string;
  remaining: number;
}

export class MemoryFs implements LibraryMutateFs {
  readonly #files = new Map<string, MemoryFile & { path: string }>();
  /** Lower-cased path → the path as it was written, so case is preserved. */
  readonly #directories = new Map<string, string>();
  /** Lower-cased path → the injected failure that applies to it. */
  readonly #failures = new Map<string, ActiveRule>();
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

  /**
   * Makes operations on `path` throw a real-shaped `errno` error.
   *
   * `unreadable` covers the one case where a file is simply inaccessible, but
   * the failures that torn rollbacks actually turn on are narrower than that: a
   * `deleteFile` that throws EBUSY while the bytes are still there, a move that
   * fails in one direction only, a `stat` that throws EPERM instead of
   * answering "absent". None of those were constructible, so every rollback
   * path was proven only against a filesystem that never fails mid-rollback.
   *
   * ```ts
   * // The undo of `move(a, b)` cannot put the file back.
   * fs.failOn(b, 'EBUSY', { onMove: 'from' });
   * ```
   */
  failOn(path: string, code: string, rule: FailureRule = { onMove: 'both' }): this {
    this.#failures.set(key(normalise(path)), {
      ...rule,
      code,
      remaining: rule.times ?? Number.POSITIVE_INFINITY,
    });
    return this;
  }

  /** Lifts every injected failure — for a test that recovers and retries. */
  clearFailures(): this {
    this.#failures.clear();
    return this;
  }

  /** The rule covering `path`, if one is armed. */
  #ruleFor(path: string): ActiveRule | undefined {
    const rule = this.#failures.get(key(normalise(path)));
    return rule !== undefined && rule.remaining > 0 ? rule : undefined;
  }

  /** Throws if a rule breaks this operation on `path`, consuming one `times`. */
  #failIfArmed(path: string, operation: 'onDelete' | 'onStat' | 'onRead' | 'onWrite'): void {
    const rule = this.#ruleFor(path);
    if (rule?.[operation] !== true) {
      return;
    }
    rule.remaining--;
    throw errnoError(rule.code, SYSCALL_OF[operation], path);
  }

  /** As above for a move, where a rule may cover only one end of the pair. */
  #failIfMoveArmed(fromPath: string, toPath: string): void {
    for (const [path, direction] of [
      [fromPath, 'from'],
      [toPath, 'to'],
    ] as const) {
      const rule = this.#ruleFor(path);
      if (rule?.onMove === direction || rule?.onMove === 'both') {
        rule.remaining--;
        throw errnoError(rule.code, 'rename', fromPath, toPath);
      }
    }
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
    this.#failIfArmed(targetPath, 'onStat');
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
    this.#failIfArmed(filePath, 'onRead');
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
    this.#failIfArmed(filePath, 'onWrite');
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
    this.#failIfMoveArmed(fromPath, toPath);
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
    this.#failIfArmed(filePath, 'onDelete');
    this.#files.delete(key(normalise(filePath)));
  }

  /** The contents of a file as the code under test left it. */
  contentOf(filePath: string): string | undefined {
    return this.#files.get(key(normalise(filePath)))?.content;
  }

  /** Every path that still holds bytes — for asserting nothing was orphaned. */
  paths(): readonly string[] {
    return [...this.#files.values()].map((file) => file.path).sort();
  }
}

/** The syscall Node names in the message for each injectable operation. */
const SYSCALL_OF = {
  onDelete: 'unlink',
  onStat: 'stat',
  onRead: 'open',
  onWrite: 'open',
} as const;

/** What each errno means, so an injected error reads like a real one. */
const ERRNO_TEXT: Record<string, string> = {
  EACCES: 'permission denied',
  EBUSY: 'resource busy or locked',
  EPERM: 'operation not permitted',
  EXDEV: 'cross-device link not permitted',
  ENOENT: 'no such file or directory',
  EIO: 'i/o error',
  ENOSPC: 'no space left on device',
};

/**
 * An error shaped like Node's: a `code`, and a message in the same
 * `CODE: text, syscall 'path' -> 'other'` form. Code under test that
 * discriminates on `code` sees exactly what it would from `fs/promises`.
 */
function errnoError(code: string, syscall: string, path: string, other?: string): Error {
  const target = other === undefined ? `'${path}'` : `'${path}' -> '${other}'`;
  const error = new Error(
    `${code}: ${ERRNO_TEXT[code] ?? 'operation failed'}, ${syscall} ${target}`,
  ) as Error & { code: string; syscall: string; path: string };
  error.code = code;
  error.syscall = syscall;
  error.path = path;
  return error;
}

function permissionDenied(path: string): Error {
  return errnoError('EACCES', 'open', path);
}

function notFound(path: string): Error {
  return errnoError('ENOENT', 'rename', path);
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
