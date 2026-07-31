import { CORE_TABLE, coreRecommendationFor } from './core-table';

/**
 * The core inventory and its audit (§21.3, task 21.2).
 *
 * Given what an install actually holds and which systems the library actually
 * has, this decides which systems are already served, which still need a core,
 * and which are standalone-only and were never a gap. Pure and Node-free — the
 * `readdir` that produces the inventory lives in `electron/launch`, the same
 * split as `target-scanner.ts` and its pure `target-scan.ts` (§19.2).
 *
 * The rule the whole feature turns on: **coverage means *any* acceptable core,
 * not the recommended one.** That is what stops the redundant download the launch
 * path performs today — an install with `nestopia` for NES is covered, and
 * fetching `mesen` on top of it would be the app rearranging someone's working
 * install for no reason.
 *
 * And, as everywhere else (§18.2): what the table cannot attribute is **reported,
 * never hidden**. The bundled table is a snapshot; the user's install is the
 * authority on what it contains.
 */

/** One `*_libretro.dll` found in `<root>/cores`. */
export interface InstalledCore {
  /** The buildbot basename — `mgba`, from `mgba_libretro.dll`. */
  readonly core: string;
  /** The file as it is actually named on disk. */
  readonly fileName: string;
  readonly sizeBytes?: number;
  /** Epoch milliseconds, for "installed on" in the UI. */
  readonly modifiedAtMs?: number;
}

/** A library system the audit is asked about, with what the index already knows. */
export interface AuditSystem {
  readonly system: string;
  readonly games?: number;
}

/**
 * - `covered` — at least one installed core can run it. **Nothing is downloaded.**
 * - `uncovered` — the table knows cores for it and none is installed: a picker row.
 * - `standalone` — the table has no managed core at all (PS2, GameCube, 3DS…,
 *   §11.3). Never counted as a gap and never offered a download.
 */
export type CoreCoverage = 'covered' | 'uncovered' | 'standalone';

export interface CoreAuditRow {
  readonly system: string;
  readonly games?: number;
  readonly coverage: CoreCoverage;
  /** The table's recommendation, when it has one. */
  readonly recommended?: string;
  /** Installed cores that can run this system, recommendation first (§21.3). */
  readonly installed: readonly string[];
  /** Everything the picker may offer: recommendation + alternates + installed that fit. */
  readonly options: readonly string[];
  /** What an uncovered row defaults to fetching — the recommendation. */
  readonly download?: string;
}

export interface CoreAudit {
  readonly rows: readonly CoreAuditRow[];
  readonly covered: number;
  readonly uncovered: number;
  readonly standalone: number;
  /**
   * Installed cores the table cannot attribute to any system in this library —
   * `dolphin_libretro.dll`, or a core for a system the user does not own. Stated
   * plainly, never treated as wrong (§21.3).
   */
  readonly unrecognised: readonly string[];
  /** How many cores are installed in total, recognised or not. */
  readonly installedCount: number;
}

/**
 * A rough per-core download size for the picker's "~180 MB" line. Real libretro
 * core archives run from under a megabyte to a few tens; this is an **estimate**
 * the UI presents as one, not a promise — the app never learns the real size
 * without asking the buildbot, which it does not do just to draw a label.
 */
export const APPROX_CORE_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** `core → systems`, built once from `CORE_TABLE` (many-to-many — §21.3). */
const SYSTEMS_BY_CORE: ReadonlyMap<string, readonly string[]> = buildCoreIndex();

function buildCoreIndex(): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const entry of CORE_TABLE) {
    for (const core of [entry.core, ...(entry.alternates ?? [])]) {
      if (core === undefined) {
        continue;
      }
      const systems = index.get(core) ?? [];
      systems.push(entry.system);
      index.set(core, systems);
    }
  }
  return index;
}

/** The systems a core can run, according to the bundled table. */
export function systemsForCore(core: string): readonly string[] {
  return SYSTEMS_BY_CORE.get(core.trim().toLowerCase()) ?? [];
}

/** True when the bundled table says this core runs this system. */
export function coreCoversSystem(core: string, system: string): boolean {
  const key = system.trim().toLowerCase();
  return systemsForCore(core).some((each) => each.toLowerCase() === key);
}

/**
 * Every core the picker may offer for a system (§21.4): the recommendation, its
 * listed alternates, any installed core the table maps to this system, and any
 * installed core the table cannot map to **anything** — a fork, a nightly, a core
 * newer than this snapshot of the table. `quicknes` is the case that matters: it
 * runs NES perfectly well and the table has never listed it, so it must be
 * selectable rather than shadowed by a table that has never seen it.
 *
 * An installed core the table attributes to *other* systems is deliberately not
 * offered — `snes9x` is not an NES option just because it happens to be there.
 */
export function coreOptionsFor(
  system: string,
  installed: readonly InstalledCore[] = [],
): readonly string[] {
  const recommendation = coreRecommendationFor(system);
  if (recommendation?.core === undefined) {
    return [];
  }
  const options = [recommendation.core, ...(recommendation.alternates ?? [])];
  for (const entry of installed) {
    const known = systemsForCore(entry.core);
    const offerable = known.length === 0 || coreCoversSystem(entry.core, system);
    if (offerable && !options.includes(entry.core)) {
      options.push(entry.core);
    }
  }
  return options;
}

/** Classifies every library system against what the install already holds (§21.3). */
export function auditCores(
  installed: readonly InstalledCore[],
  systems: readonly AuditSystem[],
): CoreAudit {
  const present = new Set(installed.map((entry) => entry.core.toLowerCase()));
  const rows: CoreAuditRow[] = [];
  const attributed = new Set<string>();
  const seen = new Set<string>();

  for (const candidate of systems) {
    const system = candidate.system.trim();
    const key = system.toLowerCase();
    if (system === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);

    const recommendation = coreRecommendationFor(system);
    const games = candidate.games;
    if (recommendation?.core === undefined) {
      // Standalone-preferred, or a system the table simply does not know. Either
      // way there is no managed core to fetch, so it is never a gap (§11.3).
      rows.push({
        system,
        ...(games === undefined ? {} : { games }),
        coverage: 'standalone',
        installed: [],
        options: [],
      });
      continue;
    }

    const options = coreOptionsFor(system, installed);
    // Coverage comes only from cores the **table** attributes to this system:
    // an unknown core is offerable (above) but never evidence that the system is
    // already served. Recommendation first, which is what lets the UI say
    // "served by nestopia" rather than pretending the system is missing one.
    const installedHere = options.filter(
      (core) => present.has(core.toLowerCase()) && coreCoversSystem(core, system),
    );
    for (const core of installedHere) {
      attributed.add(core.toLowerCase());
    }

    rows.push({
      system,
      ...(games === undefined ? {} : { games }),
      coverage: installedHere.length > 0 ? 'covered' : 'uncovered',
      recommended: recommendation.core,
      installed: installedHere,
      options,
      ...(installedHere.length > 0 ? {} : { download: recommendation.core }),
    });
  }

  const unrecognised = installed
    .filter((entry) => !attributed.has(entry.core.toLowerCase()))
    .map((entry) => entry.core);

  return {
    rows,
    covered: rows.filter((row) => row.coverage === 'covered').length,
    uncovered: rows.filter((row) => row.coverage === 'uncovered').length,
    standalone: rows.filter((row) => row.coverage === 'standalone').length,
    unrecognised,
    installedCount: installed.length,
  };
}

/** One picker row as the user left it — a system, its chosen core, its toggle. */
export interface CoreDownloadRow {
  readonly system: string;
  /** The select's value; absent means this row has nothing to fetch. */
  readonly core?: string;
  /** The include toggle, on by default. */
  readonly include?: boolean;
  /** True when the chosen core is already installed — chosen, but not a download. */
  readonly present?: boolean;
}

export interface CoreDownloadPlan {
  /** Systems that will end up with a core — "7 systems". */
  readonly systems: number;
  /** The **deduplicated** set actually fetched — "5 downloads" (§21.4). */
  readonly cores: readonly string[];
  /** Chosen cores already in the install, so nothing is re-fetched for them. */
  readonly alreadyInstalled: readonly string[];
  /** A rough total for the "~180 MB" line; an estimate, and shown as one. */
  readonly estimatedBytes: number;
  /** What `library:prepare-launch` is handed — one entry per included system. */
  readonly selection: readonly { readonly system: string; readonly core: string }[];
}

/**
 * The download set for a picker's rows (§21.4). Deduplicated by core name,
 * because one core serves several systems — `genesis_plus_gx` alone covers seven,
 * which is why "7 systems" and "5 downloads" are different numbers and both are
 * worth saying before anything runs.
 */
export function plannedCoreDownloads(rows: readonly CoreDownloadRow[]): CoreDownloadPlan {
  const selection: { system: string; core: string }[] = [];
  const cores: string[] = [];
  const alreadyInstalled: string[] = [];
  const seenSystems = new Set<string>();

  for (const row of rows) {
    const system = row.system.trim();
    const core = row.core?.trim();
    if (system === '' || core === undefined || core === '' || row.include === false) {
      continue;
    }
    const systemKey = system.toLowerCase();
    if (seenSystems.has(systemKey)) {
      continue;
    }
    seenSystems.add(systemKey);
    selection.push({ system, core });

    if (row.present === true) {
      if (!alreadyInstalled.includes(core)) {
        alreadyInstalled.push(core);
      }
      continue;
    }
    if (!cores.includes(core)) {
      cores.push(core);
    }
  }

  return {
    systems: selection.length,
    cores,
    alreadyInstalled,
    estimatedBytes: cores.length * APPROX_CORE_DOWNLOAD_BYTES,
    selection,
  };
}

/** The picker's rows: uncovered first (the work), then covered, then standalone. */
export function pickerRows(audit: CoreAudit): readonly CoreAuditRow[] {
  const order: Record<CoreCoverage, number> = { uncovered: 0, covered: 1, standalone: 2 };
  return [...audit.rows].sort(
    (a, b) => order[a.coverage] - order[b.coverage] || a.system.localeCompare(b.system),
  );
}
