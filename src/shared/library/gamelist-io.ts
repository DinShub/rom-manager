import type { IpcError } from '../ipc/errors';
import type { LibraryFs, LibraryWriteFs } from './fs';
import {
  applyGamelistChanges,
  detectGamelistStyle,
  emptyGamelistDocument,
  parseGamelist,
  serializeGamelist,
} from './gamelist';
import type { GamelistEntry, GamelistRemoval, GamelistWrite } from './gamelist';
import {
  DEFAULT_GAMELIST_LOCATION,
  gamelistCandidates,
  gamelistDirectoryFor,
  gamelistPathFor,
} from './layout';
import type { GamelistLocation, LibraryLayout } from './layout';
import { samePath } from './paths';
import type { XmlDocument } from './xml';

/**
 * Reading and writing a system's `gamelist.xml` against the filesystem port
 * (§6, tasks 4.2 and 4.3).
 *
 * `gamelist.ts` knows nothing about where files live; this file knows nothing
 * about XML. Between them, the reader can import a gamelist from wherever an
 * older tool left it, and the writer can put the result back in the one place
 * ES-DE looks — without either of them growing a Node dependency.
 */

export interface SystemGamelist {
  readonly system: string;
  /** Where a write goes, whether or not anything is there yet. */
  readonly path: string;
  /**
   * Where these entries were read from; absent when there was no file. When it
   * differs from `path`, this read imported a legacy copy (task 4.2) — which
   * is the only thing `source`-style bookkeeping would have told anyone.
   */
  readonly sourcePath?: string;
  readonly entries: readonly GamelistEntry[];
  readonly mtimeMs?: number;
  /** True when the file needed recovery — reported as a scan warning. */
  readonly malformed: boolean;
  /** Why the file could not be read at all. Absent is the normal case. */
  readonly unreadable?: string;
  /** The parsed file, so a write can preserve what it does not understand. */
  readonly document?: XmlDocument;
  /** The file verbatim, so a write can back it up byte for byte. */
  readonly text?: string;
}

export interface ReadGamelistOptions {
  readonly location?: GamelistLocation;
}

/**
 * Reads one system's gamelist, importing from a legacy location when the
 * configured one has none (tasks 4.1, 4.2).
 *
 * Never throws. A file that cannot be read at all comes back with `unreadable`
 * set, which is deliberately *not* the same as "there is no gamelist": the
 * caller keeps whatever metadata it already had rather than concluding the
 * user's descriptions and ratings just vanished.
 */
export async function readSystemGamelist(
  fs: LibraryFs,
  layout: LibraryLayout,
  system: string,
  options: ReadGamelistOptions = {},
): Promise<SystemGamelist> {
  const location = options.location ?? DEFAULT_GAMELIST_LOCATION;
  const path = gamelistPathFor(fs, layout, system, location);

  for (const candidate of gamelistCandidates(fs, layout, system, location)) {
    const found = { system, path, sourcePath: candidate.path };
    let text: string | undefined;
    try {
      text = await fs.readTextFile(candidate.path);
    } catch (cause) {
      return {
        ...found,
        entries: [],
        malformed: false,
        unreadable: cause instanceof Error ? cause.message : String(cause),
      };
    }
    if (text === undefined) {
      continue;
    }

    const parsed = parseGamelist(text);
    const stats = await fs.stat(candidate.path).catch(() => undefined);
    return {
      ...found,
      entries: parsed.entries,
      ...(stats === undefined ? {} : { mtimeMs: stats.mtimeMs }),
      malformed: parsed.malformed,
      document: parsed.document,
      text,
    };
  }

  return { system, path, entries: [], malformed: false };
}

/** Entries by basename, case-folded for Windows; the first spelling wins. */
export function gamelistIndex(
  entries: readonly GamelistEntry[],
): ReadonlyMap<string, GamelistEntry> {
  const byBasename = new Map<string, GamelistEntry>();
  for (const entry of entries) {
    const key = entry.basename.toLowerCase();
    if (!byBasename.has(key)) {
      byBasename.set(key, entry);
    }
  }
  return byBasename;
}

export interface WriteGamelistOptions {
  readonly location?: GamelistLocation;
  /** A gamelist already read this pass, so a write does not re-read the file. */
  readonly existing?: SystemGamelist;
  /** `<game>` entries to drop — a deleted or moved-away ROM (§8.4). */
  readonly removals?: readonly GamelistRemoval[];
}

export interface GamelistWriteResult {
  readonly path: string;
  /** The previous version, kept alongside the new one (§6). */
  readonly backupPath?: string;
  readonly bytes: number;
  readonly mtimeMs?: number;
  /** True when this write created the file rather than replacing one. */
  readonly created: boolean;
  /** Set when the contents were imported from a legacy copy (task 4.2). */
  readonly importedFrom?: string;
}

/**
 * Writes a system's gamelist (task 4.3).
 *
 * The order matters. The existing file is read first — it is the only source
 * for the elements this app does not manage — then backed up, then replaced
 * atomically. A crash at any point leaves either the old file, or the old file
 * plus a complete `.bak`, never a half-written gamelist.
 *
 * A file that exists but could not be read stops the write. Overwriting it
 * would silently drop whatever it holds, which is the one thing §6 forbids.
 */
export async function writeSystemGamelist(
  fs: LibraryWriteFs,
  layout: LibraryLayout,
  system: string,
  writes: readonly GamelistWrite[],
  options: WriteGamelistOptions = {},
): Promise<GamelistWriteResult> {
  const location = options.location ?? DEFAULT_GAMELIST_LOCATION;
  const existing = options.existing ?? (await readSystemGamelist(fs, layout, system, { location }));

  if (existing.unreadable !== undefined) {
    const error: IpcError = {
      code: 'io',
      message: `Cannot write ${existing.sourcePath ?? existing.path}: the existing file could not be read.`,
      details: existing.unreadable,
    };
    throw error;
  }

  const directory = gamelistDirectoryFor(fs, layout, system, location);
  const path = gamelistPathFor(fs, layout, system, location);
  const base = existing.document ?? emptyGamelistDocument();
  // Written back in the layout it was found in, so an edit to one game is one
  // game's worth of diff rather than a whole-file reindent.
  const contents = serializeGamelist(
    applyGamelistChanges(base, { writes, removals: options.removals }),
    detectGamelistStyle(existing.text),
  );

  // Only the configured file is ever replaced; a legacy copy is imported from
  // and then left exactly as it was (§6).
  const replacing = existing.sourcePath !== undefined && samePath(existing.sourcePath, path);
  const backupPath = `${path}.bak`;

  await fs.ensureDirectory(directory);
  if (replacing && existing.text !== undefined) {
    await fs.writeTextFile(backupPath, existing.text);
  }
  await fs.writeTextFile(path, contents);

  const stats = await fs.stat(path).catch(() => undefined);
  return {
    path,
    ...(replacing ? { backupPath } : {}),
    bytes: contents.length,
    ...(stats === undefined ? {} : { mtimeMs: stats.mtimeMs }),
    created: !replacing,
    ...(replacing || existing.sourcePath === undefined
      ? {}
      : { importedFrom: existing.sourcePath }),
  };
}
