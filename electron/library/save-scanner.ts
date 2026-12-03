import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { SaveKind, SaveListingEntry } from '../../src/shared/sync/save-layout';
import { isSyncArtefactDirectory, isSyncConflictFile } from '../../src/shared/sync/sync-artefacts';
import type { ConflictListingEntry } from '../../src/shared/sync/sync-status';

/**
 * A bounded walk of the shared saves folder (§23.14, task 27.8).
 *
 * Logic-free on purpose: it produces a listing and `joinSavesToLibrary` decides
 * what any of it means. That split is what lets §23.2's three joins be tested
 * against a hand-written listing instead of a real folder tree.
 *
 * The walk is **two levels** — `<saveDir>/<Core>/` and `<stateDir>/<Core>/` —
 * because that is the layout §23.3 pins. A save tree is not a place to recurse:
 * an unsorted install puts files directly in the save directory, which is read
 * as a core folder of `''` and reported honestly rather than hunted for.
 *
 * The two directories are passed in rather than derived from one root (task
 * 27.12). An adopted setup often has them **nowhere near each other** — a user
 * who configured Syncthing by hand typically shares `…/saves` and `…/states`
 * separately, which is what RetroArch's own layout produces.
 */

export interface SaveScanResult {
  readonly saveDir: string;
  readonly stateDir: string;
  readonly entries: readonly SaveListingEntry[];
  /** Conflict copies, kept separately — §23.5 surfaces these, §23.9 does not. */
  readonly conflicts: readonly ConflictListingEntry[];
  /** False when the folder does not exist yet, which is the ordinary first run. */
  readonly present: boolean;
}

export interface SaveScanOptions {
  readonly signal?: AbortSignal;
  /** A ceiling, so a folder somebody pointed at their whole disk cannot hang the UI. */
  readonly maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 20_000;

export async function scanSaves(
  dirs: { readonly saveDir: string; readonly stateDir: string },
  options: SaveScanOptions = {},
): Promise<SaveScanResult> {
  const entries: SaveListingEntry[] = [];
  const conflicts: ConflictListingEntry[] = [];
  const limit = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  let present = false;

  for (const [kind, directory] of [
    ['save', dirs.saveDir],
    ['state', dirs.stateDir],
  ] as const) {
    const found = await collect(directory, kind, entries, conflicts, limit, options.signal);
    present = present || found;
  }

  return { saveDir: dirs.saveDir, stateDir: dirs.stateDir, entries, conflicts, present };
}

/**
 * One kind's tree: the files directly inside, then one level of core folders.
 * Returns whether the directory existed at all, which is how a first run is told
 * apart from an empty one.
 */
async function collect(
  root: string,
  kind: SaveKind,
  entries: SaveListingEntry[],
  conflicts: ConflictListingEntry[],
  limit: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const top = await listDirectory(root);
  if (top === undefined) {
    return false;
  }

  const take = async (directory: string, coreFolder: string): Promise<void> => {
    const listing = await listDirectory(directory);
    for (const item of listing ?? []) {
      signal?.throwIfAborted();
      if (!item.isFile() || entries.length + conflicts.length >= limit) {
        continue;
      }
      const full = path.join(directory, item.name);
      const info = await stat(full).catch(() => undefined);
      if (info === undefined) {
        continue; // removed between listing and stat
      }
      if (isSyncConflictFile(item.name)) {
        conflicts.push({
          kind,
          path: full,
          fileName: item.name,
          sizeBytes: info.size,
          mtimeMs: info.mtimeMs,
        });
        continue;
      }
      entries.push({
        kind,
        coreFolder,
        path: full,
        fileName: item.name,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
      });
    }
  };

  // An install with sorting off drops files straight in here; reported with an
  // empty core folder rather than skipped, so the layout problem is visible.
  await take(root, '');
  for (const item of top) {
    signal?.throwIfAborted();
    if (!item.isDirectory() || isSyncArtefactDirectory(item.name)) {
      continue;
    }
    await take(path.join(root, item.name), item.name);
  }
  return true;
}

/**
 * Legacy `userData` saves, for Q31's migration preview. Recursive, because the
 * old folders' shape depended on whatever the user's own `retroarch.cfg` said at
 * the time — flat for some installs, per-core for others.
 *
 * Also how the migration lists what is already at the destination, so both
 * sides are walked to the same depth (review H8): a file deeper than the other
 * walk could see was planned as a move over a save that was already there.
 */
export async function listLegacySaves(
  directory: string,
  options: { maxEntries?: number; signal?: AbortSignal } = {},
): Promise<{ relativePath: string; sizeBytes: number }[]> {
  const limit = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const found: { relativePath: string; sizeBytes: number }[] = [];

  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    const listing = await listDirectory(current);
    for (const item of listing ?? []) {
      options.signal?.throwIfAborted();
      if (found.length >= limit) {
        return;
      }
      const relative = prefix === '' ? item.name : `${prefix}/${item.name}`;
      if (item.isDirectory()) {
        if (depth < 3 && !isSyncArtefactDirectory(item.name)) {
          await walk(path.join(current, item.name), relative, depth + 1);
        }
        continue;
      }
      if (!item.isFile()) {
        continue;
      }
      const info = await stat(path.join(current, item.name)).catch(() => undefined);
      if (info !== undefined) {
        found.push({ relativePath: relative, sizeBytes: info.size });
      }
    }
  };

  await walk(directory, '', 0);
  return found;
}

async function listDirectory(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch {
    return undefined;
  }
}
