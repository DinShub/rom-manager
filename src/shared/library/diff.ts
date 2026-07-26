import type { BiosInventory } from '../bios/bios-inventory';
import { gameKey } from './library-index';
import type { GameRef, IndexedGame, LibraryIndex } from './library-index';
import type { LibraryOrphans, MediaOnlySystem, ScanWarning, SystemEntry } from './model';
import { compareNames } from './paths';

/**
 * The diff engine (task 3.5) and the patch it produces (§5.4).
 *
 * A rescan of a real library changes almost nothing almost every time, so
 * shipping a whole rebuilt index to the renderer to redraw from scratch would
 * be both wasteful and visible — the grid would flash and the user's selection
 * and scroll position would be lost. Instead the main process sends what
 * actually changed and the renderer applies it in place.
 */

export interface LibraryDiff {
  /** The revision this diff applies to; applying it to anything else is a bug. */
  readonly baseRevision: string;
  readonly revision: string;
  readonly scannedAt: string;
  readonly systemsAdded: readonly SystemEntry[];
  readonly systemsRemoved: readonly string[];
  /** Same key, changed contents — a renamed system or a new game count. */
  readonly systemsUpdated: readonly SystemEntry[];
  readonly gamesAdded: readonly IndexedGame[];
  readonly gamesRemoved: readonly GameRef[];
  readonly gamesUpdated: readonly IndexedGame[];
  /**
   * Whole-library lists, replaced rather than diffed — they are small, and
   * only carried at all when they changed.
   */
  readonly emptySystems?: readonly string[];
  readonly mediaOnlySystems?: readonly MediaOnlySystem[];
  readonly orphans?: LibraryOrphans;
  readonly warnings?: readonly ScanWarning[];
  /** The BIOS inventory, replaced wholesale when a BIOS scan or write changed it. */
  readonly bios?: BiosInventory;
}

/** The counts behind "+3 games, −1 removed" (task 3.7). */
export interface LibraryChangeSummary {
  readonly systemsAdded: number;
  readonly systemsRemoved: number;
  readonly gamesAdded: number;
  readonly gamesRemoved: number;
  readonly gamesUpdated: number;
  readonly changed: boolean;
}

export function diffIndexes(previous: LibraryIndex, next: LibraryIndex): LibraryDiff {
  const previousSystems = byKey(previous.systems);
  const nextSystems = byKey(next.systems);

  const systemsAdded: SystemEntry[] = [];
  const systemsUpdated: SystemEntry[] = [];
  for (const [key, system] of nextSystems) {
    const before = previousSystems.get(key);
    if (before === undefined) {
      systemsAdded.push(system);
    } else if (!deepEquals(before, system)) {
      systemsUpdated.push(system);
    }
  }
  const systemsRemoved = [...previousSystems]
    .filter(([key]) => !nextSystems.has(key))
    .map(([, system]) => system.key);

  const gamesAdded: IndexedGame[] = [];
  const gamesUpdated: IndexedGame[] = [];
  const gamesRemoved: GameRef[] = [];

  for (const [key, system] of nextSystems) {
    const before = indexGames(previous, previousSystems.get(key)?.key);
    for (const game of next.games[system.key] ?? []) {
      const existing = before.get(gameKey(game));
      if (existing === undefined) {
        gamesAdded.push(game);
      } else if (!deepEquals(existing, game)) {
        gamesUpdated.push(game);
      }
    }
  }

  for (const [key, system] of previousSystems) {
    const after = indexGames(next, nextSystems.get(key)?.key);
    for (const game of previous.games[system.key] ?? []) {
      if (!after.has(gameKey(game))) {
        gamesRemoved.push({
          system: game.system,
          basename: game.basename,
          romPath: game.romPath,
        });
      }
    }
  }

  return {
    baseRevision: previous.revision,
    revision: next.revision,
    scannedAt: next.scannedAt,
    systemsAdded,
    systemsRemoved,
    systemsUpdated,
    gamesAdded,
    gamesRemoved,
    gamesUpdated,
    ...whenChanged('emptySystems', previous.emptySystems, next.emptySystems),
    ...whenChanged('mediaOnlySystems', previous.mediaOnlySystems, next.mediaOnlySystems),
    ...whenChanged('orphans', previous.orphans, next.orphans),
    ...whenChanged('warnings', previous.warnings, next.warnings),
    ...whenChanged('bios', previous.bios, next.bios),
  };
}

/**
 * Applies a diff to the index the renderer holds (§5.4 step 3).
 *
 * Returns `undefined` when the diff was computed against a different revision.
 * That is not an error the user should see — it means the renderer fell behind
 * (a missed event, a reopened root) and should ask for the whole index instead
 * of patching a base that no longer exists.
 */
export function applyDiff(index: LibraryIndex, diff: LibraryDiff): LibraryIndex | undefined {
  if (index.revision !== diff.baseRevision) {
    return undefined;
  }

  const removedSystems = new Set(diff.systemsRemoved.map(lower));
  const updatedSystems = new Map(diff.systemsUpdated.map((system) => [lower(system.key), system]));
  const systems = [
    ...index.systems
      .filter((system) => !removedSystems.has(lower(system.key)))
      .map((system) => updatedSystems.get(lower(system.key)) ?? system),
    ...diff.systemsAdded,
  ].sort((a, b) => compareNames(a.displayName, b.displayName));

  const games: Record<string, readonly IndexedGame[]> = {};
  for (const [key, list] of Object.entries(index.games)) {
    if (!removedSystems.has(lower(key))) {
      games[key] = list;
    }
  }

  const dropped = new Set(diff.gamesRemoved.map(gameKey));
  const replaced = new Map(diff.gamesUpdated.map((game) => [gameKey(game), game]));
  for (const [key, list] of Object.entries(games)) {
    games[key] = list
      .filter((game) => !dropped.has(gameKey(game)))
      .map((game) => replaced.get(gameKey(game)) ?? game);
  }

  const touched = new Set<string>();
  for (const game of diff.gamesAdded) {
    games[game.system] = [...(games[game.system] ?? []), game];
    touched.add(game.system);
  }
  for (const key of touched) {
    games[key] = [...(games[key] ?? [])].sort((a, b) => compareNames(a.basename, b.basename));
  }

  return {
    ...index,
    revision: diff.revision,
    scannedAt: diff.scannedAt,
    systems,
    games,
    gameCount: systems.reduce((total, system) => total + (games[system.key]?.length ?? 0), 0),
    emptySystems: diff.emptySystems ?? index.emptySystems,
    mediaOnlySystems: diff.mediaOnlySystems ?? index.mediaOnlySystems,
    orphans: diff.orphans ?? index.orphans,
    warnings: diff.warnings ?? index.warnings,
    bios: diff.bios ?? index.bios,
  };
}

export function summariseDiff(diff: LibraryDiff): LibraryChangeSummary {
  const summary = {
    systemsAdded: diff.systemsAdded.length,
    systemsRemoved: diff.systemsRemoved.length,
    gamesAdded: diff.gamesAdded.length,
    gamesRemoved: diff.gamesRemoved.length,
    gamesUpdated: diff.gamesUpdated.length,
  };
  return {
    ...summary,
    changed: Object.values(summary).some((count) => count > 0),
  };
}

export function emptySummary(): LibraryChangeSummary {
  return {
    systemsAdded: 0,
    systemsRemoved: 0,
    gamesAdded: 0,
    gamesRemoved: 0,
    gamesUpdated: 0,
    changed: false,
  };
}

/** The "what changed" line a rescan reports when it finishes (§5.4, task 3.7). */
export function describeChanges(summary: LibraryChangeSummary): string {
  if (!summary.changed) {
    return 'No changes';
  }
  const parts: string[] = [];
  if (summary.systemsAdded > 0) {
    parts.push(`+${summary.systemsAdded} ${plural(summary.systemsAdded, 'system')}`);
  }
  if (summary.gamesAdded > 0) {
    parts.push(`+${summary.gamesAdded} ${plural(summary.gamesAdded, 'game')}`);
  }
  if (summary.gamesRemoved > 0) {
    parts.push(`−${summary.gamesRemoved} removed`);
  }
  if (summary.gamesUpdated > 0) {
    parts.push(`${summary.gamesUpdated} updated`);
  }
  if (summary.systemsRemoved > 0) {
    parts.push(`−${summary.systemsRemoved} ${plural(summary.systemsRemoved, 'system')}`);
  }
  return parts.join(', ');
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

function byKey(systems: readonly SystemEntry[]): Map<string, SystemEntry> {
  return new Map(systems.map((system) => [lower(system.key), system]));
}

function indexGames(index: LibraryIndex, systemKey: string | undefined): Map<string, IndexedGame> {
  const games = systemKey === undefined ? [] : (index.games[systemKey] ?? []);
  return new Map(games.map((game) => [gameKey(game), game]));
}

function whenChanged<K extends string, T>(key: K, previous: T, next: T): Partial<Record<K, T>> {
  return deepEquals(previous, next) ? {} : ({ [key]: next } as Record<K, T>);
}

/**
 * Structural comparison of two JSON values. The index is plain JSON by design,
 * so this is enough to decide "did this entry actually change?" without every
 * caller having to enumerate fields it does not care about.
 */
function deepEquals(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, position) => deepEquals(item, b[position]))
    );
  }

  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    // `{}` and `{ a: undefined }` are the same value to JSON, so treat them so.
    if (!deepEquals(left[key], right[key])) {
      return false;
    }
  }
  return true;
}

function lower(value: string): string {
  return value.toLowerCase();
}
