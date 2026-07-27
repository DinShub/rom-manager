import { readdir } from 'node:fs/promises';
import path from 'node:path';

import type { ExportFormat } from '../../src/shared/library/export-plan';
import type { TargetDir, TargetListing } from '../../src/shared/library/target-scan';

/**
 * The thin filesystem read behind a sync export (§19.2, step 1; §19.9).
 *
 * Lists just the card's export-relevant folders — the format's top-level category
 * dirs and everything under them — capturing exact-case names, never bytes and
 * never the whole card. Every *decision* (which folder is which system, what is
 * already present) is the pure `target-scan.ts`; this only reads directory
 * entries, keeping the logic on the testable side of the boundary.
 */

/** The top-level folders each format writes under — the only ones worth walking. */
const TOP_LEVEL: Readonly<Record<ExportFormat, readonly string[]>> = {
  'es-de': ['roms', 'data', 'gamelists', 'bios'],
  muos: ['roms', 'muos'],
};

/** A safety bound on recursion — the export tree is shallow; nothing here is deep. */
const MAX_DEPTH = 8;

/** Lists the card's export folders into the raw {@link TargetListing} (§19.2). */
export async function scanExportTargetListing(
  targetRoot: string,
  format: ExportFormat,
): Promise<TargetListing> {
  const dirs: Record<string, TargetDir> = {};
  const roots = new Set(TOP_LEVEL[format]);

  // The target root itself, so the category dirs can be matched against its actual
  // children; then recurse only into the export-relevant ones (never the whole card).
  const root = await listDir(targetRoot);
  dirs[''] = { path: '', dirs: root.dirs, files: root.files };
  for (const child of root.dirs) {
    if (roots.has(child.toLowerCase())) {
      await walk(targetRoot, child, 1, dirs);
    }
  }
  return { dirs };
}

async function walk(
  targetRoot: string,
  relPath: string,
  depth: number,
  dirs: Record<string, TargetDir>,
): Promise<void> {
  const listing = await listDir(path.join(targetRoot, ...relPath.split('/')));
  dirs[relPath] = { path: relPath, dirs: listing.dirs, files: listing.files };
  if (depth >= MAX_DEPTH) {
    return;
  }
  for (const child of listing.dirs) {
    await walk(targetRoot, `${relPath}/${child}`, depth + 1, dirs);
  }
}

/** A directory's immediate child names, split into dirs and files; `[]`/`[]` if unreadable. */
async function listDir(absPath: string): Promise<{ dirs: string[]; files: string[] }> {
  // `withFileTypes` reports a symlink as a symlink, not a directory, so a symlinked
  // folder is never recursed into — no cycle, no need to resolve targets.
  const entries = await readdir(absPath, { withFileTypes: true }).catch(() => []);
  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      dirs.push(entry.name);
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
  }
  return { dirs, files };
}
