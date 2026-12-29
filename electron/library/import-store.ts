import { rm, statfs } from 'node:fs/promises';
import path from 'node:path';

import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryDiff } from '../../src/shared/library/diff';
import { placeStagedFiles, runFileTransaction } from '../../src/shared/library/file-transaction';
import { isDirectoryLike, isFileLike } from '../../src/shared/library/fs';
import type { LibraryMutateFs } from '../../src/shared/library/fs';
import {
  isArchiveExtension,
  planImport,
  splitArchivePart,
} from '../../src/shared/library/import-plan';
import type {
  CollisionMode,
  ImportItem,
  ImportOverride,
  ImportPlan,
  ImportSource,
} from '../../src/shared/library/import-plan';
import { resolveLibraryLayout, systemLayout } from '../../src/shared/library/layout';
import type { GamelistLocation, LibraryLayout } from '../../src/shared/library/layout';
import type { IndexPatch, IndexedGame } from '../../src/shared/library/library-index';
import type { SystemEntry } from '../../src/shared/library/model';
import { extensionOf, fileNameOf, pathKey, stemOf } from '../../src/shared/library/paths';
import { readGameSurroundings } from '../../src/shared/library/scanner';
import { deriveScrapeState } from '../../src/shared/library/scrape-state';
import { NON_ROM_FILE_NAMES, describeSystem } from '../../src/shared/library/system-table';
import { isSyncArtefact } from '../../src/shared/sync/sync-artefacts';
import { listArchive } from '../archive/archive-reader';
import { extractArchive } from '../archive/seven-zip';
import { extractZip } from '../archive/zip-extract';
import { copyFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';
import { gamelistLock } from './gamelist-lock';
import type { IndexStore } from './index-store';

/**
 * The one place ROMs and archives are imported into the library (§8.5, tasks
 * 14.5–14.6).
 *
 * The constructive twin of `RomFileStore`: where that renames/moves/deletes, this
 * copies or extracts new games in. It shares the same seams — plan against the
 * index (the pure `planImport`, so the renderer previews exactly this), place the
 * bytes transactionally (`FileTransaction`, per-item all-or-nothing), then patch
 * the index and tell the renderer (task 3.10) so a game appears without a rescan.
 *
 * Two entry points: {@link plan} peeks the chosen files (listing each archive)
 * and returns the plan for the preview; {@link import} re-plans and executes,
 * incrementally patching the index as games land (§8.5.5) so a long import fills
 * the grid live. The user's source files are only ever *read* — never moved or
 * deleted (§8.5.4) — and no scraping happens here (§8.5).
 */

/** A hidden run folder under the library root — same volume as `Roms/`, so a
 *  final placement is a rename, not a cross-volume copy (§8.5.2). Swept after. */
const IMPORT_TEMP_DIR = '.rommanager-import';
/** Guards a recursed folder against a pathological tree or a symlink cycle. */
const MAX_RECURSION_DEPTH = 12;
const MAX_SOURCES = 20_000;

export interface ImportRequest {
  readonly rootPath: string;
  /** The files and folders the user chose; folders are recursed. */
  readonly paths: readonly string[];
  /** Per-source target-system and collision decisions from the preview. */
  readonly overrides?: readonly ImportOverride[];
  /** Applied to any source without its own override (default `skip`). */
  readonly defaultCollision?: CollisionMode;
}

export interface ImportRunOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { completed: number; total: number; message?: string }) => void;
}

export interface ImportRunResult {
  readonly added: number;
  readonly skippedDuplicate: number;
  readonly skippedCollision: number;
  readonly skippedUnresolved: number;
  readonly failed: number;
  /** System keys that gained at least one game — for the renderer's summary. */
  readonly systems: readonly string[];
}

/** One game now on disk, as the index will hold it. */
interface PlacedGame {
  readonly system: string;
  readonly game: IndexedGame;
  readonly systemEntry?: SystemEntry;
}

export class ImportStore {
  readonly #fs: LibraryMutateFs;
  readonly #indexes: IndexStore;
  readonly #settings: SettingsStore;
  readonly #logger: Logger;
  readonly #onPatched: (rootPath: string, diff: LibraryDiff) => void;
  #queue: Promise<unknown> = Promise.resolve();
  #tempCounter = 0;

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
    this.#logger = logger.child('import');
    this.#onPatched = onPatched;
  }

  /** Peeks the chosen files and returns the plan for the preview (task 14.7). */
  async plan(request: ImportRequest): Promise<ImportPlan> {
    const index = await this.#indexes.load(request.rootPath);
    if (index === undefined) {
      throw fail('not-found', `${request.rootPath} has no library index; rescan before importing.`);
    }
    const sources = await this.#resolveSources(request.paths);
    return planImport({
      index,
      sources,
      ...(request.overrides === undefined ? {} : { overrides: request.overrides }),
      ...(request.defaultCollision === undefined
        ? {}
        : { defaultCollision: request.defaultCollision }),
    });
  }

  /** Runs the import, queued so two never race the same names (task 14.6). */
  import(request: ImportRequest, options: ImportRunOptions = {}): Promise<ImportRunResult> {
    const run = this.#queue.then(() => this.#run(request, options));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #run(request: ImportRequest, options: ImportRunOptions): Promise<ImportRunResult> {
    const { rootPath } = request;
    const index = await this.#indexes.load(rootPath);
    if (index === undefined) {
      throw fail('not-found', `${rootPath} has no library index; rescan before importing.`);
    }

    const layout = await resolveLibraryLayout(this.#fs, rootPath);
    const location = (await this.#settings.read()).gamelistLocation;
    const sources = await this.#resolveSources(request.paths, options.signal);
    const sourceByPath = new Map(sources.map((source) => [pathKey(source.path), source]));

    const plan = planImport({
      index,
      sources,
      ...(request.overrides === undefined ? {} : { overrides: request.overrides }),
      ...(request.defaultCollision === undefined
        ? {}
        : { defaultCollision: request.defaultCollision }),
    });
    const ready = plan.items.filter((item) => item.status === 'ready');

    let added = 0;
    let placementFailures = 0;
    let skippedCollision = plan.summary.collisions;
    const systemsTouched = new Set<string>();
    const upsertedSystems = new Set<string>();
    const extractedDirs = new Map<string, string>();
    const tempRoot = this.#fs.join(
      rootPath,
      IMPORT_TEMP_DIR,
      `${process.pid}-${this.#tempCounter++}`,
    );

    const total = ready.length;
    let completed = 0;
    const report = (): void =>
      options.onProgress?.({ completed, total, message: `Imported ${added} of ${total}` });
    report();

    try {
      for (const item of ready) {
        options.signal?.throwIfAborted();
        try {
          // Runs under the gamelist lock, with the entry it is about.
          const commit = async (placed: PlacedGame): Promise<void> => {
            // The art and `<game>` the game just claimed (H1) were orphans a
            // moment ago; the list says so no longer, as a scan's would not.
            const claimed = (entry: { system: string; basename: string }): boolean =>
              entry.system.toLowerCase() === placed.system.toLowerCase() &&
              entry.basename.toLowerCase() === placed.game.basename.toLowerCase();
            await this.#patch(rootPath, {
              upsertGames: [placed.game],
              ...(placed.systemEntry === undefined ? {} : { upsertSystems: [placed.systemEntry] }),
              removeOrphanMedia: index.orphans.media.filter(claimed).map((entry) => entry.path),
              removeOrphanGamelistEntries: index.orphans.gamelistEntries
                .filter(claimed)
                .map((entry) => ({ system: entry.system, basename: entry.basename })),
            });
            if (placed.systemEntry !== undefined) {
              upsertedSystems.add(placed.system.toLowerCase());
            }
          };
          const placed = await this.#placeItem(
            item,
            layout,
            location,
            tempRoot,
            extractedDirs,
            sourceByPath,
            upsertedSystems,
            commit,
            options.signal,
          );
          if (placed === 'skipped') {
            skippedCollision++;
          } else {
            added++;
            systemsTouched.add(placed.system);
          }
        } catch (cause) {
          // Batch best-effort (§8.5.5): one bad archive must not abort the rest —
          // except a cancellation, which stops the whole run.
          if (options.signal?.aborted === true) {
            throw cause;
          }
          placementFailures++;
          this.#logger.warn('An import item failed', { item: item.id, cause: describe(cause) });
        }
        completed++;
        report();
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    const failed = plan.summary.failed + placementFailures;
    this.#logger.info('Import finished', {
      added,
      skippedDuplicate: plan.summary.duplicates,
      skippedCollision,
      failed,
      systems: [...systemsTouched],
    });

    return {
      added,
      skippedDuplicate: plan.summary.duplicates,
      skippedCollision,
      skippedUnresolved: plan.summary.needSystem + plan.summary.unsupported,
      failed,
      systems: [...systemsTouched],
    };
  }

  /**
   * Places one ready game: copies a bare file / verbatim archive (never touching
   * the source), or moves an archive's extracted entries into `Roms/<system>/`,
   * both all-or-nothing. Returns the resulting index entry (and a `SystemEntry`
   * when the target system is new) once `commit` has recorded it, or `'skipped'`
   * if the destination appeared on disk since planning (§5.6).
   */
  async #placeItem(
    item: ImportItem,
    layout: LibraryLayout,
    location: GamelistLocation,
    tempRoot: string,
    extractedDirs: Map<string, string>,
    sourceByPath: Map<string, ImportSource>,
    upsertedSystems: Set<string>,
    commit: (placed: PlacedGame) => Promise<void>,
    signal: AbortSignal | undefined,
  ): Promise<PlacedGame | 'skipped'> {
    const system = item.system!;
    const systemRomDir = this.#fs.join(layout.romsPath, system);
    const primary = item.files.find((file) => file.role === 'rom') ?? item.files[0]!;
    const primaryDest = this.#fs.join(systemRomDir, primary.destFileName);

    // Every file this item would write, not just the primary. A `.cue`/`.bin`
    // set whose `.cue` is absent used to pass this check and then overwrite the
    // `.bin` that was already there — for a disc rip, the whole game. A stat
    // that *throws* is not an absence either: the placement fails and is
    // reported rather than writing over something we could not look at.
    const occupied: string[] = [];
    for (const file of item.files) {
      const dest = this.#fs.join(systemRomDir, file.destFileName);
      if ((await this.#fs.stat(dest)) !== undefined) {
        occupied.push(file.destFileName);
      }
    }
    if (occupied.length > 0 && item.collision !== 'overwrite') {
      this.#logger.info('Skipped an import that would have replaced existing files', {
        item: item.id,
        system,
        occupied,
      });
      return 'skipped';
    }
    await this.#fs.ensureDirectory(systemRomDir);

    if (item.kind === 'extract') {
      const source = sourceByPath.get(pathKey(item.sourcePath));
      if (source === undefined) {
        throw new Error(`No listed archive for ${item.sourcePath}.`);
      }
      const tempDir = await this.#ensureExtracted(source, tempRoot, extractedDirs, signal);
      const moves = item.files.map((file) => ({
        from: safeJoin(tempDir, file.entryName ?? ''),
        to: this.#fs.join(systemRomDir, file.destFileName),
      }));
      await runFileTransaction(this.#fs, async (tx) => {
        for (const move of moves) {
          await tx.move(move.from, move.to);
        }
      });
    } else {
      // Bare file or archive-native verbatim: copy, so the source is untouched
      // (§8.5.4). Each copy is staged beside its destination and moved into
      // place transactionally (M9): a failure part-way through an Overwrite
      // puts back the files the earlier copies replaced. Deleting the copies,
      // as this used to, deleted the only originals along with them.
      await placeStagedFiles(
        this.#fs,
        item.files.map((file) => ({
          to: this.#fs.join(systemRomDir, file.destFileName),
          stage: (temporary: string) => copyFileAtomic(file.sourcePath ?? '', temporary),
        })),
      );
    }

    // The ROM is in place. Reading what it claims and recording it happen as one
    // step under the shared gamelist lock, so an orphan cleanup or an edit cannot
    // change either between the two. The copy above stays outside it: a long
    // import must not hold up every edit in the app.
    return gamelistLock.run(layout.rootPath, async () => {
      const placed = await this.#fs.stat(primaryDest);
      // H1: a `<game>` and art may already exist for this name — a re-import, an
      // Overwrite. They are read as a scan would read them; an empty entry in the
      // index would be written back over the real one by the next launch or edit.
      const onDisk = await this.#fs.readDirectory(systemRomDir);
      const surroundings = await readGameSurroundings(
        this.#fs,
        layout,
        system,
        primary.destFileName,
        onDisk
          .filter(
            (entry) =>
              isFileLike(entry.kind) &&
              !NON_ROM_FILE_NAMES.has(entry.name.toLowerCase()) &&
              !isSyncArtefact(entry.name),
          )
          .map((entry) => entry.name),
        location,
      );
      const metadata = surroundings.metadata ?? {};
      const game: IndexedGame = {
        system,
        basename: stemOf(primary.destFileName),
        romPath: primaryDest,
        extension: extensionOf(primary.destFileName),
        romSize: placed?.size ?? primary.size ?? 0,
        romMtimeMs: placed?.mtimeMs ?? 0,
        media: surroundings.media,
        mediaMtimeMs: surroundings.mediaMtimeMs,
        metadata,
        // A new name is an unscraped game, its metadata and art to come (§8.5);
        // one that already had either is whatever they make it.
        scrapeState: deriveScrapeState(metadata, surroundings.media),
        // An extracted ROM's CRC is known from the archive's directory, so store it
        // — a bare file's is left for the first scrape to compute lazily (§7.9).
        ...(item.kind === 'extract' && primary.crc32 !== undefined
          ? { hashes: { crc32: primary.crc32 } }
          : {}),
      };

      const systemEntry =
        item.isNewSystem && !upsertedSystems.has(system.toLowerCase())
          ? this.#buildSystemEntry(layout, location, system)
          : undefined;

      const result: PlacedGame = {
        system,
        game,
        ...(systemEntry === undefined ? {} : { systemEntry }),
      };
      await commit(result);
      return result;
    });
  }

  /** Extracts an archive to a temp dir once, reusing it for its other games. */
  async #ensureExtracted(
    source: ImportSource,
    tempRoot: string,
    extractedDirs: Map<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const existing = extractedDirs.get(source.path);
    if (existing !== undefined) {
      return existing;
    }
    const dir = this.#fs.join(tempRoot, String(extractedDirs.size));
    await this.#fs.ensureDirectory(dir);
    // What the archive says it unpacks to, against what the drive has left. A
    // real disc set can be tens of gigabytes, so there is no fixed ceiling that
    // is right; a full library drive is what a zip bomb would actually cost.
    const needed = (source.archive?.entries ?? []).reduce((sum, entry) => sum + entry.size, 0);
    const free = await freeBytes(dir);
    if (free !== undefined && needed > free) {
      throw new Error(
        `${fileNameOf(source.path)} unpacks to ${needed} bytes, but only ${free} are free.`,
      );
    }
    if (source.extension === '.zip') {
      await extractZip(source.path, dir, signal === undefined ? {} : { signal });
    } else {
      await extractArchive(source.path, dir, {
        ...(signal === undefined ? {} : { signal }),
        logger: this.#logger,
      });
    }
    extractedDirs.set(source.path, dir);
    return dir;
  }

  /** Builds the `SystemEntry` for a system import is creating from scratch. */
  #buildSystemEntry(layout: LibraryLayout, location: GamelistLocation, key: string): SystemEntry {
    const described = describeSystem(key);
    const paths = systemLayout(this.#fs, layout, key, location);
    return {
      key,
      displayName: described.displayName,
      romPath: paths.romPath,
      mediaPath: paths.mediaPath,
      gamelistPath: paths.gamelistPath,
      extensions: [...described.extensions],
      scrapePlatform: described.scrapePlatform,
      gameCount: 0,
      source: described.source,
    };
  }

  /**
   * Turns the chosen paths into peeked sources: a folder is recursed, an archive
   * is listed (or reported as split/unreadable), a bare file carries its size.
   */
  async #resolveSources(paths: readonly string[], signal?: AbortSignal): Promise<ImportSource[]> {
    const sources: ImportSource[] = [];
    const seen = new Set<string>();

    const visit = async (target: string, depth: number): Promise<void> => {
      signal?.throwIfAborted();
      const key = pathKey(target);
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      // `stat` follows symlinks, so a junctioned ROM folder resolves to a real
      // directory here and a file to a real file.
      const stats = await this.#fs.stat(target);
      if (stats === undefined) {
        return;
      }
      if (stats.kind === 'directory') {
        if (depth <= MAX_RECURSION_DEPTH) {
          for (const entry of await this.#fs.readDirectory(target)) {
            // §23.13 (task 27.2): Syncthing's own files are skipped while
            // *descending* — importing a conflict copy or a half-transferred
            // `.tmp` is never what the user meant by picking the folder above
            // it. A path they named themselves is still honoured whatever it
            // is, which is why this filter is here and not in `visit`.
            if (isSyncArtefact(entry.name)) {
              continue;
            }
            if (isFileLike(entry.kind) || isDirectoryLike(entry.kind)) {
              await visit(this.#fs.join(target, entry.name), depth + 1);
            }
          }
        }
        return;
      }
      if (isFileLike(stats.kind)) {
        if (sources.length >= MAX_SOURCES) {
          throw fail('invalid-request', `Too many files to import at once (limit ${MAX_SOURCES}).`);
        }
        sources.push(await this.#toSource(target, stats.size, signal));
      }
    };

    for (const target of paths) {
      await visit(target, 0);
    }
    return sources;
  }

  /** Classifies one file into an {@link ImportSource}, peeking an archive. */
  async #toSource(
    filePath: string,
    size: number,
    signal: AbortSignal | undefined,
  ): Promise<ImportSource> {
    const name = fileNameOf(filePath);
    const extension = extensionOf(name);
    if (splitArchivePart(name)) {
      return { path: filePath, extension, size, error: 'split' };
    }
    if (isArchiveExtension(extension)) {
      try {
        const archive = await listArchive(filePath, {
          ...(signal === undefined ? {} : { signal }),
          logger: this.#logger,
        });
        return { path: filePath, extension, size, archive };
      } catch (cause) {
        this.#logger.warn('Could not read an archive for import', {
          path: filePath,
          cause: describe(cause),
        });
        return { path: filePath, extension, size, error: 'unreadable' };
      }
    }
    return { path: filePath, extension, size };
  }

  async #patch(rootPath: string, patch: IndexPatch): Promise<void> {
    const diff = await this.#indexes.patch(rootPath, patch);
    if (diff !== undefined) {
      this.#onPatched(rootPath, diff);
    }
  }
}

/** Coerces crossed-IPC overrides into the shape the planner accepts (shared by
 *  the plan handler and the import task). */
export function normaliseImportOverrides(value: unknown): ImportOverride[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const overrides: ImportOverride[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const raw = item as Record<string, unknown>;
    if (typeof raw['path'] !== 'string') {
      continue;
    }
    overrides.push({
      path: raw['path'],
      ...(typeof raw['system'] === 'string' && raw['system'].trim() !== ''
        ? { system: raw['system'] }
        : {}),
      ...(isCollisionMode(raw['collision']) ? { collision: raw['collision'] } : {}),
    });
  }
  return overrides;
}

export function isCollisionMode(value: unknown): value is CollisionMode {
  return value === 'skip' || value === 'rename' || value === 'overwrite';
}

/** Joins an extracted entry under the temp dir, refusing an escape (zip-slip). */
function safeJoin(base: string, entryName: string): string {
  const target = path.resolve(base, ...entryName.split('/'));
  const relative = path.relative(base, target);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Refusing an archive entry that escapes the extraction folder: ${entryName}`);
  }
  return target;
}

/** Free space on the drive holding `directory`, or `undefined` when it will not say. */
async function freeBytes(directory: string): Promise<number | undefined> {
  try {
    const stats = await statfs(directory);
    return stats.bavail * stats.bsize;
  } catch {
    return undefined;
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
