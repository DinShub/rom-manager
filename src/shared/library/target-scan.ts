import { EXPORT_DATA_DIRECTORY, EXPORT_GAMELISTS_DIRECTORY } from './export-plan';
import type { ExportDocument, ExportFile, ExportFormat, ExportPlan } from './export-plan';
import { MUOS_DISC_DIRECTORY } from '../muos/multi-disc';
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
 * The joins that decide "the same folder already lives here" (§19.3, §19.6):
 * - **ES-DE category folders** are matched against the card's *real* ES-DE
 *   layout, not only the app's internal one — media lives at
 *   `ES-DE/downloaded_media/` or a bare `downloaded_media/`, gamelists beside it,
 *   and BIOS at `Games/BIOS/` as often as `BIOS/`. Each
 *   category carries the locations a card might use, and sync writes into the one
 *   the card already has, so it never forks a second tree. The `Data/` + `gamelists/`
 *   that this app's exports used to write is *not* one of them: no frontend reads
 *   it, so syncing such a card writes the real ES-DE folders instead.
 * - **muOS ROM folders** are matched by muOS's own **system equivalence**
 *   (`ROMS/gba` ≡ a card's `ROMS/GBA` ≡ `ROMS/nintendogba`, §18.2).
 * - within a resolved base, remaining segments (the `<system>`, the media type)
 *   match **case-insensitively**, writing the card's own case.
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
 * under the export-relevant folders, keyed by its **exact-case** POSIX path
 * relative to the target root (the root itself is the empty key). A key that is
 * absent means "not on the card". It reads names, not bytes, and decides nothing.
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

/**
 * The category folders each format writes under, and the locations a real card
 * might already keep each one — best-first, though the resolver actually prefers
 * the *most populated* one that exists (§19.3). `canonical` is what the plan
 * itself uses and the default for an empty card (§19.7).
 */
interface CategoryLocation {
  readonly label: string;
  /** The plan's own top segment(s) for this category, e.g. `ES-DE/gamelists` or `MUOS/info/name`. */
  readonly canonical: string;
  /** Where a card might keep it, each a POSIX path (possibly multi-segment). */
  readonly candidates: readonly string[];
  /**
   * Candidates that only count when the card also has this other root folder —
   * for a name too generic to identify the layout on its own.
   */
  readonly onlyBeside?: Readonly<Record<string, string>>;
  /** Only shown in the confirmation when the plan actually carries BIOS. */
  readonly biosOnly?: boolean;
  /** The ROM category whose child folder matches by muOS system equivalence. */
  readonly romFolders?: boolean;
}

const CATEGORY_LOCATIONS: Readonly<Record<ExportFormat, readonly CategoryLocation[]>> = {
  'es-de': [
    { label: 'ROMs', canonical: 'Roms', candidates: ['Roms'] },
    // ES-DE keeps media under `ES-DE/downloaded_media`; a bare `downloaded_media`
    // is honoured for a target that is itself the ES-DE folder.
    {
      label: 'Media',
      canonical: EXPORT_DATA_DIRECTORY,
      candidates: ['ES-DE/downloaded_media', 'downloaded_media'],
    },
    // A bare `gamelists` alone is what this app's older exports left beside `Data/`;
    // only next to `downloaded_media` is it a folder a frontend reads.
    {
      label: 'Gamelists',
      canonical: EXPORT_GAMELISTS_DIRECTORY,
      candidates: ['ES-DE/gamelists', 'gamelists'],
      onlyBeside: { gamelists: 'downloaded_media' },
    },
    // BIOS is the emulator's `system` dir, not ES-DE's — commonly `BIOS/`, but
    // `Games/BIOS/` on many Android/handheld cards. The populated one wins.
    {
      label: 'BIOS',
      canonical: 'BIOS',
      candidates: ['Games/BIOS', 'BIOS', 'bios'],
      biosOnly: true,
    },
  ],
  muos: [
    { label: 'ROMs', canonical: 'ROMS', candidates: ['ROMS'], romFolders: true },
    { label: 'Artwork', canonical: 'MUOS/info/catalogue', candidates: ['MUOS/info/catalogue'] },
    { label: 'Names', canonical: 'MUOS/info/name', candidates: ['MUOS/info/name'] },
    { label: 'BIOS', canonical: 'MUOS/bios', candidates: ['MUOS/bios'], biosOnly: true },
  ],
};

/**
 * The card directories worth scanning for a given format — every candidate
 * location, so `target-scanner.ts` and the resolver never drift. muOS adds the
 * whole `MUOS` tree so the favourites collection is seen too.
 */
export function targetScanRoots(format: ExportFormat): string[] {
  const roots = new Set<string>();
  for (const category of CATEGORY_LOCATIONS[format]) {
    for (const candidate of category.candidates) {
      roots.add(candidate);
    }
  }
  if (format === 'muos') {
    roots.add('MUOS');
  }
  return [...roots];
}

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
  const dirCache = new Map<string, ResolvedDir>();
  const baseCache = new Map<string, ResolvedDir>();

  const resolveDir = (dir: string): ResolvedDir => {
    const key = dir.toLowerCase();
    let resolved = dirCache.get(key);
    if (resolved === undefined) {
      resolved = resolvePlanDir(format, listing, dir, baseCache);
      dirCache.set(key, resolved);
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
  for (const category of CATEGORY_LOCATIONS[format]) {
    if (category.biosOnly === true && plan.biosFiles === 0) {
      continue;
    }
    const resolved = resolveCategoryBase(listing, category, baseCache);
    categories.push({ label: category.label, path: resolved.path, created: !resolved.matched });
  }

  return {
    format,
    directoryRemap,
    present: [...present],
    categories,
    reconciliations: reconcileFolders(plan, resolveDir),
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
 * Resolves one of the plan's directories to the card. Its leading segments name a
 * category (`ES-DE/gamelists/…`, `ROMS/…`); that category's *base* is
 * resolved to whichever location the card actually uses, then the remaining segments walk under it.
 */
function resolvePlanDir(
  format: ExportFormat,
  listing: TargetListing,
  planDir: string,
  baseCache: Map<string, ResolvedDir>,
): ResolvedDir {
  const segments = planDir === '' ? [] : planDir.split('/');
  const category = categoryFor(format, segments);
  if (category === undefined) {
    // No category (e.g. a muOS collection folder) — a plain case-insensitive walk.
    return walkUnder(format, listing, [], false, segments);
  }

  const base = resolveCategoryBase(listing, category, baseCache);
  const rest = segments.slice(category.canonical.split('/').length);
  const under = walkUnder(
    format,
    listing,
    base.path === '' ? [] : base.path.split('/'),
    category.romFolders === true,
    rest,
  );
  return { path: under.path, matched: base.matched && under.matched };
}

/**
 * Picks the card location for a category: among its candidate paths, the most
 * populated one that exists; failing that, the plan's own canonical (which is
 * what turns an empty card into an ordinary first export, §19.7).
 */
function resolveCategoryBase(
  listing: TargetListing,
  category: CategoryLocation,
  cache: Map<string, ResolvedDir>,
): ResolvedDir {
  const cached = cache.get(category.label);
  if (cached !== undefined) {
    return cached;
  }

  let best: { path: string; entries: number } | undefined;
  for (const candidate of category.candidates) {
    const sibling = category.onlyBeside?.[candidate];
    if (sibling !== undefined && !resolvePlainPath(listing, [sibling]).exists) {
      continue;
    }
    const resolved = resolvePlainPath(listing, candidate.split('/'));
    if (!resolved.exists) {
      continue;
    }
    const dir = listing.dirs[resolved.path];
    const entries = (dir?.dirs.length ?? 0) + (dir?.files.length ?? 0);
    if (best === undefined || entries > best.entries) {
      best = { path: resolved.path, entries };
    }
  }

  const result: ResolvedDir =
    best !== undefined
      ? { path: best.path, matched: true }
      : { path: category.canonical, matched: false };
  cache.set(category.label, result);
  return result;
}

/** A plain case-insensitive walk of a candidate path; `exists` only if every segment matched. */
function resolvePlainPath(
  listing: TargetListing,
  segments: readonly string[],
): { path: string; exists: boolean } {
  const cardParts: string[] = [];
  let current: TargetDir | undefined = listing.dirs[''];
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    const child =
      current === undefined ? undefined : current.dirs.find((c) => c.toLowerCase() === lower);
    if (child === undefined) {
      return { path: '', exists: false };
    }
    cardParts.push(child);
    current = listing.dirs[cardParts.join('/')];
  }
  return { path: cardParts.join('/'), exists: true };
}

/**
 * Walks the remaining segments under an already-resolved base. The first segment
 * uses muOS system equivalence when this is a ROM category; every other segment
 * matches case-insensitively, taking the card's spelling and the plan's own where
 * the card has no match.
 */
function walkUnder(
  format: ExportFormat,
  listing: TargetListing,
  baseParts: readonly string[],
  romFolders: boolean,
  rest: readonly string[],
): ResolvedDir {
  const cardParts = [...baseParts];
  let current: TargetDir | undefined = listing.dirs[cardParts.join('/')];
  let matched = true;

  for (let i = 0; i < rest.length; i++) {
    const segment = rest[i]!;
    const child =
      current === undefined
        ? undefined
        : matchChild(format, romFolders && i === 0, current, segment);
    if (child === undefined) {
      matched = false;
      cardParts.push(...rest.slice(i));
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
  byMuosSystem: boolean,
  parent: TargetDir,
  segment: string,
): string | undefined {
  if (byMuosSystem && format === 'muos') {
    return parent.dirs.find((child) => muosFolderEquivalent(child, segment));
  }
  const lower = segment.toLowerCase();
  return parent.dirs.find((child) => child.toLowerCase() === lower);
}

/** The category whose canonical prefix aligns with these plan segments, if any. */
function categoryFor(
  format: ExportFormat,
  segments: readonly string[],
): CategoryLocation | undefined {
  for (const category of CATEGORY_LOCATIONS[format]) {
    const canonical = category.canonical.split('/');
    if (
      canonical.length <= segments.length &&
      canonical.every((part, i) => part.toLowerCase() === segments[i]!.toLowerCase())
    ) {
      return category;
    }
  }
  return undefined;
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
  plan: ExportPlan,
  resolveDir: (dir: string) => ResolvedDir,
): TargetReconciliation[] {
  const reconciliations: TargetReconciliation[] = [];
  const seen = new Set<string>();
  for (const file of plan.files) {
    if (file.role !== 'rom') {
      continue;
    }
    // A grouped disc sits one level further down, in a folder that is not a system's.
    const folder = posixDirname(file.path);
    const parent = posixBasename(folder) === MUOS_DISC_DIRECTORY ? posixDirname(folder) : folder;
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
