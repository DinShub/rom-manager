import { identifyInventory } from '../bios/bios-inventory';
import { collectionKey } from './collections';
import { gameKey } from './library-index';
import type { GameRef, IndexedGame, LibraryIndex } from './library-index';
import { ESDE_GAMELISTS_DIRECTORY, ESDE_MEDIA_DIRECTORY } from './model';
import { MEDIA_TYPES } from './media';
import type { MediaType } from './media';
import {
  applyGamelistChanges,
  detectGamelistStyle,
  emptyGamelistDocument,
  gamelistGames,
  hasGamelistRoot,
  parseGamelist,
  serializeGamelist,
} from './gamelist';
import type { GamelistRemoval } from './gamelist';
import type { IpcError } from '../ipc/errors';
import type { MuosPreflight } from '../muos/muos-plan';
import type { LibraryFs } from './fs';
import { gamelistDirectoryFor, libraryLayout } from './layout';
import type { GamelistLocation } from './layout';
import { directoryOf, fileNameOf, pathKey } from './paths';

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

/**
 * Which on-disk contract an export writes (§18). ES-DE's `Roms` +
 * `ES-DE/{downloaded_media,gamelists}` tree, or muOS's `ROMS` + `MUOS/info` tree — the same scope, target,
 * overwrite and progress machinery, only the layout and generated side files
 * differ, so both produce an {@link ExportPlan} and one executor runs it (§18.11).
 */
export type ExportFormat = 'es-de' | 'muos';

/** Whole library, a set of systems, or a hand-picked set of games (task 9.1). */
export type ExportScope =
  | { readonly kind: 'library' }
  | { readonly kind: 'systems'; readonly systems: readonly string[] }
  | { readonly kind: 'games'; readonly games: readonly GameRef[] }
  /**
   * One custom collection (§22.7, task 25.3) — beside "whole library" and
   * "these systems", and crossing systems freely, since a collection does. On
   * muOS it also exports **natively** (§18.4's favourites document with a
   * different name); on ES-DE it only scopes what is written, because ES-DE
   * regenerates its own `collections/` and two writers of one file can only
   * disagree (Q2).
   */
  | { readonly kind: 'collection'; readonly name: string };

/** Where an export is written (task 9.4–9.5; §19 adds `sync`). */
export type ExportTarget =
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'zip'; readonly path: string }
  /**
   * A card already holding part of the library: the task scans it, resolves its
   * layout and writes only the difference into its own folders (§19). The bytes
   * land in a folder exactly as `folder` does; the `sync` kind is what tells the
   * task to scan and rewrite the plan first.
   */
  | { readonly kind: 'sync'; readonly path: string };

/** One file to copy, with the format-relative destination it lands at (task 9.2). */
export interface ExportFile {
  /** Absolute source path from the index. */
  readonly from: string;
  /** POSIX path under the export root, e.g. `Roms/gba/Golden Sun (USA).gba`. */
  readonly path: string;
  readonly role: 'rom' | 'media' | 'bios';
  readonly system: string;
  readonly mediaType?: MediaType;
  /**
   * The file's size in bytes, set for ROMs (the index knows it) so a sync can
   * estimate the bytes it will actually copy (§19.5). Media/BIOS sizes are not
   * indexed, so this is absent for them, exactly as the plan's `romBytes` is.
   */
  readonly bytes?: number;
  /**
   * §22.9 (task 26.1): the longest edge this image is worth keeping on a
   * handheld. Set only for muOS artwork, and only a *ceiling* — the plan cannot
   * know the image's real size (the index does not store it), so the executor
   * decodes it, asks `planImageResize`, and copies the file untouched when it is
   * already smaller. Anything that fails about the re-encode falls back to the
   * byte-for-byte copy, so this can change pixels but never whether a file
   * arrives.
   */
  readonly maxEdge?: number;
}

/**
 * A generated side file — a POSIX destination plus how its text is produced
 * (§18.11). Generalises §9's filtered gamelist so one executor serves both
 * formats: `gamelist` reads and prunes the source; `static` carries its own
 * bytes; `json-merge` is read-modify-written against the target so an existing
 * file's keys survive (§18.4). The executor switches on `kind` in one place
 * instead of growing a branch per format.
 */
export type ExportDocument =
  ExportGamelistDocument | ExportStaticDocument | ExportJsonMergeDocument;

/** ES-DE's filtered `gamelist.xml` — read the source, keep only these games (task 9.3). */
export interface ExportGamelistDocument {
  readonly kind: 'gamelist';
  readonly path: string;
  readonly system: string;
  /** The basenames whose `<game>` entries survive the filter, case as indexed. */
  readonly basenames: readonly string[];
  /**
   * Set only in a sync export (§19.4): the executor **merges** this run's entries
   * into the card's own `gamelist.xml` — keeping the games already on the card —
   * rather than replacing it. Absent for a plain folder/zip export, which writes
   * the filtered list straight out as before.
   */
  readonly mergeTarget?: boolean;
}

/** A document whose full text is decided by the (pure) plan — muOS `.txt`/`.cfg`. */
export interface ExportStaticDocument {
  readonly kind: 'static';
  readonly path: string;
  readonly content: string;
}

/**
 * A flat JSON object merged into whatever the target already holds, so names the
 * user typed on the device — or a previous export — are never clobbered; a key
 * present on both sides is taken from the export only under Overwrite (§18.4).
 */
export interface ExportJsonMergeDocument {
  readonly kind: 'json-merge';
  readonly path: string;
  readonly entries: Readonly<Record<string, string>>;
}

/** Extra choices beyond the scope (§10.7, task 12.8). */
export interface ExportOptions {
  /** Include the BIOS the exported systems need, so the package is playable (§10.7). */
  readonly includeBios?: boolean;
  /**
   * Also carry `bad` and `unknown` BIOS files, under their on-disk names — the
   * "include unidentified BIOS" override for the user who knows better (§10.7).
   * Off by default: a corrupt image is never propagated.
   */
  readonly includeUnidentifiedBios?: boolean;
}

export interface ExportPlan {
  /** Which layout this plan writes (§18.11). */
  readonly format: ExportFormat;
  /** Number of distinct games in scope. */
  readonly games: number;
  /** System keys with at least one exported game, in display order. */
  readonly systems: readonly string[];
  /** Every ROM, media and BIOS file to copy, ROMs first within each system. */
  readonly files: readonly ExportFile[];
  /** The generated side files — gamelists for ES-DE, `.txt`/`.json`/`.cfg` for muOS. */
  readonly documents: readonly ExportDocument[];
  /** How many of `files` are BIOS images — for the wizard's preview (§10.7). */
  readonly biosFiles: number;
  /**
   * The total size of the ROM files, from the index — a preview estimate only.
   * Media sizes are not indexed, so the honest total bytes is measured while
   * copying and reported in the summary (task 9.7), not promised up front.
   */
  readonly romBytes: number;
  /**
   * The muOS preflight (§18.9) — how each system resolves, what is renamed,
   * merged, unsupported or skipped. Present only when `format` is `muos`.
   */
  readonly muos?: MuosPreflight;
}

export const EXPORT_ROMS_DIRECTORY = 'Roms';
/**
 * Media and gamelists go where ES-DE itself keeps them: its application data
 * folder, `ES-DE/`. That is deliberately *not* the library's own `Data/` and
 * `gamelists/` (§2) — nothing on a device looks for those names, so frontends
 * that read an ES-DE folder (ES-DE, Cocoon) would find the ROMs but no artwork.
 */
export const EXPORT_DATA_DIRECTORY = ESDE_MEDIA_DIRECTORY;
export const EXPORT_GAMELISTS_DIRECTORY = ESDE_GAMELISTS_DIRECTORY;
export const EXPORT_BIOS_DIRECTORY = 'BIOS';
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
  } else if (scope.kind === 'collection') {
    const key = collectionKey(scope.name);
    for (const system of index.systems) {
      for (const game of index.games[system.key] ?? []) {
        if ((game.metadata.collections ?? []).some((entry) => collectionKey(entry) === key)) {
          wanted.add(gameKey(game));
        }
      }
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

/** Builds the full export plan for a scope (tasks 9.1–9.3, 12.8). */
export function planExport(
  index: LibraryIndex,
  scope: ExportScope,
  options: ExportOptions = {},
): ExportPlan {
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
      bytes: game.romSize,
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

  const documents: ExportDocument[] = orderedSystems.map((system) => ({
    kind: 'gamelist',
    system,
    path: posix(EXPORT_GAMELISTS_DIRECTORY, system, GAMELIST_FILE_NAME),
    basenames: basenamesBySystem.get(system) ?? [],
  }));

  // BIOS ride along as ordinary files with a `BIOS/<name>` destination, so the
  // executor copies them like any other; the plan only decides which (§10.7).
  const biosFiles = options.includeBios
    ? planBiosFiles(
        index,
        new Set(orderedSystems.map((key) => key.toLowerCase())),
        scope.kind === 'library',
        options,
      )
    : [];
  files.push(...biosFiles);

  return {
    format: 'es-de',
    games: games.length,
    systems: orderedSystems,
    files,
    documents,
    biosFiles: biosFiles.length,
    romBytes,
  };
}

/**
 * The BIOS files to carry, scoped to the exported systems (§10.7).
 *
 * A whole-library export ships the whole identified set; a scoped one ships only
 * the BIOS the systems it contains need. Identified files (present or misnamed)
 * travel under their **canonical** name, so the package is directly usable —
 * de-duplicated by that destination, a correctly-named copy winning a misnamed
 * one. `bad`/`unknown` files are skipped unless the override asks for them, so a
 * corrupt image is never propagated.
 */
export function planBiosFiles(
  index: LibraryIndex,
  exportedSystems: ReadonlySet<string>,
  allSystems: boolean,
  options: ExportOptions,
  /** The POSIX directory BIOS lands under — `BIOS` for ES-DE, `MUOS/bios` for muOS (§18.6). */
  biosDirectory: string = EXPORT_BIOS_DIRECTORY,
): ExportFile[] {
  const inventory = index.bios;
  if (inventory === undefined) {
    return [];
  }

  const priority = { present: 0, misnamed: 1, bad: 2, unknown: 3 } as const;
  const ordered = identifyInventory(inventory).sort(
    (a, b) => priority[a.state] - priority[b.state],
  );

  const files: ExportFile[] = [];
  const claimed = new Set<string>();
  for (const file of ordered) {
    const identified = file.state === 'present' || file.state === 'misnamed';
    if (identified && file.requirement !== undefined) {
      const system = file.requirement.system;
      if (!allSystems && !exportedSystems.has(system.toLowerCase())) {
        continue;
      }
      const destination = posix(biosDirectory, file.requirement.filename);
      if (claimed.has(destination.toLowerCase())) {
        continue; // a correctly-named copy already claimed this name
      }
      claimed.add(destination.toLowerCase());
      files.push({ from: file.file.path, path: destination, role: 'bios', system });
    } else if (options.includeUnidentifiedBios && !identified) {
      const destination = posix(biosDirectory, file.name);
      if (claimed.has(destination.toLowerCase())) {
        continue;
      }
      claimed.add(destination.toLowerCase());
      files.push({
        from: file.file.path,
        path: destination,
        role: 'bios',
        system: file.requirement?.system ?? '',
      });
    }
  }
  return files;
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

/**
 * Merges this run's filtered gamelist into the one already on the card (§19.4).
 *
 * The card is the authority on what it holds — a prior export, and any names the
 * user typed on the device — so its `<game>` entries and its whole layout are
 * kept, and this run's entries are unioned in: a game the card lacks is added,
 * and a game it already has is left alone unless *Overwrite* rewrites it in place
 * (which keeps that entry's foreign elements too, §6). A card with no gamelist
 * for the system yet takes the filtered source list verbatim, so a system new to
 * the card is byte-for-byte a first export (§19.7) with its foreign fields intact.
 *
 * `runText` is what {@link filterGamelist} produced for this run; `cardText` is
 * the card's current file, or `undefined` when it has none.
 */
export function mergeGamelists(
  cardText: string | undefined,
  runText: string,
  overwrite: boolean,
): string {
  if (cardText === undefined || cardText.trim() === '') {
    return runText;
  }
  const card = parseGamelist(cardText);
  if (!hasGamelistRoot(card.document)) {
    // M12: replacing it would drop every game the card holds, unseen.
    const error: IpcError = {
      code: 'io',
      message:
        'The gamelist already on the target has no <gameList> this app can read, so it was ' +
        'left untouched and nothing was merged into it. Check its format and encoding.',
    };
    throw error;
  }
  const held = new Set(card.entries.map((entry) => entry.basename.toLowerCase()));
  const run = parseGamelist(runText);

  // M6: each `<game>` goes across whole — `altemulator`, `completed`, another
  // tool's fields — not as only the fields this app manages.
  const writes = gamelistGames(run.document)
    .filter(({ entry }) => overwrite || !held.has(entry.basename.toLowerCase()))
    .map(({ entry, element }) => ({
      fileName: fileNameOf(entry.path),
      metadata: entry.metadata,
      carry: element,
    }));

  return serializeGamelist(
    applyGamelistChanges(card.document, { writes }),
    detectGamelistStyle(cardText),
  );
}

/**
 * Why an export may not be written to `target`, or `undefined` when it may (M7).
 *
 * An export writes `gamelists/<system>/gamelist.xml` filtered to the games it
 * carries. Aimed at the library's own folder with Overwrite on, that replaced
 * the library's real gamelists with a subset of themselves — ROMs and media
 * were guarded by "same file, skip", documents were not, and no `.bak` was
 * kept. So a target that is, contains, or sits inside the library's `Roms`
 * folder or the folder its gamelists live in is refused outright, before
 * anything is planned or written.
 */
export function exportTargetConflict(
  fs: LibraryFs,
  rootPath: string,
  gamelistLocation: GamelistLocation,
  target: ExportTarget,
): string | undefined {
  const layout = libraryLayout(fs, rootPath);
  // `<folder>/<system>/gamelist.xml` — the folder above any one system's.
  const gamelists = directoryOf(gamelistDirectoryFor(fs, layout, 'system', gamelistLocation));
  // A library opened from an ES-DE export keeps its gamelists here instead.
  const esdeGamelists = fs.join(rootPath, ...ESDE_GAMELISTS_DIRECTORY.split('/'));
  // Its media folder too: with the gamelists kept beside the media, that is where
  // they are.
  const esdeMedia = fs.join(rootPath, ...ESDE_MEDIA_DIRECTORY.split('/'));
  const destination = resolvedKey(target.path);
  const under = (path: string, folder: string): boolean =>
    path.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
  const overlaps = (protectedPath: string): boolean => {
    const guarded = resolvedKey(protectedPath);
    return destination === guarded || under(destination, guarded) || under(guarded, destination);
  };
  if (![layout.romsPath, gamelists, layout.dataPath, esdeGamelists, esdeMedia].some(overlaps)) {
    return undefined;
  }
  return (
    `“${target.path}” overlaps this library’s own ROM, media or gamelist folders. Exporting there ` +
    'would overwrite the library’s gamelists with only the exported games, so choose a ' +
    'folder outside the library.'
  );
}

/** `pathKey` with `.`, `..` and doubled separators worked out, so no spelling slips past. */
function resolvedKey(path: string): string {
  const key = pathKey(path);
  const root = /^\/{0,2}/.exec(key)![0];
  const segments: string[] = [];
  for (const segment of key.slice(root.length).split('/')) {
    if (segment === '..') {
      // Never above the drive or the root, as the filesystem has it.
      if (segments.length > (root === '' ? 1 : 0)) {
        segments.pop();
      }
    } else if (segment !== '' && segment !== '.') {
      segments.push(segment);
    }
  }
  return root + segments.join('/');
}

/** Joins segments with `/` — a zip entry name, and the split key for a folder copy. */
export function posix(...segments: string[]): string {
  return segments.join('/');
}
