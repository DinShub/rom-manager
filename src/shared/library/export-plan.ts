import { gameKey } from './library-index';
import type { GameRef, IndexedGame, LibraryIndex } from './library-index';
import { MEDIA_TYPES } from './media';
import type { MediaType } from './media';
import {
  applyGamelistChanges,
  detectGamelistStyle,
  emptyGamelistDocument,
  parseGamelist,
  serializeGamelist,
} from './gamelist';
import type { GamelistRemoval } from './gamelist';
import { fileNameOf } from './paths';

/**
 * Planning an export (§9, tasks 9.1–9.3).
 *
 * Everything that decides *what* an export contains — which ROMs and media files
 * are copied, where each lands in the ES-DE tree, and which gamelist entries come
 * with them — is here, pure and Node-free, so it is unit-testable and so the
 * renderer's wizard can preview the very plan the main process will run (its
 * counts and byte estimate) without a round trip, exactly as the ROM operations
 * do (§8.4).
 *
 * The plan does not touch the filesystem. Copying the bytes, streaming the zip,
 * skipping what already exists and reporting progress is the executor's job
 * (`electron/library/exporter.ts`, task 9.4–9.7); reading each source gamelist
 * so {@link filterGamelist} can prune it is the executor's too. This file only
 * decides the shape of the result.
 */

/** Whole library, a set of systems, or a hand-picked set of games (task 9.1). */
export type ExportScope =
  | { readonly kind: 'library' }
  | { readonly kind: 'systems'; readonly systems: readonly string[] }
  | { readonly kind: 'games'; readonly games: readonly GameRef[] };

/** Where an export is written (task 9.4–9.5). */
export type ExportTarget =
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'zip'; readonly path: string };

/** One file to copy, with the ES-DE-relative destination it lands at (task 9.2). */
export interface ExportFile {
  /** Absolute source path from the index. */
  readonly from: string;
  /** POSIX path under the export root, e.g. `Roms/gba/Golden Sun (USA).gba`. */
  readonly path: string;
  readonly role: 'rom' | 'media';
  readonly system: string;
  readonly mediaType?: MediaType;
}

/**
 * How to build one system's filtered `gamelist.xml` in the export (task 9.3).
 * The executor reads the system's source gamelist and hands it, with these
 * basenames, to {@link filterGamelist} — keeping only the exported games'
 * entries and everything else the file holds.
 */
export interface ExportGamelistPlan {
  readonly system: string;
  /** POSIX path under the export root: `gamelists/<system>/gamelist.xml`. */
  readonly path: string;
  /** The basenames whose `<game>` entries survive the filter, case as indexed. */
  readonly basenames: readonly string[];
}

export interface ExportPlan {
  /** Number of distinct games in scope. */
  readonly games: number;
  /** System keys with at least one exported game, in display order. */
  readonly systems: readonly string[];
  /** Every ROM and media file to copy, ROMs first within each system. */
  readonly files: readonly ExportFile[];
  readonly gamelists: readonly ExportGamelistPlan[];
  /**
   * The total size of the ROM files, from the index — a preview estimate only.
   * Media sizes are not indexed, so the honest total bytes is measured while
   * copying and reported in the summary (task 9.7), not promised up front.
   */
  readonly romBytes: number;
}

export const EXPORT_ROMS_DIRECTORY = 'Roms';
export const EXPORT_DATA_DIRECTORY = 'Data';
export const EXPORT_GAMELISTS_DIRECTORY = 'gamelists';
const GAMELIST_FILE_NAME = 'gamelist.xml';

/**
 * Expands a scope to the concrete games it covers, grouped by system in display
 * order and de-duplicated. A `games` scope naming an entry no longer in the
 * index simply drops it — a selection can go stale between choosing and
 * exporting, and half a plan beats a hard failure.
 */
export function resolveExportGames(index: LibraryIndex, scope: ExportScope): IndexedGame[] {
  const systems = new Map(index.systems.map((system) => [system.key.toLowerCase(), system]));
  const wanted = new Set<string>();

  if (scope.kind === 'games') {
    for (const ref of scope.games) {
      wanted.add(gameKey(ref));
    }
  } else if (scope.kind === 'systems') {
    const keys = new Set(scope.systems.map((key) => key.toLowerCase()));
    for (const system of index.systems) {
      if (keys.has(system.key.toLowerCase())) {
        for (const game of index.games[system.key] ?? []) {
          wanted.add(gameKey(game));
        }
      }
    }
  }

  const seen = new Set<string>();
  const games: IndexedGame[] = [];
  // Walk systems in the index's own (display) order so the plan is deterministic.
  for (const system of index.systems) {
    for (const game of index.games[system.key] ?? []) {
      const key = gameKey(game);
      if (scope.kind !== 'library' && !wanted.has(key)) {
        continue;
      }
      if (systems.has(game.system.toLowerCase()) && !seen.has(key)) {
        seen.add(key);
        games.push(game);
      }
    }
  }
  return games;
}

/** Builds the full export plan for a scope (tasks 9.1–9.3). */
export function planExport(index: LibraryIndex, scope: ExportScope): ExportPlan {
  const games = resolveExportGames(index, scope);

  const files: ExportFile[] = [];
  const basenamesBySystem = new Map<string, string[]>();
  const orderedSystems: string[] = [];
  let romBytes = 0;

  for (const game of games) {
    if (!basenamesBySystem.has(game.system)) {
      basenamesBySystem.set(game.system, []);
      orderedSystems.push(game.system);
    }
    basenamesBySystem.get(game.system)!.push(game.basename);

    files.push({
      from: game.romPath,
      path: posix(EXPORT_ROMS_DIRECTORY, game.system, fileNameOf(game.romPath)),
      role: 'rom',
      system: game.system,
    });
    romBytes += game.romSize;

    for (const type of MEDIA_TYPES) {
      const source = game.media[type];
      if (source !== undefined) {
        files.push({
          from: source,
          path: posix(EXPORT_DATA_DIRECTORY, game.system, type, fileNameOf(source)),
          role: 'media',
          system: game.system,
          mediaType: type,
        });
      }
    }
  }

  const gamelists: ExportGamelistPlan[] = orderedSystems.map((system) => ({
    system,
    path: posix(EXPORT_GAMELISTS_DIRECTORY, system, GAMELIST_FILE_NAME),
    basenames: basenamesBySystem.get(system) ?? [],
  }));

  return { games: games.length, systems: orderedSystems, files, gamelists, romBytes };
}

/**
 * Prunes a system's `gamelist.xml` to only the exported games (task 9.3).
 *
 * The source file is the authority — every edit and scrape already writes
 * straight to it — so an exported entry is kept *verbatim*, including the
 * elements this app does not manage (§6): other scrapers' fields, comments,
 * `<folder>` entries and `<alternativeEmulator>` all travel with it. Only the
 * `<game>` entries whose basename is not in `keepBasenames` are dropped, which
 * is what turns a whole library's gamelist into a favourites-only one. A system
 * with no readable source file gets a fresh, empty gamelist.
 */
export function filterGamelist(
  sourceText: string | undefined,
  keepBasenames: readonly string[],
): string {
  const keep = new Set(keepBasenames.map((name) => name.toLowerCase()));
  const parsed = sourceText === undefined ? undefined : parseGamelist(sourceText);
  const base = parsed?.document ?? emptyGamelistDocument();

  const removals: GamelistRemoval[] = (parsed?.entries ?? [])
    .filter((entry) => !keep.has(entry.basename.toLowerCase()))
    .map((entry) => ({ fileName: fileNameOf(entry.path) }));

  const document = applyGamelistChanges(base, { removals });
  return serializeGamelist(document, detectGamelistStyle(sourceText));
}

/** Joins segments with `/` — a zip entry name, and the split key for a folder copy. */
function posix(...segments: string[]): string {
  return segments.join('/');
}
