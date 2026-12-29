import { parseBiosInventory } from '../bios/bios-inventory';
import type { BiosInventory } from '../bios/bios-inventory';
import { isMediaType } from './media';
import type { MediaType } from './media';
import { isScanWarningCode } from './model';
import { deriveScrapeState } from './scrape-state';
import type {
  GameEntry,
  GamelistSource,
  LibraryOrphans,
  MediaOnlySystem,
  ScanResult,
  ScanWarning,
  ScannedGame,
  SystemEntry,
} from './model';
import { compareNames, pathKey } from './paths';

/**
 * The persisted library index (§5.1–§5.2, tasks 3.1–3.4).
 *
 * Once a first scan has run this file *is* the library as far as the UI is
 * concerned: complete enough to render all three panes without a single
 * filesystem call. Everything here is plain JSON and Node-free, so the same
 * code builds the index in the main process and patches it in the renderer.
 */

/**
 * Bumped whenever the shape below changes incompatibly. An index written by an
 * older version is discarded rather than migrated — a rescan is cheap, and a
 * half-understood index is worse than no index (§5.4).
 *
 * **3** adds the `bios` section (§10.5, task 12.4): a bump invalidates every
 * stored index, so the next start rebuilds and picks the new shape up.
 *
 * **4** is §23.13's artefact exclusion (task 27.2). Nothing about the *shape*
 * changed — what changed is which files belong in it, and a library that was
 * indexed inside a Syncthing folder is carrying conflict copies as games right
 * now. Those only leave on a rescan, so the bump is the rescan: discarding the
 * stored index is the cheapest way to be sure nobody keeps a phantom game
 * because their library happened to be scanned by the previous version.
 */
export const INDEX_SCHEMA_VERSION = 4;

/** Sub-directory of `userData` holding one index per library root (§5.1). */
export const INDEX_DIRECTORY_NAME = 'indexes';

export interface IndexedGame extends GameEntry {
  /** Lower-cased ROM extension including the dot. */
  readonly extension: string;
  /** With `romSize`, the whole basis for "did this file change?" (§5.5). */
  readonly romMtimeMs: number;
  readonly mediaMtimeMs: Partial<Record<MediaType, number>>;
}

export interface LibraryIndex {
  readonly schemaVersion: number;
  readonly rootPath: string;
  /**
   * Identifies this exact content. A diff names the revision it applies to, so
   * a renderer holding a different one asks for the whole index instead of
   * silently patching the wrong base.
   */
  readonly revision: string;
  readonly scannedAt: string;
  readonly systems: readonly SystemEntry[];
  /** Keyed by system key; each list sorted by basename. */
  readonly games: Readonly<Record<string, readonly IndexedGame[]>>;
  readonly gameCount: number;
  readonly emptySystems: readonly string[];
  readonly mediaOnlySystems: readonly MediaOnlySystem[];
  readonly orphans: LibraryOrphans;
  readonly warnings: readonly ScanWarning[];
  /**
   * The BIOS folder inventory (§10.5, task 12.4). Absent until a BIOS scan has
   * run; carried across a ROM rescan untouched, since a ROM scan never looks at
   * it, and replaced wholesale by a BIOS scan or a `BiosStore` write.
   */
  readonly bios?: BiosInventory;
}

/**
 * The `.meta.json` sidecar (§5.1) — describes an index without parsing the
 * megabytes next to it, and makes the folder hand-readable when an index has
 * to be deleted by hand.
 */
export interface LibraryIndexMeta {
  readonly schemaVersion: number;
  readonly rootPath: string;
  readonly revision: string;
  readonly scannedAt: string;
  readonly systemCount: number;
  readonly gameCount: number;
  /** How long the scan that produced this index took. */
  readonly durationMs: number;
  readonly appVersion?: string;
}

/** Identifies a game inside an index. `romPath` is the identity; the rest labels it. */
export interface GameRef {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
}

/**
 * The file name for a root's index, without extension (§5.1).
 *
 * FNV-1a over the case-folded path: short, stable across sessions, and free of
 * anything the filesystem would object to. It is not a security hash — the
 * `.meta.json` sidecar carries the real path, and a collision would at worst
 * cost one extra full scan, since the loader rejects an index whose recorded
 * root does not match.
 */
export function indexKeyForRoot(rootPath: string): string {
  const normalised = pathKey(rootPath);
  let hash = 0xcbf29ce484222325n;
  for (let position = 0; position < normalised.length; position++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(normalised.charCodeAt(position))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

/** Stable identity of a game within its system, case-folded for Windows. */
export function gameKey(game: Pick<IndexedGame, 'romPath'> | GameRef): string {
  return pathKey(game.romPath);
}

export interface MergeScanOptions {
  readonly revision: string;
  /**
   * The system keys the scan covered. Absent means the whole library; anything
   * else is a per-system rescan (3.9), where systems outside the scope must
   * survive untouched rather than look like they were deleted.
   */
  readonly scope?: readonly string[];
  /**
   * Games the app itself patched after this scan began reading the disk, and
   * the live index those patches are in (M4). For each of them the index wins
   * outright — present with its patched metadata and media, or absent if a
   * patch removed it — because the scan's view of that game may predate the
   * write. Without this, a scrape or an edit made during the startup scan was
   * reverted by the scan's commit, its `<game>` read before the write landed.
   */
  readonly patchedDuringScan?: {
    readonly keys: ReadonlySet<string>;
    readonly index: LibraryIndex | undefined;
  };
}

/**
 * The game keys a patch adds, replaces or removes — what a scan running at the
 * same time must not overrule (M4, see {@link MergeScanOptions.patchedDuringScan}).
 */
export function patchedGameKeys(patch: IndexPatch): string[] {
  return [...(patch.upsertGames ?? []), ...(patch.removeGames ?? [])].map(gameKey);
}

/**
 * Folds a fresh scan into the previous index (tasks 3.4, 3.5's input).
 *
 * The carry-over rule is the whole point of an incremental rescan:
 *
 * - `metadata` is keyed by basename in `gamelist.xml`, so a scan that managed
 *   to read the gamelist re-derives it — surviving even a ROM whose bytes
 *   changed — and only a gamelist that could *not* be read carries the
 *   previous metadata forward (§6, task 4.1).
 * - `hashes` are derived from the bytes, so they survive only while size *and*
 *   mtime are untouched — that is what §5.5 means by "hashes for unchanged
 *   files are reused", and re-hashing a full console set is minutes of work.
 * - `scrapeState` follows from both, except for the scraper's own verdicts,
 *   which no amount of looking at the filesystem could reach again.
 *
 * Passing `previous: undefined` makes this a first scan (§5.3).
 */
export function mergeScan(
  previous: LibraryIndex | undefined,
  scan: ScanResult,
  options: MergeScanOptions,
): LibraryIndex {
  const scope = options.scope === undefined ? undefined : new Set(options.scope.map(lower));
  const inScope = (key: string): boolean => scope === undefined || scope.has(lower(key));
  const carried = previous !== undefined && scope !== undefined;

  const systems = [
    ...(carried ? previous.systems.filter((system) => !inScope(system.key)) : []),
    ...scan.systems,
  ];

  // Indexed up front: a rescan of a full console set looks every one of
  // thousands of games up, and a scan-sized linear search each time is the
  // difference between a rescan you do not notice and one you do.
  const before = new Map<string, Map<string, IndexedGame>>();
  for (const [key, list] of Object.entries(previous?.games ?? {})) {
    before.set(lower(key), new Map(list.map((game) => [gameKey(game), game])));
  }

  const games: Record<string, readonly IndexedGame[]> = {};
  if (carried) {
    for (const [key, list] of Object.entries(previous.games)) {
      if (!inScope(key)) {
        games[key] = list;
      }
    }
  }
  for (const [key, list] of Object.entries(scan.games)) {
    const known = before.get(lower(key));
    games[key] = list.map((game) => carryOver(game, known?.get(gameKey(game))));
  }
  keepPatchedGames(games, systems, inScope, options.patchedDuringScan);
  const listed = new Set(systems.map((system) => lower(system.key)));

  return finalise({
    schemaVersion: INDEX_SCHEMA_VERSION,
    rootPath: scan.rootPath,
    revision: options.revision,
    scannedAt: scan.scannedAt,
    systems,
    games,
    gameCount: 0,
    emptySystems: [
      ...(carried ? previous.emptySystems.filter((key) => !inScope(key)) : []),
      ...scan.emptySystems,
    ].filter((key) => !listed.has(lower(key))),
    mediaOnlySystems: [
      ...(carried ? previous.mediaOnlySystems.filter((entry) => !inScope(entry.key)) : []),
      ...scan.mediaOnlySystems,
    ].filter((entry) => !listed.has(lower(entry.key))),
    orphans: {
      media: [
        ...(carried ? previous.orphans.media.filter((entry) => !inScope(entry.system)) : []),
        ...scan.orphans.media,
      ],
      gamelistEntries: [
        ...(carried
          ? previous.orphans.gamelistEntries.filter((entry) => !inScope(entry.system))
          : []),
        ...scan.orphans.gamelistEntries,
      ],
    },
    warnings: [
      // A scoped rescan cannot re-derive warnings about systems it never looked
      // at, so those are kept as they were.
      ...(carried
        ? previous.warnings.filter(
            (warning) => warning.system !== undefined && !inScope(warning.system),
          )
        : []),
      ...scan.warnings,
    ],
    // A ROM scan never touches the BIOS folder, so its inventory is carried
    // forward as-is; a rebuild (no previous) drops it for the next BIOS scan to
    // rebuild (§10.5, task 12.4).
    ...(previous?.bios === undefined ? {} : { bios: previous.bios }),
  });
}

/** What the app itself changed, applied without a rescan (task 3.10). */
export interface IndexPatch {
  /** Added, or replaced when a game with the same `romPath` is already indexed. */
  readonly upsertGames?: readonly IndexedGame[];
  readonly removeGames?: readonly GameRef[];
  readonly upsertSystems?: readonly SystemEntry[];
  readonly removeSystems?: readonly string[];
  /** Orphan media files removed by a cleanup, by absolute path (§8.4, task 8.6). */
  readonly removeOrphanMedia?: readonly string[];
  /** Orphan gamelist entries removed by a cleanup, by system + basename (task 8.6). */
  readonly removeOrphanGamelistEntries?: readonly OrphanEntryRef[];
  /** The new BIOS inventory after a BIOS scan or a `BiosStore` write (task 12.4). */
  readonly bios?: BiosInventory;
}

/** Identifies an orphan gamelist entry within its system. */
export interface OrphanEntryRef {
  readonly system: string;
  readonly basename: string;
}

/**
 * Applies an app-initiated change directly to the index (§5.5, task 3.10).
 *
 * Every write ROM Manager performs — a scrape, a metadata edit, a rename —
 * already knows exactly what it changed, so re-walking the filesystem to
 * rediscover it would be waste. Counts and ordering are recomputed here, so
 * callers only have to describe the entries themselves.
 */
export function patchIndex(index: LibraryIndex, patch: IndexPatch, revision: string): LibraryIndex {
  const removedSystems = new Set((patch.removeSystems ?? []).map(lower));
  const removedGames = new Set((patch.removeGames ?? []).map(gameKey));

  const systems = new Map<string, SystemEntry>();
  for (const system of index.systems) {
    if (!removedSystems.has(lower(system.key))) {
      systems.set(lower(system.key), system);
    }
  }
  for (const system of patch.upsertSystems ?? []) {
    if (!removedSystems.has(lower(system.key))) {
      systems.set(lower(system.key), system);
    }
  }

  // Grouped first, so a batch scrape of hundreds of games is one pass over
  // each system rather than one pass per game.
  const upserts = new Map<string, Map<string, IndexedGame>>();
  for (const game of patch.upsertGames ?? []) {
    if (removedSystems.has(lower(game.system)) || removedGames.has(gameKey(game))) {
      continue;
    }
    const system = upserts.get(game.system) ?? new Map<string, IndexedGame>();
    system.set(gameKey(game), game);
    upserts.set(game.system, system);
  }

  const games: Record<string, readonly IndexedGame[]> = {};
  for (const [key, list] of Object.entries(index.games)) {
    if (removedSystems.has(lower(key))) {
      continue;
    }
    const replacements = upserts.get(key);
    games[key] = list
      .filter((game) => !removedGames.has(gameKey(game)))
      .map((game) => replacements?.get(gameKey(game)) ?? game);
  }
  for (const [key, replacements] of upserts) {
    const known = new Set((games[key] ?? []).map(gameKey));
    games[key] = [
      ...(games[key] ?? []),
      ...[...replacements.values()].filter((game) => !known.has(gameKey(game))),
    ];
  }

  return finalise({
    ...index,
    revision,
    systems: [...systems.values()],
    games,
    orphans: patchOrphans(index.orphans, patch),
    // A BIOS scan or a BIOS-file write hands over a whole new inventory; every
    // other patch leaves the section untouched (carried by `...index`).
    ...(patch.bios === undefined ? {} : { bios: patch.bios }),
  });
}

/** Drops the orphans a cleanup removed, so its result shows without a rescan. */
function patchOrphans(orphans: LibraryOrphans, patch: IndexPatch): LibraryOrphans {
  const media = new Set((patch.removeOrphanMedia ?? []).map(pathKey));
  const entries = new Set((patch.removeOrphanGamelistEntries ?? []).map(orphanEntryKey));
  if (media.size === 0 && entries.size === 0) {
    return orphans;
  }
  return {
    media: orphans.media.filter((entry) => !media.has(pathKey(entry.path))),
    gamelistEntries: orphans.gamelistEntries.filter((entry) => !entries.has(orphanEntryKey(entry))),
  };
}

/**
 * A collision-proof composite key: NUL is the one byte a filename cannot contain,
 * so no two (system, basename) pairs can spell the same key. It is written as the
 * escape sequence rather than the raw byte on purpose — a literal NUL makes GNU
 * `grep` classify this whole file as binary and suppress every matching line.
 */
function orphanEntryKey(entry: OrphanEntryRef): string {
  return `${entry.system.toLowerCase()}\u0000${entry.basename.toLowerCase()}`;
}

/**
 * Reads an index off disk (task 3.3).
 *
 * Anything that is not a complete, current-schema index for `rootPath` comes
 * back as `undefined` — a missing file, a truncated one, a hand-edited one, or
 * one written by an older version. The caller's answer to all four is the same:
 * scan from scratch. Salvaging a partly-valid index would risk showing the user
 * a library that is quietly wrong, which is worse than waiting for a scan.
 */
export function parseLibraryIndex(value: unknown, rootPath?: string): LibraryIndex | undefined {
  if (!isRecord(value) || value['schemaVersion'] !== INDEX_SCHEMA_VERSION) {
    return undefined;
  }
  const indexRoot = value['rootPath'];
  const revision = value['revision'];
  const scannedAt = value['scannedAt'];
  if (
    typeof indexRoot !== 'string' ||
    typeof revision !== 'string' ||
    typeof scannedAt !== 'string'
  ) {
    return undefined;
  }
  if (rootPath !== undefined && pathKey(indexRoot) !== pathKey(rootPath)) {
    return undefined;
  }

  const systems = parseArray(value['systems'], parseSystem);
  const games = parseGames(value['games']);
  if (systems === undefined || games === undefined) {
    return undefined;
  }

  const orphans = isRecord(value['orphans']) ? value['orphans'] : {};
  // A `bios` section that does not parse is dropped, not fatal — a BIOS scan
  // simply rebuilds it. The rest of the index is still perfectly usable.
  const bios = parseBiosInventory(value['bios']);
  return finalise({
    schemaVersion: INDEX_SCHEMA_VERSION,
    rootPath: indexRoot,
    revision,
    scannedAt,
    systems,
    games,
    gameCount: 0,
    emptySystems: parseArray(value['emptySystems'], parseString) ?? [],
    mediaOnlySystems: parseArray(value['mediaOnlySystems'], parseMediaOnlySystem) ?? [],
    orphans: {
      media: parseArray(orphans['media'], parseOrphanMedia) ?? [],
      gamelistEntries: parseArray(orphans['gamelistEntries'], parseOrphanGamelistEntry) ?? [],
    },
    warnings: parseArray(value['warnings'], parseWarning) ?? [],
    ...(bios === undefined ? {} : { bios }),
  });
}

export function indexMeta(
  index: LibraryIndex,
  extra: { durationMs: number; appVersion?: string },
): LibraryIndexMeta {
  return {
    schemaVersion: index.schemaVersion,
    rootPath: index.rootPath,
    revision: index.revision,
    scannedAt: index.scannedAt,
    systemCount: index.systems.length,
    gameCount: index.gameCount,
    durationMs: extra.durationMs,
    ...(extra.appVersion === undefined ? {} : { appVersion: extra.appVersion }),
  };
}

/**
 * The other games in `game`'s system answering to its basename — `Game.bin`
 * beside `Game.cue`, `Game.7z` beside `Game.zip`. A gamelist write or removal
 * for a game that has any must match its own `<path>` exactly: the basename
 * fallback would reach the sibling's `<game>` (review H5, M5).
 */
export function basenameSiblings(
  index: LibraryIndex,
  game: Pick<IndexedGame, 'system' | 'basename' | 'romPath'>,
): IndexedGame[] {
  const basename = game.basename.toLowerCase();
  return (index.games[game.system] ?? []).filter(
    (other) => other.basename.toLowerCase() === basename && gameKey(other) !== gameKey(game),
  );
}

/** Every indexed game, in system-then-basename order. */
export function allGames(index: LibraryIndex): IndexedGame[] {
  return index.systems.flatMap((system) => [...(index.games[system.key] ?? [])]);
}

export function findGame(
  index: LibraryIndex,
  system: string,
  romPath: string,
): IndexedGame | undefined {
  const key = pathKey(romPath);
  return (index.games[system] ?? []).find((game) => gameKey(game) === key);
}

/** Recomputes the fields that are derived from the entries themselves. */
function finalise(index: LibraryIndex): LibraryIndex {
  const games: Record<string, readonly IndexedGame[]> = {};
  let gameCount = 0;

  const systems = index.systems
    .map((system) => {
      const list = [...(index.games[system.key] ?? [])].sort((a, b) =>
        compareNames(a.basename, b.basename),
      );
      games[system.key] = list;
      gameCount += list.length;
      return list.length === system.gameCount ? system : { ...system, gameCount: list.length };
    })
    .sort((a, b) => compareNames(a.displayName, b.displayName));

  return {
    ...index,
    systems,
    games,
    gameCount,
    emptySystems: [...index.emptySystems].sort(compareNames),
  };
}

/**
 * Puts back what the app patched while a scan was reading (M4): each patched
 * game in a scanned system takes the live index's version — or is dropped, if
 * a patch removed it — and a patched game the scan never saw (imported after
 * its folder was listed) is added, with its system if that is new too.
 * Out-of-scope systems are the live index's own lists already.
 */
function keepPatchedGames(
  games: Record<string, readonly IndexedGame[]>,
  systems: SystemEntry[],
  inScope: (key: string) => boolean,
  patched: MergeScanOptions['patchedDuringScan'],
): void {
  if (patched === undefined || patched.keys.size === 0) {
    return;
  }
  const live = new Map<string, IndexedGame>();
  for (const list of Object.values(patched.index?.games ?? {})) {
    for (const game of list) {
      if (patched.keys.has(gameKey(game))) {
        live.set(gameKey(game), game);
      }
    }
  }

  for (const [key, list] of Object.entries(games)) {
    if (inScope(key)) {
      games[key] = list.flatMap((game) => {
        const id = gameKey(game);
        if (!patched.keys.has(id)) {
          return [game];
        }
        const winner = live.get(id);
        return winner === undefined ? [] : [winner];
      });
    }
  }

  const present = new Set(Object.values(games).flatMap((list) => list.map(gameKey)));
  const sameSystem =
    (game: IndexedGame) =>
    (system: SystemEntry): boolean =>
      lower(system.key) === lower(game.system);
  for (const [id, game] of live) {
    if (present.has(id) || !inScope(game.system)) {
      continue;
    }
    let system = systems.find(sameSystem(game));
    if (system === undefined) {
      system = patched.index?.systems.find(sameSystem(game));
      if (system === undefined) {
        continue; // nowhere to list it; the next scan will find it
      }
      systems.push(system);
    }
    games[system.key] = [...(games[system.key] ?? []), game];
  }
}

function carryOver(scanned: ScannedGame, previous: IndexedGame | undefined): IndexedGame {
  const sameBytes =
    previous !== undefined &&
    previous.romSize === scanned.romSize &&
    previous.romMtimeMs === scanned.romMtimeMs;

  // A scan that read the system's gamelist is the authority on metadata,
  // including when it found none — a deleted entry must not live on in the
  // index. Only a gamelist that could *not* be read leaves the previous
  // metadata standing (§6, task 4.1).
  const metadata = scanned.metadata ?? previous?.metadata ?? {};

  return {
    system: scanned.system,
    basename: scanned.basename,
    romPath: scanned.romPath,
    extension: scanned.extension,
    romSize: scanned.romSize,
    romMtimeMs: scanned.romMtimeMs,
    media: scanned.media,
    mediaMtimeMs: scanned.mediaMtimeMs,
    metadata,
    scrapeState: deriveScrapeState(metadata, scanned.media, previous?.scrapeState),
    ...(sameBytes && previous.hashes !== undefined ? { hashes: previous.hashes } : {}),
  };
}

function lower(value: string): string {
  return value.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `undefined` for anything that is not an array of fully valid items. */
function parseArray<T>(value: unknown, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parsed: T[] = [];
  for (const item of value) {
    const result = parse(item);
    if (result === undefined) {
      return undefined;
    }
    parsed.push(result);
  }
  return parsed;
}

function parseGames(value: unknown): Record<string, readonly IndexedGame[]> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const games: Record<string, readonly IndexedGame[]> = {};
  for (const [key, list] of Object.entries(value)) {
    const parsed = parseArray(list, parseGame);
    if (parsed === undefined) {
      return undefined;
    }
    games[key] = parsed;
  }
  return games;
}

function parseString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseSystem(value: unknown): SystemEntry | undefined {
  if (!isRecord(value) || typeof value['key'] !== 'string') {
    return undefined;
  }
  const extensions = parseArray(value['extensions'], parseString);
  if (extensions === undefined || typeof value['romPath'] !== 'string') {
    return undefined;
  }
  const gamelist = parseGamelistSource(value['gamelist']);
  return {
    key: value['key'],
    displayName: asString(value['displayName'], value['key']),
    romPath: value['romPath'],
    mediaPath: asString(value['mediaPath'], ''),
    gamelistPath: asString(value['gamelistPath'], ''),
    extensions,
    scrapePlatform: asString(value['scrapePlatform'], value['key']),
    gameCount: asNumber(value['gameCount'], 0),
    source:
      value['source'] === 'systeminfo' || value['source'] === 'table' ? value['source'] : 'default',
    ...(gamelist === undefined ? {} : { gamelist }),
  };
}

/** A path and an mtime, or nothing — never one without the other. */
function parseGamelistSource(value: unknown): GamelistSource | undefined {
  if (!isRecord(value) || typeof value['path'] !== 'string') {
    return undefined;
  }
  return typeof value['mtimeMs'] === 'number'
    ? { path: value['path'], mtimeMs: value['mtimeMs'] }
    : undefined;
}

function parseGame(value: unknown): IndexedGame | undefined {
  if (
    !isRecord(value) ||
    typeof value['system'] !== 'string' ||
    typeof value['basename'] !== 'string' ||
    typeof value['romPath'] !== 'string'
  ) {
    return undefined;
  }
  const hashes = isRecord(value['hashes']) ? value['hashes'] : undefined;
  const crc32 = hashes === undefined ? undefined : parseString(hashes['crc32']);
  const md5 = hashes === undefined ? undefined : parseString(hashes['md5']);

  return {
    system: value['system'],
    basename: value['basename'],
    romPath: value['romPath'],
    extension: asString(value['extension'], ''),
    romSize: asNumber(value['romSize'], 0),
    romMtimeMs: asNumber(value['romMtimeMs'], 0),
    media: (isRecord(value['media']) ? value['media'] : {}) as IndexedGame['media'],
    mediaMtimeMs: (isRecord(value['mediaMtimeMs'])
      ? value['mediaMtimeMs']
      : {}) as IndexedGame['mediaMtimeMs'],
    metadata: (isRecord(value['metadata']) ? value['metadata'] : {}) as IndexedGame['metadata'],
    scrapeState: isScrapeState(value['scrapeState']) ? value['scrapeState'] : 'unscraped',
    ...(crc32 === undefined ? {} : { hashes: { crc32, ...(md5 === undefined ? {} : { md5 }) } }),
  };
}

function parseMediaOnlySystem(value: unknown): MediaOnlySystem | undefined {
  if (!isRecord(value) || typeof value['key'] !== 'string') {
    return undefined;
  }
  return {
    key: value['key'],
    mediaPath: asString(value['mediaPath'], ''),
    fileCount: asNumber(value['fileCount'], 0),
    totalBytes: asNumber(value['totalBytes'], 0),
  };
}

function parseOrphanMedia(value: unknown): LibraryOrphans['media'][number] | undefined {
  if (!isRecord(value) || typeof value['path'] !== 'string' || !isMediaType(value['type'])) {
    return undefined;
  }
  return {
    system: asString(value['system'], ''),
    type: value['type'],
    basename: asString(value['basename'], ''),
    path: value['path'],
    size: asNumber(value['size'], 0),
  };
}

function parseOrphanGamelistEntry(
  value: unknown,
): LibraryOrphans['gamelistEntries'][number] | undefined {
  if (!isRecord(value) || typeof value['basename'] !== 'string') {
    return undefined;
  }
  return {
    system: asString(value['system'], ''),
    basename: value['basename'],
    path: asString(value['path'], ''),
    gamelistPath: asString(value['gamelistPath'], ''),
  };
}

function parseWarning(value: unknown): ScanWarning | undefined {
  if (
    !isRecord(value) ||
    typeof value['message'] !== 'string' ||
    !isScanWarningCode(value['code'])
  ) {
    return undefined;
  }
  return {
    code: value['code'],
    ...(typeof value['system'] === 'string' ? { system: value['system'] } : {}),
    message: value['message'],
  };
}

function isScrapeState(value: unknown): value is GameEntry['scrapeState'] {
  return (
    value === 'unscraped' ||
    value === 'scraped' ||
    value === 'partial' ||
    value === 'unmatched' ||
    value === 'error'
  );
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
