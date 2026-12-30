import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';

import type { IpcError } from '../../src/shared/ipc/errors';
import { filterGamelist, mergeGamelists } from '../../src/shared/library/export-plan';
import type {
  ExportDocument,
  ExportGamelistDocument,
  ExportPlan,
  ExportTarget,
} from '../../src/shared/library/export-plan';
import type { LibraryFs } from '../../src/shared/library/fs';
import { readSystemGamelist } from '../../src/shared/library/gamelist-io';
import { decodeTextFile, encodeTextFile } from '../../src/shared/library/text-encoding';
import { resolveLibraryLayout } from '../../src/shared/library/layout';
import type { GamelistLocation } from '../../src/shared/library/layout';
import { samePath } from '../../src/shared/library/paths';
import { mergeNameJson } from '../../src/shared/muos/muos-plan';
import { copyFileAtomic, writeFileAtomic } from '../fs-atomic';
import { resizeImage } from './image-resize';
import type { Logger } from '../logger';
import { ZipWriter } from '../zip/zip-writer';

/**
 * The export engine (§9 tasks 9.4–9.7; §18 for muOS).
 *
 * Given a plan (`planExport` / `planMuosExport`, both pure) it moves the bytes:
 * copying into a folder for an SD card or a device directory (task 9.4), or
 * streaming a zip so a whole library never buffers in memory (task 9.5). Both
 * honour the same skip-existing-by-default / overwrite rule (task 9.6) and stream
 * progress that the task turns into a live bar and an end-of-run summary (task
 * 9.7); both are cancellable between files and, for the zip, mid-file.
 *
 * It knows nothing about ES-DE versus muOS. Files are copied verbatim; each
 * generated **document** carries its own kind (§18.11) and this is the one place
 * that turns a kind into bytes — a filtered gamelist read from the source, a
 * static `.txt`/`.cfg`, or a JSON object merged into whatever the target already
 * holds. Everything it *writes* goes only under the export target — it never
 * touches the library it is copying from.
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
  /** Generated side files written — gamelists for ES-DE, `.txt`/`.json`/`.cfg` for muOS. */
  readonly documentsWritten: number;
  readonly bytesWritten: number;
  /** §22.9 (task 26.1): images re-encoded smaller, and what that saved. */
  readonly imagesResized?: number;
  readonly bytesSavedByResize?: number;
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
      : await exportToFolder(fs, options, options.target.path, logger);

  logger.info('Export finished', {
    format: options.plan.format,
    target: options.target.kind,
    path: options.target.path,
    games: options.plan.games,
    filesWritten: summary.filesWritten,
    filesSkipped: summary.filesSkipped,
    documentsWritten: summary.documentsWritten,
    bytesWritten: summary.bytesWritten,
    ...(summary.imagesResized === undefined ? {} : { imagesResized: summary.imagesResized }),
  });
  return summary;
}

async function exportToFolder(
  fs: LibraryFs,
  options: ExportRunOptions,
  destinationRoot: string,
  logger?: Logger,
): Promise<ExportSummary> {
  const total = options.plan.files.length + options.plan.documents.length;
  let completed = 0;
  let filesWritten = 0;
  let filesSkipped = 0;
  let documentsWritten = 0;
  let bytesWritten = 0;
  // §22.9: how much the downscale actually saved, for the summary line.
  let imagesResized = 0;
  let bytesSavedByResize = 0;

  const report = (message: string): void => options.onProgress?.({ completed, total, message });

  for (const file of options.plan.files) {
    options.signal.throwIfAborted();
    const destination = joinSegments(destinationRoot, file.path);

    // Exporting a subset into the library it came from would copy a file onto
    // itself; leave it be rather than churn it through a temp-and-rename.
    if (samePath(file.from, destination)) {
      filesSkipped++;
    } else if (!options.overwrite && (await targetOccupied(destination))) {
      filesSkipped++;
    } else {
      const source = await stat(file.from).catch(() => undefined);
      if (source === undefined) {
        // The ROM or media vanished between the scan and now; report, don't fail.
        filesSkipped++;
      } else {
        // §22.9 (task 26.1): artwork the plan marked with a ceiling is
        // re-encoded smaller — and *only* when that genuinely helps. Anything
        // at all going wrong falls through to the byte-for-byte copy below,
        // so a resize can change pixels but never whether a file arrives.
        const resized =
          file.maxEdge === undefined
            ? undefined
            : await resizeImage(file.from, destination, file.maxEdge, source.size, logger);
        if (resized !== undefined) {
          filesWritten++;
          bytesWritten += resized.bytes;
          imagesResized++;
          bytesSavedByResize += resized.sourceBytes - resized.bytes;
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

  for (const document of options.plan.documents) {
    options.signal.throwIfAborted();
    const destination = joinSegments(destinationRoot, document.path);

    // A JSON-merge document is always written: it folds the export's keys into
    // whatever names the card already holds, so nothing is clobbered (§18.4).
    if (document.kind === 'json-merge') {
      const existingText = await readTargetToMerge(destination);
      const text = mergeNameJson(existingText, document.entries, options.overwrite);
      const bytes = encodeTextFile(text);
      await writeFileAtomic(destination, bytes);
      documentsWritten++;
      bytesWritten += bytes.length;
    } else if (document.kind === 'gamelist' && document.mergeTarget === true) {
      // Sync: union this run's entries into the card's own gamelist rather than
      // replacing it, so games already on the card survive (§19.4).
      const cardText = await readTargetToMerge(destination);
      const runText = await filteredGamelistText(fs, options, document);
      const text = mergeGamelists(cardText, runText, options.overwrite);
      const bytes = encodeTextFile(text);
      await writeFileAtomic(destination, bytes);
      documentsWritten++;
      bytesWritten += bytes.length;
    } else if (options.overwrite || !(await targetOccupied(destination))) {
      const text = await documentText(fs, options, document);
      const bytes = encodeTextFile(text);
      await writeFileAtomic(destination, bytes);
      documentsWritten++;
      bytesWritten += bytes.length;
    }
    completed++;
    report(`Wrote ${documentsWritten} file${documentsWritten === 1 ? '' : 's'}`);
  }

  return {
    target: options.target,
    filesWritten,
    filesSkipped,
    documentsWritten,
    bytesWritten,
    ...(imagesResized === 0 ? {} : { imagesResized, bytesSavedByResize }),
  };
}

/** Node's "there is nothing at that path", as distinct from "I could not look". */
function isNotFound(cause: unknown): boolean {
  return (cause as { code?: string } | null)?.code === 'ENOENT';
}

/**
 * Whether something is at `target` — **and `true` when that cannot be told.**
 *
 * Every caller uses this to decide whether writing would destroy something, and
 * on the destination of an export the answer is very often an SD card: locked
 * by the device's own indexer, briefly unreadable, mounted read-only. Folding
 * those into "nothing there" is not a conservative default, it is the
 * permissive one — it turns skip-existing into overwrite at exactly the moment
 * the card is least healthy.
 */
async function targetOccupied(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (cause) {
    return !isNotFound(cause);
  }
}

/**
 * The text already at `target`, for a document that merges into it.
 *
 * `undefined` means the file is genuinely absent, and the merge starts from
 * nothing. Any other failure throws: a merge given `undefined` writes only this
 * run's entries, so an unreadable card gamelist would be *replaced* by a subset
 * of itself — the games already on the device silently dropped, which is the
 * one outcome §19.4's merge exists to prevent.
 */
async function readTargetToMerge(target: string): Promise<string | undefined> {
  try {
    return decodeTextFile(await readFile(target));
  } catch (cause) {
    if (isNotFound(cause)) {
      return undefined;
    }
    throw fail(
      'io',
      `Could not read ${path.basename(target)} on the target to merge into it, so it was left alone. ` +
        'Check the card is connected and writable, then export again.',
      cause,
    );
  }
}

async function exportToArchive(
  fs: LibraryFs,
  options: ExportRunOptions,
  archivePath: string,
): Promise<ExportSummary> {
  if ((await targetOccupied(archivePath)) && !options.overwrite) {
    throw fail(
      'invalid-request',
      `${path.basename(archivePath)} already exists. Turn on “Overwrite” to replace it.`,
    );
  }

  const total = options.plan.files.length + options.plan.documents.length;
  let completed = 0;
  let filesWritten = 0;
  let filesSkipped = 0;
  let documentsWritten = 0;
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

    for (const document of options.plan.documents) {
      options.signal.throwIfAborted();
      // A fresh archive has no target file to merge against, so a JSON-merge
      // document simply serialises its own entries.
      const text =
        document.kind === 'json-merge'
          ? mergeNameJson(undefined, document.entries, options.overwrite)
          : await documentText(fs, options, document);
      const bytes = Buffer.from(encodeTextFile(text));
      await writer.addFile(document.path, Readable.from(bytes), bytes.length, ZIP_EPOCH, {
        signal: options.signal,
      });
      documentsWritten++;
      bytesWritten += bytes.length;
      completed++;
      report(`Archived ${documentsWritten} file${documentsWritten === 1 ? '' : 's'}`);
    }

    await writer.finish();
    out.end();
    await finished(out);
  } catch (cause) {
    out.destroy();
    // Wait for the handle to actually close before unlinking. `destroy()` closes
    // asynchronously and Windows will not remove a file something still holds
    // open, so without this the removal fails — silently, into the `.catch`
    // below — and a cancelled export leaves a `.partial` on the user's card.
    // Intermittent by nature: it is a race, and it lost about one run in four.
    if (!out.closed) {
      await once(out, 'close').catch(() => undefined);
    }
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }

  await rename(temporaryPath, archivePath);
  return { target: options.target, filesWritten, filesSkipped, documentsWritten, bytesWritten };
}

/**
 * Turns one document into the bytes it writes. A `gamelist` is read from the
 * source library and pruned; a `static` document already carries its text. The
 * `json-merge` kind is handled by each target directly, because only it knows
 * (and reads) the destination file it merges into.
 */
async function documentText(
  fs: LibraryFs,
  options: ExportRunOptions,
  document: Exclude<ExportDocument, { kind: 'json-merge' }>,
): Promise<string> {
  return document.kind === 'gamelist'
    ? filteredGamelistText(fs, options, document)
    : document.content;
}

/**
 * Reads a system's source gamelist and prunes it to the exported games. A file
 * that cannot be read at all falls back to a fresh gamelist rather than failing
 * the export — the ROMs and media are still worth exporting without it.
 */
async function filteredGamelistText(
  fs: LibraryFs,
  options: ExportRunOptions,
  gamelist: ExportGamelistDocument,
): Promise<string> {
  const layout = await resolveLibraryLayout(fs, options.rootPath);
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

/**
 * A fixed timestamp for generated zip entries (2020-01-01). The bytes of a
 * document are deterministic, so its archive metadata should be too — and the
 * plan is a pure function with no clock (`Date.now()` would make two identical
 * exports differ).
 */
const ZIP_EPOCH = Date.UTC(2020, 0, 1);

function fail(code: IpcError['code'], message: string, cause?: unknown): IpcError {
  return { code, message, ...(cause === undefined ? {} : { details: String(cause) }) };
}
