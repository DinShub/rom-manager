/**
 * The scanner's whole view of the filesystem.
 *
 * Keeping it behind this port is what lets the scan pipeline live in
 * `src/shared` (Node-free, unit-testable against an in-memory tree) while the
 * real implementation stays in the Electron main process.
 *
 * Contract: a path that does not exist is a normal answer, not an error —
 * `readDirectory` returns `[]` and `stat`/`readTextFile` return `undefined`.
 * Anything else (permission denied, I/O failure) must throw.
 */

/**
 * A directory listing cannot tell what a symlink points at without a follow-up
 * `stat`, and ROM folders on another drive are commonly junctioned in, so the
 * ambiguity is modelled rather than guessed at.
 */
export type FileKind = 'file' | 'directory' | 'symlink' | 'other';

export function isFileLike(kind: FileKind): boolean {
  return kind === 'file' || kind === 'symlink';
}

export function isDirectoryLike(kind: FileKind): boolean {
  return kind === 'directory' || kind === 'symlink';
}

export interface DirectoryEntry {
  readonly name: string;
  readonly kind: FileKind;
}

export interface FileStat {
  readonly kind: FileKind;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface LibraryFs {
  /** Joins path segments using the platform separator. */
  join(...segments: string[]): string;
  readDirectory(directoryPath: string): Promise<readonly DirectoryEntry[]>;
  stat(targetPath: string): Promise<FileStat | undefined>;
  readTextFile(filePath: string): Promise<string | undefined>;
  /** `mkdir -p`. Resolves quietly when the directory already exists. */
  ensureDirectory(directoryPath: string): Promise<void>;
}

/**
 * The port for writing *text* files into the library — today, `gamelist.xml`
 * (task 4.3).
 *
 * Scanning is read-only by design, so writing is a separate capability rather
 * than another method every reader has to implement. Failure is a thrown error
 * here: unlike a missing file on the read side, a write that did not happen is
 * never a normal answer.
 *
 * Deliberately not a general file port. Downloading artwork (§7.4) writes
 * bytes, and renaming or deleting a ROM (§8.4) has to be transactional; both
 * need operations this cannot express, and both should widen it — or bring
 * their own port — when they arrive, rather than have it promise them now.
 */
export interface LibraryWriteFs extends LibraryFs {
  /**
   * Replaces a file's contents atomically — a temp sibling and a rename, so an
   * interrupted write leaves the previous version rather than half of the new
   * one (§10 Safety). Creates the file when it does not exist.
   */
  writeTextFile(filePath: string, contents: string): Promise<void>;
}

/**
 * The port for moving and deleting files, added for ROM file operations (§8.4).
 *
 * Renaming, moving, and deleting a ROM and its media has to be transactional —
 * all-or-nothing, rolled back on partial failure — which the write port above
 * could not express. `FileTransaction` builds that guarantee out of these two
 * primitives (staging a delete is a move to a sibling, undoable until commit),
 * so the transaction logic stays in `src/shared`, testable against an in-memory
 * tree, and only the primitives themselves need a real filesystem.
 *
 * Contract:
 * - `moveFile` either fully moves `fromPath` to `toPath` or throws with the
 *   source left intact — never both, even across volumes, where it degrades to
 *   a copy-then-delete. It replaces an existing destination.
 * - `deleteFile` removes a file; a path that is already gone is not an error.
 */
export interface LibraryMutateFs extends LibraryWriteFs {
  moveFile(fromPath: string, toPath: string): Promise<void>;
  deleteFile(filePath: string): Promise<void>;
}

/**
 * Runs `worker` over `items` with bounded concurrency, preserving order.
 *
 * A scan issues tens of thousands of `stat` calls; sequentially that is dead
 * time waiting on the disk, and unbounded it starves the event loop.
 *
 * **The first failure stops the hand-out.** This used to be a bare
 * `Promise.all` over the workers: it rejected on the first worker that threw,
 * while every sibling went on pulling items until the list ran out. A batch
 * scrape kept hashing, downloading and *writing* games after its task had been
 * reported failed — and, being over, could no longer be cancelled. Now no
 * worker takes another item once one has failed (or `signal` has aborted); the
 * ones already busy finish the item in hand, and only then does the call reject
 * with the first error, so a caller that sees the rejection knows the work has
 * stopped rather than merely that it has been told about it.
 */
export async function pooledMap<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const size = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  let failure: { readonly error: unknown } | undefined;

  const run = async (): Promise<void> => {
    while (failure === undefined) {
      const index = next++;
      if (index >= items.length) {
        return;
      }
      try {
        signal?.throwIfAborted();
        results[index] = await worker(items[index] as T, index);
      } catch (error) {
        failure ??= { error };
        return;
      }
    }
  };

  // `run` never rejects, so this waits for every worker to come to rest.
  await Promise.all(Array.from({ length: size }, run));
  if (failure !== undefined) {
    throw failure.error;
  }
  return results;
}
