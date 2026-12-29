import { stat } from 'node:fs/promises';

import {
  deriveBiosCoverage,
  unsatisfiedBiosSystemCount,
} from '../../src/shared/bios/bios-coverage';
import {
  biosFileNeedsHash,
  identifyBiosFile,
  identifyInventory,
} from '../../src/shared/bios/bios-inventory';
import type { BiosFile, BiosInventory } from '../../src/shared/bios/bios-inventory';
import { biosRequirementByHash } from '../../src/shared/bios/bios-table';
import type { BiosRequirement } from '../../src/shared/bios/bios-table';
import type { LibraryDiff } from '../../src/shared/library/diff';
import type { LibraryMutateFs } from '../../src/shared/library/fs';
import { isFileLike } from '../../src/shared/library/fs';
import { biosDirectoryFor } from '../../src/shared/library/layout';
import type { IpcError } from '../../src/shared/ipc/errors';
import {
  compareNames,
  directoryOf,
  fileNameOf,
  pathKey,
  samePath,
} from '../../src/shared/library/paths';
import { isSyncArtefactDirectory, isSyncArtefactFile } from '../../src/shared/sync/sync-artefacts';
import { copyFileAtomic } from '../fs-atomic';
import { hashFileMd5 } from './bios-hasher';
import type { Logger } from '../logger';
import type { IndexStore } from '../library/index-store';
import type { SettingsStore } from '../settings-store';

/**
 * The one place the BIOS folder is scanned and written (§10, tasks 12.3, 12.6) —
 * the fifth write store after gamelist, media, ROM and scrape, and it ends the
 * same way they do: patch the index in place and tell the renderer (task 3.10),
 * so a BIOS change shows with no rescan.
 *
 * A scan MD5s each file (streamed, cancellable, cached by path+size+mtime like a
 * ROM hash, §5.5) and stores the raw facts in the index's `bios` section; the
 * table lookup that turns those facts into coverage is pure and runs wherever it
 * is needed (`src/shared/bios`). The three write actions — import a file under
 * its canonical name, fix a misnamed one, delete an unknown or bad one — are all
 * guarded to the BIOS folder and refresh the inventory the same way.
 *
 * Writes are queued, like every other store: a scan and an import landing
 * together must not each read the index before the other patched it.
 */
export class BiosStore {
  readonly #fs: LibraryMutateFs;
  readonly #indexes: IndexStore;
  readonly #settings: SettingsStore;
  readonly #logger: Logger;
  readonly #onPatched: (rootPath: string, diff: LibraryDiff) => void;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    fs: LibraryMutateFs,
    indexes: IndexStore,
    settings: SettingsStore,
    logger: Logger,
    onPatched: (rootPath: string, diff: LibraryDiff) => void,
  ) {
    this.#fs = fs;
    this.#indexes = indexes;
    this.#settings = settings;
    this.#logger = logger.child('bios');
    this.#onPatched = onPatched;
  }

  /** Enumerates and identifies the BIOS folder, then patches the index (task 12.3). */
  scan(request: BiosScanRequest, options: BiosScanOptions = {}): Promise<BiosScanOutcome> {
    return this.#enqueue(() => this.#scan(request, options));
  }

  /** Copies a file in under its canonical name, refused unless its hash is known (§10.6). */
  import(request: BiosImportRequest): Promise<BiosImportOutcome> {
    return this.#enqueue(() => this.#import(request));
  }

  /** Places a correctly-named copy of a misnamed file (§10.6). */
  fixName(request: BiosFixNameRequest): Promise<BiosChangeOutcome> {
    return this.#enqueue(() => this.#fixName(request));
  }

  /** Deletes an unknown or bad file, never a wanted one (§10.6). */
  delete(request: BiosDeleteRequest): Promise<BiosChangeOutcome> {
    return this.#enqueue(() => this.#delete(request));
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #scan(request: BiosScanRequest, options: BiosScanOptions): Promise<BiosScanOutcome> {
    const { rootPath } = request;
    const index = await this.#indexes.load(rootPath);
    if (index === undefined) {
      // The inventory lives in the index (§10.5); there is nowhere to store it
      // until the library itself has been scanned at least once.
      throw fail('not-found', `${rootPath} has no library index yet; scan the library first.`);
    }

    const biosPath = await this.#resolveBiosPath(rootPath);
    const built = await this.#build(biosPath, index.bios, options);
    const inventory: BiosInventory = {
      biosPath,
      scannedAt: new Date().toISOString(),
      files: built.files,
    };

    await this.#patch(rootPath, inventory);
    const summary = summarise(inventory, built.hashed, built.reused);
    this.#logger.info('BIOS scan finished', { rootPath, biosPath, ...summary });
    return { biosPath, inventory, summary };
  }

  /**
   * Walks the BIOS folder, hashing what a table entry could match.
   *
   * Flat (§10.2) **and** one level of `BIOS/<system>/` subfolders (§22.6, task
   * 24.3): both layouts are read, neither is imposed, and no file is ever moved
   * between them. Identity stays the content hash, so the same image found in
   * both places is one BIOS in two locations — reported by `duplicateBiosFiles`,
   * never deleted. One level only: a BIOS folder is not a place to recurse.
   */
  async #build(
    biosPath: string,
    previous: BiosInventory | undefined,
    options: BiosScanOptions,
  ): Promise<{ files: BiosFile[]; hashed: number; reused: number }> {
    const cached = new Map((previous?.files ?? []).map((file) => [pathKey(file.path), file]));
    const entries = await this.#fs.readDirectory(biosPath);
    // §23.13 (task 27.2): a BIOS folder inside a synced tree would otherwise
    // hash every conflict copy and every `.stversions` copy of `scph5501.bin`
    // as its own file — phantom duplicates of an image the user has exactly one
    // of, reported by `duplicateBiosFiles` as if something were wrong.
    const names = entries
      .filter((entry) => isFileLike(entry.kind) && !isSyncArtefactFile(entry.name))
      .map((entry) => entry.name)
      .sort(compareNames);
    // Subfolders come after the flat files, each folder's contents in name
    // order, so the inventory reads the way the folder looks.
    const subfolders = entries
      .filter((entry) => entry.kind === 'directory' && !isSyncArtefactDirectory(entry.name))
      .map((entry) => entry.name)
      .sort(compareNames);
    for (const folder of subfolders) {
      const dir = this.#fs.join(biosPath, folder);
      const inner = await this.#fs.readDirectory(dir).catch(() => []);
      for (const entry of inner
        .filter((child) => isFileLike(child.kind) && !isSyncArtefactFile(child.name))
        .sort((a, b) => compareNames(a.name, b.name))) {
        names.push(this.#fs.join(folder, entry.name));
      }
    }

    const files: BiosFile[] = [];
    let hashed = 0;
    let reused = 0;
    let done = 0;
    for (const name of names) {
      options.signal?.throwIfAborted();
      const full = this.#fs.join(biosPath, name);
      const info = await this.#fs.stat(full);
      if (info === undefined || !isFileLike(info.kind)) {
        continue;
      }

      // A name may now carry its subfolder (`psx/scph5501.bin`); the table and
      // every message want the file name alone.
      const fileName = fileNameOf(name);
      let md5: string | undefined;
      if (biosFileNeedsHash(fileName, info.size)) {
        const prior = cached.get(pathKey(full));
        if (
          prior?.md5 !== undefined &&
          prior.size === info.size &&
          prior.mtimeMs === info.mtimeMs
        ) {
          md5 = prior.md5; // unchanged since last scan — reuse the hash (§5.5)
          reused += 1;
        } else {
          try {
            md5 = await hashFileMd5(full, info.size, {
              ...(options.signal === undefined ? {} : { signal: options.signal }),
              onProgress: (bytes, total) =>
                options.onProgress?.({
                  completed: done,
                  total: names.length,
                  message: `Hashing ${fileName} (${percent(bytes, total)})`,
                }),
            });
            hashed += 1;
          } catch (cause) {
            options.signal?.throwIfAborted();
            // One file that will not read is one file. Aborting here lost the
            // whole BIOS scan — and, because this also runs after an import,
            // failed a write that had already succeeded. Left without a hash it
            // identifies as `unknown`, which is the honest answer and exactly
            // what §10's four states exist to express.
            this.#logger.warn('Could not hash a BIOS file; leaving it unidentified', {
              path: full,
              cause: String(cause),
            });
          }
        }
      }

      files.push({
        path: full,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ...(md5 === undefined ? {} : { md5 }),
      });
      done += 1;
      options.onProgress?.({ completed: done, total: names.length, message: fileName });
    }

    return { files, hashed, reused };
  }

  async #import(request: BiosImportRequest): Promise<BiosImportOutcome> {
    const { rootPath, sourcePath } = request;
    const info = await stat(sourcePath).catch(() => undefined);
    if (info === undefined || !info.isFile()) {
      throw fail('not-found', `${sourcePath} is not a file that can be imported.`);
    }

    const md5 = await hashFileMd5(sourcePath, info.size);
    const requirement = biosRequirementByHash(md5, info.size);
    if (requirement === undefined) {
      // A file matching no known hash is refused with an explanation, not copied
      // blind — the app organises files the user owns, it does not guess (§10.6).
      throw fail(
        'unsupported',
        `${fileNameOf(sourcePath)} is not a recognised BIOS image (no known hash matches it).`,
      );
    }

    const biosPath = await this.#resolveBiosPath(rootPath);
    const destination = this.#fs.join(biosPath, requirement.filename);
    await this.#fs.ensureDirectory(biosPath);
    await copyFileAtomic(sourcePath, destination);
    this.#logger.info('Imported BIOS file', {
      rootPath,
      system: requirement.system,
      filename: requirement.filename,
      destination,
    });

    const inventory = await this.#refresh(rootPath, biosPath);
    return { requirement, path: destination, inventory };
  }

  async #fixName(request: BiosFixNameRequest): Promise<BiosChangeOutcome> {
    const { rootPath, path } = request;
    const biosPath = await this.#resolveBiosPath(rootPath);
    this.#guardInside(biosPath, path);

    const identified = await this.#find(rootPath, path);
    if (identified.state !== 'misnamed' || identified.requirement === undefined) {
      throw fail('invalid-request', `${fileNameOf(path)} is not a misnamed BIOS file.`);
    }

    // §22.6 (task 24.3): the copy lands beside the original, whether that is the
    // flat folder or a `BIOS/<system>/` one. Fixing a name is not a licence to
    // relocate somebody's file.
    const destination = this.#fs.join(directoryOf(path), identified.requirement.filename);
    await copyFileAtomic(path, destination);
    // Copy-and-keep by default (§16.7 leans this way); the caller may ask for the
    // original to be removed, but never the file we just wrote.
    if (request.removeOriginal === true && !samePath(path, destination)) {
      await this.#fs.deleteFile(path);
    }
    this.#logger.info('Fixed a misnamed BIOS file', {
      rootPath,
      from: path,
      to: destination,
      removedOriginal: request.removeOriginal === true,
    });

    const inventory = await this.#refresh(rootPath, biosPath);
    return { path: destination, inventory };
  }

  async #delete(request: BiosDeleteRequest): Promise<BiosChangeOutcome> {
    const { rootPath, path } = request;
    const biosPath = await this.#resolveBiosPath(rootPath);
    this.#guardInside(biosPath, path);

    const identified = await this.#find(rootPath, path);
    // Only files that are junk or wrong may be deleted — a present or misnamed
    // image is a file the user wants, so deleting it is refused (§10.6).
    if (identified.state !== 'unknown' && identified.state !== 'bad') {
      throw fail(
        'invalid-request',
        `${fileNameOf(path)} is a recognised BIOS and will not be deleted.`,
      );
    }

    await this.#fs.deleteFile(path);
    this.#logger.info('Deleted a BIOS file', { rootPath, path, state: identified.state });

    const inventory = await this.#refresh(rootPath, biosPath);
    return { path, inventory };
  }

  /** Re-reads the folder after a write and patches the index — the shared tail. */
  async #refresh(rootPath: string, biosPath: string): Promise<BiosInventory> {
    const index = await this.#indexes.load(rootPath);
    const built = await this.#build(biosPath, index?.bios, {});
    const inventory: BiosInventory = {
      biosPath,
      scannedAt: new Date().toISOString(),
      files: built.files,
    };
    await this.#patch(rootPath, inventory);
    return inventory;
  }

  /** The identified file at `path` in the current inventory, or a not-found. */
  async #find(rootPath: string, path: string): Promise<ReturnType<typeof identifyBiosFile>> {
    const index = await this.#indexes.load(rootPath);
    const file = index?.bios?.files.find((candidate) => samePath(candidate.path, path));
    if (file === undefined) {
      throw fail('not-found', `${fileNameOf(path)} is not in the BIOS inventory; rescan first.`);
    }
    return identifyBiosFile(file);
  }

  async #resolveBiosPath(rootPath: string): Promise<string> {
    return biosDirectoryFor(this.#fs, rootPath, (await this.#settings.read()).biosPath);
  }

  /** A BIOS write may only touch the (flat) BIOS folder, never anywhere else. */
  /**
   * Writes stay inside the BIOS folder — now flat **or** one level down (§22.6),
   * since that is exactly what the scan accepts. Deliberately still one level:
   * `directoryOf(directoryOf(path))` is as far as this reaches, so a path that
   * climbs out (or burrows deeper) is refused as it always was.
   */
  #guardInside(biosPath: string, path: string): void {
    const parent = directoryOf(path);
    if (samePath(parent, biosPath) || samePath(directoryOf(parent), biosPath)) {
      return;
    }
    throw fail('invalid-request', 'That file is not inside the BIOS folder.');
  }

  async #patch(rootPath: string, inventory: BiosInventory): Promise<void> {
    const diff = await this.#indexes.patch(rootPath, { bios: inventory });
    if (diff !== undefined) {
      this.#onPatched(rootPath, diff);
    }
  }
}

export interface BiosScanRequest {
  readonly rootPath: string;
}

export interface BiosScanOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { completed: number; total: number; message?: string }) => void;
}

export interface BiosScanSummary {
  readonly files: number;
  readonly hashed: number;
  readonly reused: number;
  readonly present: number;
  readonly misnamed: number;
  readonly bad: number;
  readonly unknown: number;
  readonly unsatisfiedSystems: number;
}

export interface BiosScanOutcome {
  readonly biosPath: string;
  readonly inventory: BiosInventory;
  readonly summary: BiosScanSummary;
}

export interface BiosImportRequest {
  readonly rootPath: string;
  readonly sourcePath: string;
}

export interface BiosImportOutcome {
  readonly requirement: BiosRequirement;
  readonly path: string;
  readonly inventory: BiosInventory;
}

export interface BiosFixNameRequest {
  readonly rootPath: string;
  readonly path: string;
  readonly removeOriginal?: boolean;
}

export interface BiosDeleteRequest {
  readonly rootPath: string;
  readonly path: string;
}

export interface BiosChangeOutcome {
  readonly path: string;
  readonly inventory: BiosInventory;
}

function summarise(inventory: BiosInventory, hashed: number, reused: number): BiosScanSummary {
  const identified = identifyInventory(inventory);
  const count = (state: string): number => identified.filter((file) => file.state === state).length;
  return {
    files: inventory.files.length,
    hashed,
    reused,
    present: count('present'),
    misnamed: count('misnamed'),
    bad: count('bad'),
    unknown: count('unknown'),
    unsatisfiedSystems: unsatisfiedBiosSystemCount(deriveBiosCoverage(inventory)),
  };
}

function percent(bytes: number, total: number): string {
  return total > 0 ? `${Math.min(100, Math.round((bytes / total) * 100))}%` : '…';
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
