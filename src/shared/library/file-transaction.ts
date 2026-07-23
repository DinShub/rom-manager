import type { LibraryMutateFs } from './fs';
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
 * - **move** is undone by moving back.
 * - **delete** is *staged* — the file is moved to a sibling temp name, undoable
 *   until the transaction commits, at which point the temp is unlinked. Nothing
 *   is truly removed until every step has succeeded.
 * - **write** captures the previous bytes and restores them on undo (or removes
 *   the file if it did not exist before).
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

  /** Moves a file, remembering how to move it back. */
  async move(from: string, to: string): Promise<void> {
    await this.#fs.moveFile(from, to);
    this.#moved++;
    this.#undo.push(() => this.#fs.moveFile(to, from));
  }

  /**
   * Stages a delete: the file is renamed aside, reversible until {@link commit}
   * removes it for good. A file that is already gone is nothing to do, so a
   * delete stays idempotent — a cover removed from Explorer does not fail the
   * removal of the game it belonged to.
   */
  async stageDelete(path: string): Promise<void> {
    const stats = await this.#fs.stat(path).catch(() => undefined);
    if (stats === undefined || stats.kind === 'directory') {
      return;
    }
    const temporary = this.#temporaryPath(path);
    await this.#fs.moveFile(path, temporary);
    this.#deleted++;
    this.#undo.push(() => this.#fs.moveFile(temporary, path));
    this.#cleanup.push(() => this.#fs.deleteFile(temporary));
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
