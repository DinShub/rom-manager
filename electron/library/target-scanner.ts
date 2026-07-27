import { readdir } from 'node:fs/promises';
import path from 'node:path';

import type { ExportFormat } from '../../src/shared/library/export-plan';
import { targetScanRoots } from '../../src/shared/library/target-scan';
import type { TargetDir, TargetListing } from '../../src/shared/library/target-scan';

/**
 * The thin filesystem read behind a sync export (§19.2, step 1; §19.9).
 *
 * Lists just the card's export-relevant folders — the candidate locations each
 * format uses (`targetScanRoots`, so it never drifts from the resolver: ES-DE's
 * `Roms`/`Data`/`ES-DE/downloaded_media`/`ES-DE/gamelists`/`Games/BIOS`, muOS's
 * `ROMS`/`MUOS`) and everything under them — capturing exact-case names, never
 * bytes and never the whole card. Every *decision* (which folder is which system,
 * what is already present) is the pure `target-scan.ts`; this only reads directory
 * entries, keeping the logic on the testable side of the boundary.
 */

/** A safety bound on recursion — the export tree is shallow; nothing here is deep. */
const MAX_DEPTH = 8;

/** Lists the card's export folders into the raw {@link TargetListing} (§19.2). */
export async function scanExportTargetListing(
  targetRoot: string,
  format: ExportFormat,
): Promise<TargetListing> {
  const dirs: Record<string, TargetDir> = {};

  // The target root itself, so the candidate folders can be matched against its
  // actual children; then resolve and recurse into each candidate location only —
  // never the rest of the card.
  const root = await listDir(targetRoot);
  dirs[''] = { path: '', dirs: root.dirs, files: root.files };
  for (const candidate of targetScanRoots(format)) {
    await resolveAndRecurse(targetRoot, candidate, dirs);
  }
  return { dirs };
}

/**
 * Resolves a candidate base path case-insensitively from the root — recording each
 * directory it passes through — and, if the whole path exists, recurses fully into
 * its subtree. A candidate the card does not have is simply skipped.
 */
async function resolveAndRecurse(
  targetRoot: string,
  candidate: string,
  dirs: Record<string, TargetDir>,
): Promise<void> {
  const segments = candidate.split('/');
  const cardParts: string[] = [];
  for (const segment of segments) {
    const parent = dirs[cardParts.join('/')];
    const lower = segment.toLowerCase();
    const child = parent?.dirs.find((name) => name.toLowerCase() === lower);
    if (child === undefined) {
      return; // this candidate location is not on the card
    }
    cardParts.push(child);
    const relPath = cardParts.join('/');
    if (dirs[relPath] === undefined) {
      const listing = await listDir(path.join(targetRoot, ...cardParts));
      dirs[relPath] = { path: relPath, dirs: listing.dirs, files: listing.files };
    }
  }
  await walk(targetRoot, cardParts.join('/'), 1, dirs);
}

async function walk(
  targetRoot: string,
  relPath: string,
  depth: number,
  dirs: Record<string, TargetDir>,
): Promise<void> {
  if (dirs[relPath] === undefined) {
    const listing = await listDir(path.join(targetRoot, ...relPath.split('/')));
    dirs[relPath] = { path: relPath, dirs: listing.dirs, files: listing.files };
  }
  if (depth >= MAX_DEPTH) {
    return;
  }
  for (const child of dirs[relPath]!.dirs) {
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
