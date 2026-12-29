import type { MediaType } from './media';

/**
 * The library data model (§3). Everything here is plain JSON — it crosses IPC
 * and, from Phase 3 on, gets written to the persisted index verbatim.
 */

export interface SystemEntry {
  /** Folder name under `Roms/`, e.g. `gba`. The key for everything else. */
  readonly key: string;
  /** `Full system name` from `systeminfo.txt`, or a fallback (§2.1). */
  readonly displayName: string;
  readonly romPath: string;
  readonly mediaPath: string;
  readonly gamelistPath: string;
  /** Lower-cased, dot-prefixed; decides which files in `romPath` are ROMs. */
  readonly extensions: readonly string[];
  /** `Platform (for scraping)` — mapped to a ScreenScraper id in Phase 7. */
  readonly scrapePlatform: string;
  readonly gameCount: number;
  /** Where the extension list came from — decides how much to trust it. */
  readonly source: SystemInfoSource;
  /** The `gamelist.xml` this system's metadata came from, if it has one (§6). */
  readonly gamelist?: GamelistSource;
}

/**
 * Which gamelist a system's metadata was read from, and when it last changed.
 *
 * The two travel together because they must agree. `SystemEntry.gamelistPath`
 * is where a *write* goes, which on a legacy-import system (task 4.2) is not
 * the file that was *read* — so an mtime stored on its own would end up being
 * compared against a file it never came from, and the first "skip re-parsing
 * an unchanged gamelist" optimisation would be quietly wrong on exactly the
 * libraries that needed the import.
 *
 * It belongs to the system rather than to each game because there is one file
 * per system: per game, one metadata edit would invalidate the recorded mtime
 * of every *other* game in the console, turning a one-game edit into a
 * whole-system diff on the next rescan.
 */
export interface GamelistSource {
  /** The file actually read, which may be a legacy copy. */
  readonly path: string;
  readonly mtimeMs: number;
}

/** Descending order of trust: the file itself, the built-in table, a guess. */
export type SystemInfoSource = 'systeminfo' | 'table' | 'default';

/** Mirrors the ES-DE `gamelist.xml` fields (§6). Populated in Phase 4. */
export interface GameMetadata {
  name?: string;
  sortname?: string;
  desc?: string;
  /** 0..1 */
  rating?: number;
  /** ISO 8601 basic, e.g. `19950101T000000`. */
  releasedate?: string;
  developer?: string;
  publisher?: string;
  genre?: string;
  players?: string;
  favorite?: boolean;
  hidden?: boolean;
  kidgame?: boolean;
  playcount?: number;
  lastplayed?: string;
  /** Field names the user edited by hand, protected from re-scrapes (§8.1). */
  manualFields?: string[];
  /**
   * User-named sets this game belongs to (§22.7, task 25.1) — *"Beat these"*,
   * *"Co-op night"*. Stored in the gamelist on the `manualFields` precedent, so
   * they travel with the library, survive a rebuild, and stay invisible to
   * ES-DE, which keeps writing its own `collections/` untouched (Q2).
   *
   * A game may sit in any number, order is the user's, and the names are theirs
   * verbatim — including a comma, which the storage format escapes rather than
   * strips.
   */
  collections?: string[];
}

export type ScrapeState = 'unscraped' | 'scraped' | 'partial' | 'unmatched' | 'error';

export interface GameHashes {
  readonly crc32: string;
  readonly md5?: string;
}

export interface GameEntry {
  readonly system: string;
  /** ROM file name without its extension — the join key for media (§2.2). */
  readonly basename: string;
  readonly romPath: string;
  readonly romSize: number;
  readonly metadata: GameMetadata;
  /** Absolute paths of the media that exist for this game. */
  readonly media: Partial<Record<MediaType, string>>;
  readonly hashes?: GameHashes;
  readonly scrapeState: ScrapeState;
}

/** What a scan establishes about one ROM: the filesystem plus its gamelist entry. */
export interface ScannedGame {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
  /** Lower-cased ROM extension including the dot. */
  readonly extension: string;
  readonly romSize: number;
  readonly romMtimeMs: number;
  readonly media: Partial<Record<MediaType, string>>;
  readonly mediaMtimeMs: Partial<Record<MediaType, number>>;
  /**
   * From `gamelist.xml` (§6). Present — possibly empty — whenever the system's
   * gamelist was read, and absent only when it could not be. That distinction
   * is what lets a merge tell "this game has no metadata" from "we could not
   * find out", and keep the previous metadata in the second case (task 3.4).
   */
  readonly metadata?: GameMetadata;
}

/** A media file whose ROM is gone (§2.3). Reported, never deleted. */
export interface OrphanMedia {
  readonly system: string;
  readonly type: MediaType;
  readonly basename: string;
  readonly path: string;
  readonly size: number;
}

/**
 * A `Data/<system>` folder with no listed system behind it — media for a
 * console whose ROMs live elsewhere. Counted rather than enumerated: these are
 * preserved as a block and never presented as per-file orphans (§2.3).
 */
export interface MediaOnlySystem {
  readonly key: string;
  readonly mediaPath: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/** A `gamelist.xml` entry pointing at a ROM that no longer exists (§2.3). */
export interface OrphanGamelistEntry {
  readonly system: string;
  readonly basename: string;
  /** The `<path>` the entry claimed, which is what makes it identifiable. */
  readonly path: string;
  readonly gamelistPath: string;
}

export interface LibraryOrphans {
  readonly media: readonly OrphanMedia[];
  readonly gamelistEntries: readonly OrphanGamelistEntry[];
}

/**
 * The array is the source of truth and the union is derived from it, so a code
 * cannot exist in one and not the other. That mattered the moment the index
 * started validating warnings: a code the parser did not recognise rejects the
 * *whole* index, costing a full rescan on every start with nothing to show for it.
 */
export const SCAN_WARNING_CODES = [
  'systeminfo-missing',
  'systeminfo-unreadable',
  'systeminfo-key-mismatch',
  'no-matching-extensions',
  'system-unreadable',
  'gamelist-unreadable',
  'gamelist-malformed',
  // §23.13 (task 27.2): conflict copies were found and left out of the index.
  // Excluding them is right; doing it silently is not — two devices disagreed
  // about a file in the user's library, and only the user can say which wins.
  'sync-conflicts',
  // Review M11: games stored as folders (`Game.ps3/`) were found and are not
  // indexed yet — every file operation still assumes a ROM is one file.
  'folder-games',
] as const;

export type ScanWarningCode = (typeof SCAN_WARNING_CODES)[number];

export function isScanWarningCode(value: unknown): value is ScanWarningCode {
  return typeof value === 'string' && (SCAN_WARNING_CODES as readonly string[]).includes(value);
}

export interface ScanWarning {
  readonly code: ScanWarningCode;
  readonly system?: string;
  readonly message: string;
}

/** The complete result of a first scan (§5.3). */
export interface ScanResult {
  readonly rootPath: string;
  readonly scannedAt: string;
  readonly durationMs: number;
  /** Only systems holding at least one ROM (§4.1), sorted by display name. */
  readonly systems: readonly SystemEntry[];
  /** Keyed by system key; each list sorted by basename. */
  readonly games: Readonly<Record<string, readonly ScannedGame[]>>;
  readonly gameCount: number;
  /** `Roms/` folders that exist but hold no ROM — hidden from the UI (§2.3). */
  readonly emptySystems: readonly string[];
  readonly mediaOnlySystems: readonly MediaOnlySystem[];
  readonly orphans: LibraryOrphans;
  readonly warnings: readonly ScanWarning[];
}

/** The validated, prepared library root (§5.3 step 2). */
export interface LibraryRoot {
  readonly path: string;
  readonly romsPath: string;
  readonly dataPath: string;
  readonly gamelistsPath: string;
  /** Folders this call had to create — surfaced so the user is not surprised. */
  readonly createdDirectories: readonly string[];
}

export const LIBRARY_ROMS_DIRECTORY = 'Roms';
export const LIBRARY_DATA_DIRECTORY = 'Data';
export const LIBRARY_GAMELISTS_DIRECTORY = 'gamelists';
/** Where ES-DE itself keeps media and gamelists, relative to the root (POSIX). */
export const ESDE_MEDIA_DIRECTORY = 'ES-DE/downloaded_media';
export const ESDE_GAMELISTS_DIRECTORY = 'ES-DE/gamelists';
export const GAMELIST_FILE_NAME = 'gamelist.xml';
/** The default BIOS collection folder — a top-level sibling of the ES-DE tree (§10.2). */
export const LIBRARY_BIOS_DIRECTORY = 'BIOS';
