import type { ExportDocument, ExportFile, ExportFormat, ExportPlan } from './export-plan';
import { normaliseMuosFolderKey, resolveMuosSystem } from '../muos/muos-systems';

/**
 * Syncing an export into a card that already holds part of the library (§19).
 *
 * Pure and Node-free, like the planner it rewrites. The filesystem read — listing
 * the card's export folders — is a thin main-process pass (`target-scanner.ts`);
 * every *decision* is here, so the renderer previews exactly what the task runs
 * (§19.2, the testing boundary). Three steps: the main side produces a raw
 * {@link TargetListing}; {@link resolveTargetProfile} turns it into a
 * {@link TargetProfile} — where each of the plan's folders already lives on the
 * card, and which of its files are already there; {@link applyTargetProfile}
 * rewrites the plan through that profile and drops what is present, so the
 * returned plan *is* the incremental one (§19.3).
 *
 * Two joins decide "the same folder already lives here", and they differ by
 * format (§19.3): ES-DE folders match **case-insensitively**; muOS ROM folders
 * match by muOS's own **system equivalence** (`ROMS/gba` ≡ a card's `ROMS/GBA` ≡
 * `ROMS/nintendogba`), so sync writes into the folder the card already uses
 * instead of forking a second one the device would union but the art would not
 * follow (§19.6).
 */

/** One directory on the card: its exact-case child dir and file names (§19.2, step 1). */
export interface TargetDir {
  /** This directory's POSIX path relative to the target root, in the card's case. */
  readonly path: string;
  readonly dirs: readonly string[];
  readonly files: readonly string[];
}

/**
 * The raw, logic-free listing produced by the main-side scanner: every directory
 * under the export-relevant top-level folders, keyed by its **exact-case** POSIX
 * path relative to the target root (the root itself is the empty key). A key that
 * is absent means "not on the card". It reads names, not bytes, and decides
 * nothing (§19.2).
 */
export interface TargetListing {
  readonly dirs: Readonly<Record<string, TargetDir>>;
}

/** A resolved category path for the confirmation dialog (§19.5). */
export interface TargetCategory {
  readonly label: string;
  /** The card's actual resolved path for this category. */
  readonly path: string;
  /** True when the card had none of it — the confirmation's "(new)" tag. */
  readonly created: boolean;
}

/** A system whose card folder differs from ours and will be merged into (`gba → GBA`). */
export interface TargetReconciliation {
  readonly from: string;
  readonly to: string;
}

/**
 * The card resolved against a plan (§19.2, step 2). Overwrite-independent, so the
 * renderer can re-derive the diff for either overwrite setting without re-scanning
 * — it holds where the plan's folders land and which of its files are present.
 */
export interface TargetProfile {
  readonly format: ExportFormat;
  /** Plan directory (POSIX, lowercased) → the card's actual-case directory to write into. */
  readonly directoryRemap: Readonly<Record<string, string>>;
  /** Plan file/document paths (POSIX, lowercased) already present on the card (§19.3). */
  readonly present: readonly string[];
  /** Resolved category paths, for the confirmation (§19.5). */
  readonly categories: readonly TargetCategory[];
  /** Card folders that differ from ours — the merges worth showing (§19.5). */
  readonly reconciliations: readonly TargetReconciliation[];
}

/** The confirmation's counts and resolved paths (§19.5). */
export interface TargetDiff {
  readonly gamesInScope: number;
  /** Games whose ROM is absent from the card (§19.3). */
  readonly gamesNew: number;
  readonly gamesPresent: number;
  readonly filesToCopy: number;
  readonly filesPresent: number;
  /** ROM bytes to copy — the same ROM-only estimate the plan makes (media unindexed). */
  readonly bytesToCopy: number;
  readonly documents: number;
  readonly categories: readonly TargetCategory[];
  readonly reconciliations: readonly TargetReconciliation[];
}

/** The category folders each format writes under, for the confirmation's resolved paths. */
interface CategoryDescriptor {
  readonly label: string;
  readonly dir: string;
  /** Only shown when the plan actually carries BIOS. */
  readonly biosOnly?: boolean;
}

const CATEGORIES: Readonly<Record<ExportFormat, readonly CategoryDescriptor[]>> = {
  'es-de': [
    { label: 'ROMs', dir: 'Roms' },
    { label: 'Media', dir: 'Data' },
    { label: 'Gamelists', dir: 'gamelists' },
    { label: 'BIOS', dir: 'BIOS', biosOnly: true },
  ],
  muos: [
    { label: 'ROMs', dir: 'ROMS' },
    { label: 'Artwork', dir: 'MUOS/info/catalogue' },
    { label: 'Names', dir: 'MUOS/info/name' },
    { label: 'BIOS', dir: 'MUOS/bios', biosOnly: true },
  ],
};

const ROMS_DIRS = new Set(['roms']);

/**
 * Resolves a plan against a card's listing (§19.2, step 2). Never touches the
 * filesystem — the listing is the whole of the card it sees.
 */
export function resolveTargetProfile(
  format: ExportFormat,
  plan: ExportPlan,
  listing: TargetListing,
): TargetProfile {
  const directoryRemap: Record<string, string> = {};
  const resolvedDirCache = new Map<string, ResolvedDir>();

  const resolveDir = (dir: string): ResolvedDir => {
    const key = dir.toLowerCase();
    let resolved = resolvedDirCache.get(key);
    if (resolved === undefined) {
      resolved = walkToDir(format, listing, dir === '' ? [] : dir.split('/'));
      resolvedDirCache.set(key, resolved);
      directoryRemap[key] = resolved.path;
    }
    return resolved;
  };

  const present = new Set<string>();
  const paths = [
    ...plan.files.map((file) => file.path),
    ...plan.documents.map((document) => document.path),
  ];
  for (const path of paths) {
    const cardDir = resolveDir(posixDirname(path)).path;
    const dirListing = listing.dirs[cardDir];
    const base = posixBasename(path).toLowerCase();
    if (dirListing !== undefined && dirListing.files.some((file) => file.toLowerCase() === base)) {
      present.add(path.toLowerCase());
    }
  }

  const categories: TargetCategory[] = [];
  for (const category of CATEGORIES[format]) {
    if (category.biosOnly === true && plan.biosFiles === 0) {
      continue;
    }
    const resolved = resolveDir(category.dir);
    categories.push({ label: category.label, path: resolved.path, created: !resolved.matched });
  }

  return {
    format,
    directoryRemap,
    present: [...present],
    categories,
    reconciliations: reconcileFolders(format, plan, resolveDir),
  };
}

/**
 * Rewrites the plan through a resolved profile (§19.2, step 3). Destinations move
 * onto the card's own folders, and — unless *Overwrite* is on — files already
 * present are dropped, so the returned plan's counts, bytes and file list are the
 * work that will actually happen. Documents are always kept: a gamelist is marked
 * `mergeTarget` so the executor unions it into the card's own (§19.4) rather than
 * replacing it; a JSON-merge already folds in; a static document the executor
 * skips when present unless overwriting.
 */
export function applyTargetProfile(
  plan: ExportPlan,
  profile: TargetProfile,
  options: { overwrite: boolean },
): { plan: ExportPlan; diff: TargetDiff } {
  const present = new Set(profile.present);
  const remap = (path: string): string => {
    const dir = posixDirname(path);
    const cardDir = profile.directoryRemap[dir.toLowerCase()] ?? dir;
    const base = posixBasename(path);
    return cardDir === '' ? base : `${cardDir}/${base}`;
  };

  const files: ExportFile[] = [];
  let filesPresent = 0;
  let gamesNew = 0;
  let bytesToCopy = 0;
  let biosFiles = 0;
  for (const file of plan.files) {
    const here = present.has(file.path.toLowerCase());
    if (here) {
      filesPresent++;
    }
    if (file.role === 'rom' && !here) {
      gamesNew++;
    }
    if (here && !options.overwrite) {
      continue; // already on the card — sync only adds (§19.8)
    }
    files.push({ ...file, path: remap(file.path) });
    if (file.role === 'rom') {
      bytesToCopy += file.bytes ?? 0;
    }
    if (file.role === 'bios') {
      biosFiles++;
    }
  }

  const documents: ExportDocument[] = plan.documents.map((document) =>
    document.kind === 'gamelist'
      ? { ...document, path: remap(document.path), mergeTarget: true }
      : { ...document, path: remap(document.path) },
  );

  const diff: TargetDiff = {
    gamesInScope: plan.games,
    gamesNew,
    gamesPresent: plan.games - gamesNew,
    filesToCopy: files.length,
    filesPresent,
    bytesToCopy,
    documents: documents.length,
    categories: profile.categories,
    reconciliations: profile.reconciliations,
  };

  return {
    plan: { ...plan, files, documents, romBytes: bytesToCopy, biosFiles },
    diff,
  };
}

interface ResolvedDir {
  /** The card's path for this directory, its own casing as far as it matched. */
  readonly path: string;
  /** True when every segment was found on the card (a category that is not "new"). */
  readonly matched: boolean;
}

/**
 * Walks a plan directory's segments against the card, taking the card's spelling
 * for each segment it matches and the plan's own for the rest. The segment
 * directly under `ROMS` on a muOS card matches by system equivalence; every other
 * segment (and every ES-DE segment) matches case-insensitively (§19.3).
 */
function walkToDir(
  format: ExportFormat,
  listing: TargetListing,
  segments: readonly string[],
): ResolvedDir {
  const cardParts: string[] = [];
  let current: TargetDir | undefined = listing.dirs[''];
  let matched = true;

  for (let i = 0; i < segments.length; i++) {
    const child =
      current === undefined ? undefined : matchChild(format, current, cardParts, segments[i]!);
    if (child === undefined) {
      matched = false;
      cardParts.push(...segments.slice(i));
      break;
    }
    cardParts.push(child);
    current = listing.dirs[cardParts.join('/')];
  }

  return { path: cardParts.join('/'), matched };
}

/** The card's child directory that stands for `segment`, or `undefined` if none. */
function matchChild(
  format: ExportFormat,
  parent: TargetDir,
  cardParts: readonly string[],
  segment: string,
): string | undefined {
  const underRoms =
    format === 'muos' && cardParts.length === 1 && ROMS_DIRS.has(cardParts[0]!.toLowerCase());
  if (underRoms) {
    return parent.dirs.find((child) => muosFolderEquivalent(child, segment));
  }
  const lower = segment.toLowerCase();
  return parent.dirs.find((child) => child.toLowerCase() === lower);
}

/**
 * Whether two ROM-folder names are the same system to muOS: the same after its
 * own separator-stripping normalisation, or resolving to the same muOS system
 * through the alias index (`gba` ≡ `GBA` ≡ `nintendogba`, §18.2).
 */
function muosFolderEquivalent(a: string, b: string): boolean {
  if (normaliseMuosFolderKey(a) === normaliseMuosFolderKey(b)) {
    return true;
  }
  const left = resolveMuosSystem(a);
  const right = resolveMuosSystem(b);
  return left !== undefined && right !== undefined && left.system === right.system;
}

/** The rom folders whose card spelling differs from ours — the merges to surface (§19.5). */
function reconcileFolders(
  format: ExportFormat,
  plan: ExportPlan,
  resolveDir: (dir: string) => ResolvedDir,
): TargetReconciliation[] {
  const reconciliations: TargetReconciliation[] = [];
  const seen = new Set<string>();
  for (const file of plan.files) {
    if (file.role !== 'rom') {
      continue;
    }
    const parent = posixDirname(file.path);
    const ours = posixBasename(parent);
    if (seen.has(ours.toLowerCase())) {
      continue;
    }
    seen.add(ours.toLowerCase());
    const theirs = posixBasename(resolveDir(parent).path);
    if (theirs !== ours) {
      reconciliations.push({ from: ours, to: theirs });
    }
  }
  return reconciliations;
}

function posixDirname(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function posixBasename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? path : path.slice(slash + 1);
}
