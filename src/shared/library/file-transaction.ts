import { isFileLike, type LibraryMutateFs } from './fs';
import { directoryOf, fileNameOf } from './paths';

/**
 * The transactional file-operation primitive (§8.4, task 8.1).
 *
 * A rename, move, or delete touches several files — the ROM, its media, one or
 * two `gamelist.xml` files — and §8 requires the whole set to be all-or-nothing:
 * on a partial failure, everything already done is undone and the operation
 * reports precisely what happened. This builds that out of the two filesystem
 * primitives on `LibraryMutateFs`, so the guarantee is proven against an
 * in-memory tree rather than only observed against a real disk.
 *
 * Each step records how to reverse itself the moment it succeeds:
 *
 * - **move** is undone by moving back. A move that would *replace* a file
 *   stages that file aside first, so the thing it clobbered is restorable too —
 *   without that, a later failure returned the moved file and left the replaced
 *   one simply gone.
 * - **delete** is *staged* — the file is moved to a sibling temp name, undoable
 *   until the transaction commits, at which point the temp is unlinked. Nothing
 *   is truly removed until every step has succeeded.
 * - **write** captures the previous bytes and restores them on undo (or removes
 *   the file if it did not exist before).
 *
 * A `stat` that *throws* is never read as "nothing there". On Windows a locked
 * file answers EBUSY or EPERM, and treating that as absence is how a
 * transaction comes to report success having quietly done nothing (or having
 * overwritten something it never saw). Absence is `undefined`; an error is an
 * error, and it fails the transaction so the caller is told.
 *
 * The whole thing is serialised by its caller (`RomFileStore`'s queue), so two
 * transactions never share a staging name or race the same file.
 */
export class FileTransaction {
  readonly #fs: LibraryMutateFs;
  /** Reversals for completed steps, run last-in-first-out on rollback. */
  readonly #undo: Array<() => Promise<void>> = [];
  /** Deferred removals of staged files, run only once every step succeeds. */
  readonly #cleanup: Array<() => Promise<void>> = [];
  #tempCounter = 0;
  #moved = 0;
  #deleted = 0;
  #written = 0;

  constructor(fs: LibraryMutateFs) {
    this.#fs = fs;
  }

  /**
   * Moves a file, remembering how to move it back — and, when the destination
   * is occupied, how to put *that* file back too.
   */
  async move(from: string, to: string): Promise<void> {
    await this.#stashExisting(to);
    await this.#fs.moveFile(from, to);
    this.#moved++;
    this.#undo.push(this.#restore(to, from));
  }

  /**
   * Stages a delete: the file is renamed aside, reversible until {@link commit}
   * removes it for good. A file that is already gone is nothing to do, so a
   * delete stays idempotent — a cover removed from Explorer does not fail the
   * removal of the game it belonged to. A file that cannot be *stat*ed is a
   * different matter and throws: see the class docblock.
   */
  async stageDelete(path: string): Promise<void> {
    const stats = await this.#fs.stat(path);
    if (stats === undefined || !isFileLike(stats.kind)) {
      return;
    }
    const temporary = this.#temporaryPath(path);
    await this.#fs.moveFile(path, temporary);
    this.#deleted++;
    this.#undo.push(this.#restore(temporary, path));
    this.#cleanup.push(() => this.#fs.deleteFile(temporary));
  }

  /**
   * Renames whatever already sits at `path` to a sibling temp name, so a move
   * onto it stays reversible. Restored ahead of nothing and after the move that
   * replaced it — the undo stack runs newest-first, so pushing the restore
   * *before* the move's own undo is what puts them in that order.
   *
   * The temp is a sibling deliberately: a rename within one directory is atomic
   * and cannot fail for being cross-volume, which is the property that makes
   * the restore as reliable as the thing it is insuring.
   */
  async #stashExisting(path: string): Promise<void> {
    const stats = await this.#fs.stat(path);
    if (stats === undefined || !isFileLike(stats.kind)) {
      return;
    }
    const temporary = this.#temporaryPath(path);
    await this.#fs.moveFile(path, temporary);
    this.#undo.push(this.#restore(temporary, path));
    this.#cleanup.push(() => this.#fs.deleteFile(temporary));
  }

  /**
   * An undo step that moves `from` back to `to` — but only into empty space.
   *
   * Rollback is best-effort and swallows failures, so an undo can find the
   * ground it is aiming at still occupied by a step that would not reverse. A
   * locked file is the ordinary way: `move(A, B)` stashes B aside, and if
   * `B → A` then fails, restoring the stash over B would trade the file that
   * could not be moved back for the one being restored — two losses instead of
   * one. Declining leaves the staged copy on disk under its temp name, which is
   * ugly and recoverable, in that order of importance.
   *
   * A `stat` that throws counts as occupied. Not knowing is not a licence to
   * overwrite.
   */
  #restore(from: string, to: string): () => Promise<void> {
    return async () => {
      const occupied = await this.#fs
        .stat(to)
        .then((stats) => stats !== undefined)
        .catch(() => true);
      if (occupied) {
        return;
      }
      await this.#fs.moveFile(from, to);
    };
  }

  /**
   * Replaces a text file's contents atomically, keeping a `.bak` of the previous
   * version when there was one — the same courtesy the gamelist writer already
   * extends (§6). Undone by restoring the previous bytes, or removing the file
   * if the write created it.
   */
  async writeText(path: string, contents: string): Promise<void> {
    const previous = await this.#fs.readTextFile(path);
    if (previous !== undefined) {
      await this.#fs.writeTextFile(`${path}.bak`, previous);
    }
    await this.#fs.writeTextFile(path, contents);
    this.#written++;
    this.#undo.push(async () => {
      if (previous === undefined) {
        await this.#fs.deleteFile(path);
      } else {
        await this.#fs.writeTextFile(path, previous);
      }
    });
  }

  /** Reverses every completed step, newest first. Best-effort — never throws. */
  async rollback(): Promise<void> {
    for (const undo of [...this.#undo].reverse()) {
      await undo().catch(() => undefined);
    }
    this.#undo.length = 0;
    this.#cleanup.length = 0;
  }

  /** Finalises: removes the staged files. Best-effort — the work is already done. */
  async commit(): Promise<FileTransactionReport> {
    for (const cleanup of this.#cleanup) {
      await cleanup().catch(() => undefined);
    }
    this.#cleanup.length = 0;
    this.#undo.length = 0;
    return { moved: this.#moved, deleted: this.#deleted, written: this.#written };
  }

  #temporaryPath(path: string): string {
    const directory = directoryOf(path);
    const name = `.${fileNameOf(path)}.romop-${this.#tempCounter++}.tmp`;
    if (directory === '') {
      return name;
    }
    const separator = path.includes('\\') ? '\\' : '/';
    return `${directory}${separator}${name}`;
  }
}

export interface FileTransactionReport {
  readonly moved: number;
  readonly deleted: number;
  readonly written: number;
}

/**
 * Runs `build` as a transaction: if it throws, everything already done is rolled
 * back and the error propagates; if it returns, the transaction commits and the
 * report says what happened. The caller describes the work; this owns the
 * all-or-nothing guarantee.
 */
export async function runFileTransaction(
  fs: LibraryMutateFs,
  build: (tx: FileTransaction) => Promise<void>,
): Promise<FileTransactionReport> {
  const transaction = new FileTransaction(fs);
  try {
    await build(transaction);
  } catch (cause) {
    await transaction.rollback();
    throw cause;
  }
  return transaction.commit();
}
