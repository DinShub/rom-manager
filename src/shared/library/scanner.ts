import type { TaskProgress } from '../ipc/tasks';
import { humaniseErrorMessage } from '../ipc/error-message';
import { isDirectoryLike, isFileLike, pooledMap } from './fs';
import type { DirectoryEntry, LibraryFs } from './fs';
import { joinGamelistEntries } from './gamelist';
import type { GamelistEntry } from './gamelist';
import { readSystemGamelist } from './gamelist-io';
import { DEFAULT_GAMELIST_LOCATION, resolveLibraryLayout, systemLayout } from './layout';
import type { GamelistLocation, LibraryLayout } from './layout';
import type { MediaType } from './media';
import { readMediaCatalog } from './media-resolver';
import type { MediaCatalog } from './media-resolver';
import type {
  GameMetadata,
  GamelistSource,
  MediaOnlySystem,
  OrphanGamelistEntry,
  OrphanMedia,
  ScanResult,
  ScanWarning,
  ScannedGame,
  SystemEntry,
} from './model';
import { compareNames, extensionOf, fileNameOf, stemOf } from './paths';
import {
  describeSyncConflicts,
  isSyncArtefactDirectory,
  isSyncArtefactFile,
  isSyncConflictFile,
} from '../sync/sync-artefacts';
import { NON_ROM_FILE_NAMES, describeSystem } from './system-table';
import { SYSTEM_INFO_FILE_NAME, parseSystemInfo } from './systeminfo';
import type { SystemInfo } from './systeminfo';

/**
 * The first scan (§5.3, task 2.9).
 *
 * Runs entirely on the `LibraryFs` port, so the same pipeline drives the real
 * main-process filesystem and the in-memory fixture library the tests use. It
 * reports progress as it goes and honours an `AbortSignal` between every step,
 * because on a full console set this is minutes of work.
 */

export interface ScanOptions {
  readonly rootPath: string;
  /** Restricts the scan to these system keys — the per-system rescan (3.9). */
  readonly systems?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TaskProgress) => void;
  /** Concurrent `stat` calls. Higher helps on SSDs, hurts on spinning disks. */
  readonly concurrency?: number;
  /** Where to look for `gamelist.xml` (§6, task 4.5). */
  readonly gamelistLocation?: GamelistLocation;
  /** Injectable clock, so tests get a deterministic `scannedAt`. */
  readonly now?: () => Date;
}

const DEFAULT_CONCURRENCY = 32;

export async function scanLibrary(fs: LibraryFs, options: ScanOptions): Promise<ScanResult> {
  const startedAt = Date.now();
  const now = options.now ?? ((): Date => new Date());
  const signal = options.signal;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const layout = await resolveLibraryLayout(fs, options.rootPath);

  const warnings: ScanWarning[] = [];
  const systems: SystemEntry[] = [];
  const games: Record<string, readonly ScannedGame[]> = {};
  const emptySystems: string[] = [];
  const orphanMedia: OrphanMedia[] = [];
  const orphanEntries: OrphanGamelistEntry[] = [];
  let gameCount = 0;

  // A per-system rescan (3.9) must not draw conclusions about systems it never
  // looked at, so the same restriction gates every sweep below.
  const scope =
    options.systems === undefined
      ? undefined
      : new Set(options.systems.map((key) => key.toLowerCase()));

  const candidates = await listSystemDirectories(fs, layout, scope);
  // One unit per system, plus a final unit for the media-only sweep.
  const total = candidates.length + 1;
  let completed = 0;

  const report = (message: string): void => {
    options.onProgress?.({ completed, total, message });
  };

  report(candidates.length === 0 ? 'No systems found' : 'Scanning systems…');

  for (const key of candidates) {
    signal?.throwIfAborted();
    report(`Scanning ${key}…`);

    // One system that will not read is one system, not the library. A folder
    // Windows denies, a drive that went away mid-scan, a junction pointing at
    // nothing: all of them used to abort the whole walk and lose every system
    // already scanned — against §10's own rule, *warn, never filter*. The
    // `system-unreadable` warning code already existed for exactly this and had
    // nothing that raised it.
    //
    // A cancellation is not a scan failure and still stops everything.
    let scanned: ScannedSystem;
    try {
      scanned = await scanSystem(fs, layout, key, {
        concurrency,
        signal,
        warnings,
        gamelistLocation: options.gamelistLocation ?? DEFAULT_GAMELIST_LOCATION,
      });
    } catch (cause) {
      signal?.throwIfAborted();
      warnings.push({
        code: 'system-unreadable',
        system: key,
        message: `${key} could not be read, so it is missing from this scan — ${humaniseErrorMessage(
          cause instanceof Error ? cause.message : String(cause),
        )}`,
      });
      completed++;
      report(`Could not read ${key}`);
      continue;
    }
    if (scanned.games.length === 0) {
      emptySystems.push(key);
    } else {
      systems.push(scanned.system);
      games[key] = scanned.games;
      gameCount += scanned.games.length;
    }
    orphanMedia.push(...scanned.orphans);
    orphanEntries.push(...scanned.gamelistOrphans);

    completed++;
    report(`Scanned ${key} — ${scanned.games.length} games`);
  }

  signal?.throwIfAborted();
  report('Checking for media without ROMs…');
  const listed = new Set(systems.map((system) => system.key.toLowerCase()));
  const mediaOnlySystems = await findMediaOnlySystems(fs, layout, listed, scope, {
    concurrency,
    ...(signal === undefined ? {} : { signal }),
  });
  completed++;

  systems.sort((a, b) => compareNames(a.displayName, b.displayName));
  orphanMedia.sort(
    (a, b) => compareNames(a.system, b.system) || compareNames(a.basename, b.basename),
  );
  orphanEntries.sort(
    (a, b) => compareNames(a.system, b.system) || compareNames(a.basename, b.basename),
  );
  report(`Found ${gameCount} games in ${systems.length} systems`);

  return {
    rootPath: options.rootPath,
    scannedAt: now().toISOString(),
    durationMs: Date.now() - startedAt,
    systems,
    games,
    gameCount,
    emptySystems: emptySystems.sort(compareNames),
    mediaOnlySystems,
    orphans: { media: orphanMedia, gamelistEntries: orphanEntries },
    warnings,
  };
}

interface SystemScanContext {
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  readonly warnings: ScanWarning[];
  readonly gamelistLocation: GamelistLocation;
}

interface ScannedSystem {
  readonly system: SystemEntry;
  readonly games: readonly ScannedGame[];
  readonly orphans: readonly OrphanMedia[];
  readonly gamelistOrphans: readonly OrphanGamelistEntry[];
}

/** Tasks 2.5 + 2.6 + 2.7 + 4.1 for a single system. */
async function scanSystem(
  fs: LibraryFs,
  layout: LibraryLayout,
  key: string,
  context: SystemScanContext,
): Promise<ScannedSystem> {
  const paths = systemLayout(fs, layout, key, context.gamelistLocation);
  const info = await readSystemInfo(fs, paths.romPath, key, context.warnings);
  const descriptor = describeSystem(key, info);

  const entries = await fs.readDirectory(paths.romPath);
  const romNames = selectRomFiles(entries, descriptor.extensions);
  // M11: ES-DE treats a folder named like a ROM (`Game.ps3/`) as one game.
  // Every file operation here assumes a ROM is a file — hashing, copying,
  // zipping, moving, deleting — so they are not indexed yet; they are said out
  // loud instead, and what belongs to them is protected below.
  const folders = selectFolderGames(entries, descriptor.extensions);

  // §23.13 (task 27.2): conflict copies are excluded above, then said out loud
  // here. They are reported before the extension-mismatch warning below because
  // a folder full of them is the likelier explanation for a surprising count.
  const conflicts = entries
    .filter((entry) => isFileLike(entry.kind) && isSyncConflictFile(entry.name))
    .map((entry) => entry.name);
  if (conflicts.length > 0) {
    context.warnings.push({
      code: 'sync-conflicts',
      system: key,
      message: describeSyncConflicts(conflicts),
    });
  }

  if (romNames.length === 0 && countCandidateFiles(entries) > 0) {
    context.warnings.push({
      code: 'no-matching-extensions',
      system: key,
      message:
        `${key} has files but none match its extensions ` +
        `(${descriptor.extensions.join(' ')}) — source: ${descriptor.source}.`,
    });
  }

  const system: SystemEntry = {
    key,
    displayName: descriptor.displayName,
    romPath: paths.romPath,
    mediaPath: paths.mediaPath,
    gamelistPath: paths.gamelistPath,
    extensions: descriptor.extensions,
    scrapePlatform: descriptor.scrapePlatform,
    gameCount: romNames.length,
    source: descriptor.source,
  };

  if (romNames.length === 0) {
    reportFolderGames(key, folders, context.warnings);
    // Not a listed system (§4.1). Any media it has is reported as a block by
    // the media-only sweep, so there is nothing to read here.
    return { system, games: [], orphans: [], gamelistOrphans: [] };
  }

  // Independent reads, so they wait on the disk together rather than in turn.
  // On the first scan of a library on a slow or network drive, that is the
  // difference between one round trip per system and two.
  const [catalog, gamelist] = await Promise.all([
    readMediaCatalog(fs, key, paths.mediaPath, {
      concurrency: context.concurrency,
      signal: context.signal,
    }),
    readGamelist(fs, layout, key, context),
  ]);
  const games = await buildGames(
    fs,
    key,
    paths.romPath,
    romNames,
    catalog,
    gamelist,
    context,
    folders,
  );
  reportFolderGames(key, folders, context.warnings);
  // A folder game's art and `<game>` are still its own. Reported as orphans,
  // they would be one cleanup click from deletion.
  for (const folder of folders) {
    catalog.claim(stemOf(folder));
  }

  return {
    system: {
      ...system,
      gameCount: games.length,
      ...(gamelist?.source === undefined ? {} : { gamelist: gamelist.source }),
    },
    games,
    orphans: catalog.orphans(),
    gamelistOrphans: findOrphanEntries(gamelist, games, folders),
  };
}

/** One warning per system for its folder games, naming a few (M11). */
function reportFolderGames(key: string, folders: readonly string[], warnings: ScanWarning[]): void {
  if (folders.length === 0) {
    return;
  }
  const sorted = [...folders].sort(compareNames);
  const named = sorted
    .slice(0, 3)
    .map((name) => `“${name}”`)
    .join(', ');
  const more = sorted.length > 3 ? ` and ${sorted.length - 3} more` : '';
  warnings.push({
    code: 'folder-games',
    system: key,
    message:
      `${key} has ${sorted.length} ${sorted.length === 1 ? 'game' : 'games'} stored as a ` +
      `folder (${named}${more}). Folder games are not supported yet, so ` +
      `${sorted.length === 1 ? 'it is' : 'they are'} not listed; ` +
      'their gamelist entries and media are left alone.',
  });
}

async function buildGames(
  fs: LibraryFs,
  key: string,
  romPath: string,
  romNames: readonly string[],
  catalog: MediaCatalog,
  gamelist: ScannedGamelist | undefined,
  context: SystemScanContext,
  /** Collects ROM names that turn out to be folders behind a link (M11). */
  folders: string[],
): Promise<ScannedGame[]> {
  const scanned = await pooledMap(
    romNames,
    context.concurrency,
    async (name): Promise<ScannedGame | undefined> => {
      const path = fs.join(romPath, name);
      const stats = await fs.stat(path);
      if (stats?.kind === 'directory') {
        folders.push(name); // a junctioned folder game
        return undefined;
      }
      if (stats === undefined || stats.kind !== 'file') {
        return undefined; // removed between listing and stat
      }
      return {
        system: key,
        basename: stemOf(name),
        romPath: path,
        extension: extensionOf(name),
        romSize: stats.size,
        romMtimeMs: stats.mtimeMs,
        media: {},
        mediaMtimeMs: {},
      };
    },
    context.signal,
  );

  // Claiming happens after the concurrent pass so the catalogue is only ever
  // mutated from one place, and so media resolution order is deterministic.
  const games = scanned
    .filter((game): game is ScannedGame => game !== undefined)
    .sort((a, b) => compareNames(a.basename, b.basename));

  // Exact `<path>` first, basename only where that cannot be a guess (H5) —
  // against every ROM name on disk, so a `.cue` never takes its `.bin`'s entry.
  const entries =
    gamelist === undefined ? undefined : joinGamelistEntries(gamelist.entries, romNames);
  return games.map((game) => ({
    ...game,
    ...catalog.claim(game.basename),
    // Absent `entries` means the gamelist could not be read; saying nothing
    // about metadata is what makes the merge keep what it already had (3.4).
    ...(entries === undefined
      ? {}
      : { metadata: entries.get(fileNameOf(game.romPath))?.metadata ?? {} }),
  }));
}

/** What a game placed outside a scan needs from the library around it (H1). */
export interface GameSurroundings {
  /** From its `<game>`; absent when the gamelist could not be read. */
  readonly metadata?: GameMetadata;
  readonly media: Partial<Record<MediaType, string>>;
  readonly mediaMtimeMs: Partial<Record<MediaType, number>>;
}

/**
 * Reads the gamelist entry and media that already belong to a ROM file name in
 * a system — the same join a scan makes, for one game.
 *
 * An import used to index a placed game with `metadata: {}` and no media, even
 * when a `<game>` and artwork for that name were sitting right there (a
 * re-import, an Overwrite import). Nothing rescans after an import, and the
 * next launch or edit writes the index's metadata back as the game's complete
 * entry — so the empty one replaced the real one in `gamelist.xml`.
 *
 * `romFileNames` is every ROM in the system once this one is in place; it is
 * what keeps the basename fallback from guessing (H5).
 */
export async function readGameSurroundings(
  fs: LibraryFs,
  layout: LibraryLayout,
  system: string,
  romFileName: string,
  romFileNames: readonly string[],
  location: GamelistLocation = DEFAULT_GAMELIST_LOCATION,
): Promise<GameSurroundings> {
  const paths = systemLayout(fs, layout, system, location);
  const [catalog, gamelist] = await Promise.all([
    readMediaCatalog(fs, system, paths.mediaPath),
    readSystemGamelist(fs, layout, system, { location }),
  ]);
  const names = [
    ...romFileNames.filter((name) => name.toLowerCase() !== romFileName.toLowerCase()),
    romFileName,
  ];
  const metadata =
    gamelist.unreadable === undefined
      ? (joinGamelistEntries(gamelist.entries, names).get(romFileName)?.metadata ?? {})
      : undefined;
  return {
    ...catalog.claim(stemOf(romFileName)),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

/**
 * What the scan keeps of a system's gamelist: its entries and where they came
 * from, and deliberately *not* the parsed document, which measures several
 * times the size of the file. Holding that across the system's ROM `stat` pass
 * would put a console's worth of DOM at the peak of every scan for no reason.
 */
interface ScannedGamelist {
  readonly system: string;
  readonly entries: readonly GamelistEntry[];
  /** Absent when the system has no gamelist at all. */
  readonly source?: GamelistSource;
  readonly sourcePath: string;
}

/** Task 4.1 — reads the system's gamelist, degrading to a warning (§6). */
async function readGamelist(
  fs: LibraryFs,
  layout: LibraryLayout,
  key: string,
  context: SystemScanContext,
): Promise<ScannedGamelist | undefined> {
  const gamelist = await readSystemGamelist(fs, layout, key, {
    location: context.gamelistLocation,
  });
  const sourcePath = gamelist.sourcePath ?? gamelist.path;

  if (gamelist.unreadable !== undefined) {
    context.warnings.push({
      code: 'gamelist-unreadable',
      system: key,
      message: `Could not read ${sourcePath}: ${gamelist.unreadable}`,
    });
    return undefined;
  }
  if (gamelist.malformed) {
    // Recovered as far as it parsed: a broken gamelist costs one system its
    // metadata, never the app its start (§6).
    context.warnings.push({
      code: 'gamelist-malformed',
      system: key,
      message:
        `${sourcePath} is not valid XML; recovered ${gamelist.entries.length} ` +
        `${gamelist.entries.length === 1 ? 'entry' : 'entries'}.`,
    });
  }

  return {
    system: key,
    entries: gamelist.entries,
    sourcePath,
    ...(gamelist.sourcePath === undefined || gamelist.mtimeMs === undefined
      ? {}
      : { source: { path: gamelist.sourcePath, mtimeMs: gamelist.mtimeMs } }),
  };
}

/**
 * Gamelist entries whose ROM is gone (§2.3, task 2.8). Reported, never deleted
 * — the ROM may simply be on a drive that is not plugged in today.
 */
function findOrphanEntries(
  gamelist: ScannedGamelist | undefined,
  games: readonly ScannedGame[],
  folders: readonly string[],
): OrphanGamelistEntry[] {
  if (gamelist === undefined || gamelist.entries.length === 0) {
    return [];
  }
  const present = new Set([
    ...games.map((game) => game.basename.toLowerCase()),
    // A folder game is not indexed, but its ROM is very much there (M11).
    ...folders.map((folder) => stemOf(folder).toLowerCase()),
  ]);
  return gamelist.entries
    .filter((entry) => !present.has(entry.basename.toLowerCase()))
    .map((entry) => ({
      system: gamelist.system,
      basename: entry.basename,
      path: entry.path,
      gamelistPath: gamelist.sourcePath,
    }));
}

/** Task 2.3 — reads and parses `systeminfo.txt`, degrading to a warning. */
async function readSystemInfo(
  fs: LibraryFs,
  romPath: string,
  key: string,
  warnings: ScanWarning[],
): Promise<SystemInfo | undefined> {
  let text: string | undefined;
  try {
    text = await fs.readTextFile(fs.join(romPath, SYSTEM_INFO_FILE_NAME));
  } catch (cause) {
    warnings.push({
      code: 'systeminfo-unreadable',
      system: key,
      message: `Could not read ${SYSTEM_INFO_FILE_NAME} for ${key}: ${describeCause(cause)}`,
    });
    return undefined;
  }

  if (text === undefined) {
    warnings.push({
      code: 'systeminfo-missing',
      system: key,
      message: `${key} has no ${SYSTEM_INFO_FILE_NAME}; using the built-in system table.`,
    });
    return undefined;
  }

  const info = parseSystemInfo(text);
  if (info.systemName !== undefined && info.systemName.toLowerCase() !== key.toLowerCase()) {
    // The folder decides — it is what every path is built from.
    warnings.push({
      code: 'systeminfo-key-mismatch',
      system: key,
      message: `${key}/${SYSTEM_INFO_FILE_NAME} calls itself "${info.systemName}".`,
    });
  }
  return info;
}

async function listSystemDirectories(
  fs: LibraryFs,
  layout: LibraryLayout,
  scope: ReadonlySet<string> | undefined,
): Promise<string[]> {
  const entries = await fs.readDirectory(layout.romsPath);

  const directories: string[] = [];
  for (const entry of entries) {
    if (!isDirectoryLike(entry.kind) || scope?.has(entry.name.toLowerCase()) === false) {
      continue;
    }
    // §23.13: `.stversions` holds every superseded copy the folder ever had.
    // Read as a system it would resurrect deleted ROMs, permanently.
    if (isSyncArtefactDirectory(entry.name)) {
      continue;
    }
    // A junctioned system folder is a directory once followed (§10 Portability).
    if (entry.kind === 'symlink') {
      const stats = await fs.stat(fs.join(layout.romsPath, entry.name));
      if (stats?.kind !== 'directory') {
        continue;
      }
    }
    directories.push(entry.name);
  }
  return directories.sort(compareNames);
}

/**
 * `Data/<system>` folders with no listed system behind them (§2.3). Their
 * media is counted, never enumerated as orphans and never deleted.
 */
async function findMediaOnlySystems(
  fs: LibraryFs,
  layout: LibraryLayout,
  listed: ReadonlySet<string>,
  scope: ReadonlySet<string> | undefined,
  options: { concurrency: number; signal?: AbortSignal },
): Promise<MediaOnlySystem[]> {
  const { concurrency, signal } = options;
  const entries = await fs.readDirectory(layout.dataPath);
  const keys = entries
    .filter(
      (entry) =>
        isDirectoryLike(entry.kind) &&
        !listed.has(entry.name.toLowerCase()) &&
        // The same skip as the ROMs sweep (§23.13): a `.stversions` under
        // `Data/` is not a system whose media has lost its ROMs.
        !isSyncArtefactDirectory(entry.name) &&
        scope?.has(entry.name.toLowerCase()) !== false,
    )
    .map((entry) => entry.name)
    .sort(compareNames);

  const summaries = await pooledMap(
    keys,
    Math.min(concurrency, Math.max(1, keys.length)),
    async (key): Promise<MediaOnlySystem> => {
      const mediaPath = fs.join(layout.dataPath, key);
      const catalog = await readMediaCatalog(fs, key, mediaPath, { concurrency, signal });
      return {
        key,
        mediaPath,
        fileCount: catalog.fileCount,
        totalBytes: catalog.totalBytes,
      };
    },
    signal,
  );

  return summaries.filter((summary) => summary.fileCount > 0);
}

/** Task 2.6 — only files the system's extension list accepts count as ROMs. */
function selectRomFiles(
  entries: readonly DirectoryEntry[],
  extensions: readonly string[],
): string[] {
  const accepted = new Set(extensions);
  return entries
    .filter((entry) => isRomCandidate(entry) && accepted.has(extensionOf(entry.name)))
    .map((entry) => entry.name);
}

/**
 * Folders whose name ends in one of the system's ROM extensions — ES-DE's
 * "directories interpreted as files" (PS3 `Game.ps3/`, a `.desktop` folder).
 * A junction is decided later, by `stat`, in {@link buildGames}.
 */
function selectFolderGames(
  entries: readonly DirectoryEntry[],
  extensions: readonly string[],
): string[] {
  const accepted = new Set(extensions);
  return entries
    .filter(
      (entry) =>
        entry.kind === 'directory' &&
        !isSyncArtefactDirectory(entry.name) &&
        accepted.has(extensionOf(entry.name)),
    )
    .map((entry) => entry.name);
}

/** Files that could plausibly have been ROMs — drives the mismatch warning. */
function countCandidateFiles(entries: readonly DirectoryEntry[]): number {
  return entries.filter(isRomCandidate).length;
}

/**
 * A file that could plausibly have been a ROM. Syncthing's artefacts are not —
 * neither as index entries nor as evidence for the extension-mismatch warning
 * (§23.13): a folder holding one real ROM and four `.stfolder`-ish files should
 * not read as a system whose extensions are wrong.
 */
function isRomCandidate(entry: DirectoryEntry): boolean {
  return (
    isFileLike(entry.kind) &&
    !NON_ROM_FILE_NAMES.has(entry.name.toLowerCase()) &&
    !isSyncArtefactFile(entry.name)
  );
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
