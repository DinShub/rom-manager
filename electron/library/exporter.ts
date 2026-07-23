import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';

import type { IpcError } from '../../src/shared/ipc/errors';
import { filterGamelist } from '../../src/shared/library/export-plan';
import type {
  ExportGamelistPlan,
  ExportPlan,
  ExportTarget,
} from '../../src/shared/library/export-plan';
import type { LibraryFs } from '../../src/shared/library/fs';
import { readSystemGamelist } from '../../src/shared/library/gamelist-io';
import { libraryLayout } from '../../src/shared/library/layout';
import type { GamelistLocation } from '../../src/shared/library/layout';
import { samePath } from '../../src/shared/library/paths';
import { copyFileAtomic, writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';
import { ZipWriter } from '../zip/zip-writer';

/**
 * The export engine (§9, tasks 9.4–9.7).
 *
 * Given a plan (`planExport`, pure) it moves the bytes: copying into a folder
 * for an SD card or an Android ES-DE directory (task 9.4), or streaming a zip
 * so a whole library never buffers in memory (task 9.5). Both honour the same
 * skip-existing-by-default / overwrite rule (task 9.6) and stream progress that
 * the task turns into a live bar and an end-of-run summary (task 9.7); both are
 * cancellable between files and, for the zip, mid-file.
 *
 * The one thing it reads from the source library is each system's `gamelist.xml`,
 * so `filterGamelist` can prune it to the exported games while keeping everything
 * else the file holds (§6). Everything it *writes* goes only under the export
 * target — it never touches the library it is copying from.
 */

export interface ExportProgress {
  readonly completed: number;
  readonly total: number;
  readonly message?: string;
}

export interface ExportRunOptions {
  readonly rootPath: string;
  readonly plan: ExportPlan;
  readonly target: ExportTarget;
  /** Replace files already at the destination; otherwise they are skipped (9.6). */
  readonly overwrite: boolean;
  readonly gamelistLocation: GamelistLocation;
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: ExportProgress) => void;
}

export interface ExportSummary {
  readonly target: ExportTarget;
  readonly filesWritten: number;
  readonly filesSkipped: number;
  readonly gamelistsWritten: number;
  readonly bytesWritten: number;
}

/** Runs an export to whichever target the plan names. */
export async function runExport(
  fs: LibraryFs,
  logger: Logger,
  options: ExportRunOptions,
): Promise<ExportSummary> {
  const summary =
    options.target.kind === 'zip'
      ? await exportToArchive(fs, options, options.target.path)
      : await exportToFolder(fs, options, options.target.path);

  logger.info('Export finished', {
    target: options.target.kind,
    path: options.target.path,
    games: options.plan.games,
    filesWritten: summary.filesWritten,
    filesSkipped: summary.filesSkipped,
    gamelistsWritten: summary.gamelistsWritten,
    bytesWritten: summary.bytesWritten,
  });
  return summary;
}

async function exportToFolder(
  fs: LibraryFs,
  options: ExportRunOptions,
  destinationRoot: string,
): Promise<ExportSummary> {
  const total = options.plan.files.length + options.plan.gamelists.length;
  let completed = 0;
  let filesWritten = 0;
  let filesSkipped = 0;
  let gamelistsWritten = 0;
  let bytesWritten = 0;

  const report = (message: string): void => options.onProgress?.({ completed, total, message });

  for (const file of options.plan.files) {
    options.signal.throwIfAborted();
    const destination = joinSegments(destinationRoot, file.path);

    // Exporting a subset into the library it came from would copy a file onto
    // itself; leave it be rather than churn it through a temp-and-rename.
    if (samePath(file.from, destination)) {
      filesSkipped++;
    } else {
      const existing = await stat(destination).catch(() => undefined);
      if (existing !== undefined && !options.overwrite) {
        filesSkipped++;
      } else {
        const source = await stat(file.from).catch(() => undefined);
        if (source === undefined) {
          // The ROM or media vanished between the scan and now; report, don't fail.
          filesSkipped++;
        } else {
          await copyFileAtomic(file.from, destination);
          filesWritten++;
          bytesWritten += source.size;
        }
      }
    }
    completed++;
    report(`Copied ${filesWritten} file${filesWritten === 1 ? '' : 's'}`);
  }

  for (const gamelist of options.plan.gamelists) {
    options.signal.throwIfAborted();
    const destination = joinSegments(destinationRoot, gamelist.path);
    const existing = await stat(destination).catch(() => undefined);
    if (existing === undefined || options.overwrite) {
      const text = await filteredGamelistText(fs, options, gamelist);
      await writeFileAtomic(destination, text);
      gamelistsWritten++;
      bytesWritten += Buffer.byteLength(text);
    }
    completed++;
    report(`Wrote ${gamelistsWritten} gamelist${gamelistsWritten === 1 ? '' : 's'}`);
  }

  return { target: options.target, filesWritten, filesSkipped, gamelistsWritten, bytesWritten };
}

async function exportToArchive(
  fs: LibraryFs,
  options: ExportRunOptions,
  archivePath: string,
): Promise<ExportSummary> {
  const existing = await stat(archivePath).catch(() => undefined);
  if (existing !== undefined && !options.overwrite) {
    throw fail(
      'invalid-request',
      `${path.basename(archivePath)} already exists. Turn on “Overwrite” to replace it.`,
    );
  }

  const total = options.plan.files.length + options.plan.gamelists.length;
  let completed = 0;
  let filesWritten = 0;
  let filesSkipped = 0;
  let gamelistsWritten = 0;
  let bytesWritten = 0;

  const report = (message: string): void => options.onProgress?.({ completed, total, message });

  // A partial archive is worthless, so it is built beside the target and renamed
  // into place only once it is complete — an interrupted or cancelled export
  // leaves no half-written `.zip`, matching the atomic writes everywhere else.
  await mkdir(path.dirname(archivePath), { recursive: true });
  const temporaryPath = `${archivePath}.partial`;
  const out = createWriteStream(temporaryPath);
  const writer = new ZipWriter(out);

  try {
    for (const file of options.plan.files) {
      options.signal.throwIfAborted();
      const source = await stat(file.from).catch(() => undefined);
      if (source === undefined) {
        filesSkipped++;
      } else {
        await writer.addFile(file.path, createReadStream(file.from), source.size, source.mtimeMs, {
          signal: options.signal,
        });
        filesWritten++;
        bytesWritten += source.size;
      }
      completed++;
      report(`Archived ${filesWritten} file${filesWritten === 1 ? '' : 's'}`);
    }

    for (const gamelist of options.plan.gamelists) {
      options.signal.throwIfAborted();
      const text = await filteredGamelistText(fs, options, gamelist);
      const bytes = Buffer.from(text, 'utf8');
      await writer.addFile(gamelist.path, Readable.from(bytes), bytes.length, Date.now(), {
        signal: options.signal,
      });
      gamelistsWritten++;
      bytesWritten += bytes.length;
      completed++;
      report(`Archived ${gamelistsWritten} gamelist${gamelistsWritten === 1 ? '' : 's'}`);
    }

    await writer.finish();
    out.end();
    await finished(out);
  } catch (cause) {
    out.destroy();
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }

  await rename(temporaryPath, archivePath);
  return { target: options.target, filesWritten, filesSkipped, gamelistsWritten, bytesWritten };
}

/**
 * Reads a system's source gamelist and prunes it to the exported games. A file
 * that cannot be read at all falls back to a fresh gamelist rather than failing
 * the export — the ROMs and media are still worth exporting without it.
 */
async function filteredGamelistText(
  fs: LibraryFs,
  options: ExportRunOptions,
  gamelist: ExportGamelistPlan,
): Promise<string> {
  const layout = libraryLayout(fs, options.rootPath);
  const existing = await readSystemGamelist(fs, layout, gamelist.system, {
    location: options.gamelistLocation,
  });
  const sourceText = existing.unreadable === undefined ? existing.text : undefined;
  return filterGamelist(sourceText, gamelist.basenames);
}

/** Joins a real destination root with a plan's POSIX-relative path. */
function joinSegments(root: string, relativePath: string): string {
  return path.join(root, ...relativePath.split('/'));
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
