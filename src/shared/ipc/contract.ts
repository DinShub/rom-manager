import type { IpcError } from './errors';
import type { PortableMode } from '../app/portable';
import type { UpdateState } from '../app/update';
import type { BiosInventory } from '../bios/bios-inventory';
import type { BiosRequirement } from '../bios/bios-table';
import type {
  CoreAuditRequest,
  CoreAuditResult,
  LaunchRequest,
  LaunchResolution,
  LaunchResult,
  RetroArchProbeResult,
  RunningGame,
  RunningGamesNotice,
} from '../launch/launch-ipc';
import type { LaunchSettingsPatch } from '../launch/launch-settings';
import type { LibraryDiff } from '../library/diff';
import type { ExportFormat, ExportScope } from '../library/export-plan';
import type { CollisionMode, ImportOverride, ImportPlan } from '../library/import-plan';
import type { GamelistLocation } from '../library/layout';
import type { IndexedGame, LibraryIndex } from '../library/library-index';
import type { TargetDiff, TargetProfile } from '../library/target-scan';
import type { MediaType } from '../library/media';
import type { GameMetadata, LibraryRoot } from '../library/model';
import type { GameFreshness } from '../library/staleness';
import type {
  ScraperAccountInput,
  ScraperConnection,
  ScraperCredentialsStatus,
} from '../scrape/screenscraper-credentials';
import type {
  ScrapeApplyRequest,
  ScrapeApplyResult,
  ScrapeMatchRequest,
  ScrapeMatchResult,
  ScrapeSearchRequest,
  ScrapeSearchResult,
} from '../scrape/scrape-flow';
import type { AppSettings, SettingsPatch } from '../settings/settings';
import type {
  ConfigureFolderResult,
  MigrateSavesResult,
  PairRequest,
  PairResult,
  SaveScanResult,
  SyncStatus,
  WriteIgnoresResult,
} from '../sync/sync-ipc';
import type {
  SyncthingAction,
  SyncthingActionResult,
  SyncthingOverview,
} from '../sync/syncthing-overview';
import type { ConnectRemoteResult, SyncthingRemote } from '../sync/syncthing-remote';
import type { SyncSettingsPatch } from '../sync/sync-settings';
import type { MuosExportPayloadOptions, TaskEvent, TaskHandle, TaskStartRequest } from './tasks';

/**
 * The complete main↔renderer surface. Both processes import this file, so a
 * channel cannot be added, renamed, or reshaped on one side only.
 */

export interface AppInfo {
  readonly name: string;
  readonly version: string;
  readonly electronVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly packaged: boolean;
  /** Absolute path of the Electron `userData` directory (portable-aware, §17). */
  readonly userDataPath: string;
  /** Absolute path of the main-process log file. */
  readonly logFilePath: string;
  /**
   * How the data location was chosen (§17.6): `portable` (beside the exe),
   * `installed` (%APPDATA%), or `portable-fallback` (a portable build whose exe
   * folder was not writable, so it fell back to %APPDATA%).
   */
  readonly portable: PortableMode;
}

/** Result of the native folder picker; `path` is absent when cancelled. */
export interface ChosenPath {
  readonly path?: string;
}

/** Result of the multi-select import picker; empty when cancelled (§8.5.1, task 14.7). */
export interface ChosenPaths {
  readonly paths: readonly string[];
}

/** Peek the chosen files/folders and preview the import plan (§8.5, task 14.7). */
export interface ImportPlanRequest {
  readonly rootPath: string;
  /** Files and folders the user chose; folders are recursed. */
  readonly paths: readonly string[];
  /** Per-source target-system / collision decisions made in the preview. */
  readonly overrides?: readonly ImportOverride[];
  readonly defaultCollision?: CollisionMode;
}

export interface ImportPlanResult {
  readonly plan: ImportPlan;
}

/** A library opened successfully, with the settings that change implied. */
export interface LibraryOpenResult {
  readonly root: LibraryRoot;
  readonly settings: AppSettings;
}

/** `index` is absent on a first run, or when the stored one was unusable (3.3). */
export interface LibraryIndexResult {
  readonly index?: LibraryIndex;
}

/** A game re-stated against the filesystem (§5.6). */
export interface GameFreshnessResult {
  readonly freshness: GameFreshness;
}

/** A metadata edit on its way to `gamelist.xml` (§6, tasks 4.3 and 4.6). */
export interface GameMetadataWrite {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  /**
   * The game's complete new metadata. A field left out is a field the user
   * cleared — the writer omits empty fields rather than write empty elements.
   */
  readonly metadata: GameMetadata;
  /**
   * True when a person edited this by hand, which marks the changed fields as
   * theirs and protects them from a later scrape (§7.5, task 4.6).
   */
  readonly manual?: boolean;
}

export interface GameMetadataResult {
  readonly gamelistPath: string;
  /** The previous version of the file, kept alongside it (§6). */
  readonly backupPath?: string;
  /** Set when this write imported a legacy gamelist on its way (task 4.2). */
  readonly importedFrom?: string;
  /** The index entry as it now stands; already patched into the stored index. */
  readonly game: IndexedGame;
}

/** One game's slice of a batch metadata write (§8.6, task 17.7). */
export interface GameMetadataEdit {
  readonly system: string;
  readonly romPath: string;
  readonly metadata: GameMetadata;
  readonly manual?: boolean;
}

/**
 * Several metadata edits applied together (task 17.7). Grouped by system so each
 * gamelist is written once and the index is patched once — the batch seam
 * Normalize (§8.6) needs so a whole-library pass does not rewrite the index per
 * game. Best-effort: an edit for a ROM the index no longer knows is skipped.
 */
export interface GameMetadataBatchWrite {
  readonly rootPath: string;
  readonly edits: readonly GameMetadataEdit[];
}

export interface GameMetadataBatchResult {
  /** How many edits were written — games the index still knows. */
  readonly written: number;
  /** The index entries as they now stand; already patched into the stored index. */
  readonly games: readonly IndexedGame[];
}

/**
 * Scans a card an export is about to sync into, and resolves this scope's plan
 * against it (§19.2, §19.5). Everything the plan needs to be built crosses, so
 * the main side plans against the persisted index and scans in one call.
 */
export interface ScanExportTargetRequest {
  readonly rootPath: string;
  /** The chosen card folder to scan. */
  readonly path: string;
  readonly format: ExportFormat;
  readonly scope: ExportScope;
  readonly overwrite: boolean;
  readonly includeBios?: boolean;
  readonly includeUnidentifiedBios?: boolean;
  readonly muos?: MuosExportPayloadOptions;
}

export interface ScanExportTargetResult {
  /** The card resolved against the plan — overwrite-independent (§19.2). */
  readonly profile: TargetProfile;
  /** The confirmation's counts and resolved paths, at the requested overwrite (§19.5). */
  readonly diff: TargetDiff;
}

/** Copies a local file into `Data/<system>/<type>/<basename>.<ext>` (§8.3, task 6.5). */
export interface MediaReplaceRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly type: MediaType;
  /** The file the user picked, from `library:choose-media-file`. */
  readonly sourcePath: string;
}

/** Removes one media file for a game (§8.3, task 6.6). */
export interface MediaDeleteRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly type: MediaType;
}

export interface MediaChangeResult {
  /** The index entry as it now stands; already patched into the stored index. */
  readonly game: IndexedGame;
  /** Where the new file landed (replace), or the file that was removed (delete). */
  readonly path?: string;
  /**
   * Other files a replace had to remove so the resolver picks the new one — a
   * differently-cased or differently-extensioned copy of the same basename
   * (§2.2). Empty for a clean add.
   */
  readonly replaced?: readonly string[];
}

/** Renames a ROM and every file joined to it, in one transaction (§8.4, task 8.2). */
export interface RenameRomRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  /** The new file name without extension; the ROM's own extension is kept. */
  readonly newName: string;
}

/** Moves a ROM — with its media and gamelist entry — to another system (task 8.3). */
export interface MoveRomRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly targetSystem: string;
}

/** Deletes a ROM, optionally with its media and gamelist entry (task 8.4). */
export interface DeleteRomRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly deleteMedia: boolean;
  readonly deleteGamelistEntry: boolean;
}

export interface RomOperationResult {
  readonly kind: 'rename' | 'move' | 'delete';
  /** The resulting index entry (rename/move); already patched into the index. */
  readonly game?: IndexedGame;
  /** Advisories worth surfacing after the fact, e.g. a target-extension mismatch. */
  readonly warnings: readonly string[];
}

/** Removes the orphan media files and gamelist entries the user chose (task 8.6). */
export interface OrphanCleanupRequest {
  readonly rootPath: string;
  /** Absolute paths of orphan media files to delete. */
  readonly media?: readonly string[];
  /** Orphan gamelist entries to drop, by system + basename. */
  readonly gamelistEntries?: readonly { system: string; basename: string }[];
}

export interface OrphanCleanupResult {
  readonly removedMedia: number;
  readonly removedGamelistEntries: number;
}

/** `error` is the shell's own explanation, worth showing rather than swallowing. */
export interface RevealResult {
  readonly revealed: boolean;
  readonly error?: string;
}

/** How many thumbnail cache files were removed (task 10.1). */
export interface ThumbnailCacheClearResult {
  readonly cleared: number;
}

/** Imports a local file into the BIOS folder under its canonical name (§10.6, task 12.6). */
export interface BiosImportRequest {
  readonly rootPath: string;
  /** The file the user picked, from `bios:choose-file`. */
  readonly sourcePath: string;
}

export interface BiosImportResult {
  /** The table entry the imported file's hash resolved to. */
  readonly requirement: BiosRequirement;
  /** Where it landed — `<biosPath>/<canonical name>`. */
  readonly path: string;
  /** The refreshed inventory; already patched into the stored index. */
  readonly inventory: BiosInventory;
}

/** Places a correctly-named copy of a misnamed BIOS file (§10.6, task 12.6). */
export interface BiosFixNameRequest {
  readonly rootPath: string;
  /** The misnamed file's current path. */
  readonly path: string;
  /** Remove the original after copying, rather than keep it (§16.7; default keep). */
  readonly removeOriginal?: boolean;
}

/** Deletes an unknown or bad BIOS file (§10.6, task 12.6). */
export interface BiosDeleteRequest {
  readonly rootPath: string;
  readonly path: string;
}

export interface BiosChangeResult {
  /** The file written (fix) or removed (delete). */
  readonly path: string;
  /** The refreshed inventory; already patched into the stored index. */
  readonly inventory: BiosInventory;
}

/**
 * The outcome of an install request (§20.4). A refusal is a normal outcome, as
 * it is for `launch:play` (§11.5) — the sentence says what is running and how to
 * clear it, rather than the call throwing.
 */
export interface UpdateInstallResult {
  readonly installing: boolean;
  readonly refusal?: string;
}

/** Renderer → main, request/response. */
export interface IpcContract {
  'app:info': { request: void; response: AppInfo };
  'task:start': { request: TaskStartRequest; response: TaskHandle };
  'task:cancel': { request: { taskId: string }; response: { cancelled: boolean } };
  'task:list': { request: void; response: readonly TaskHandle[] };
  'log:write': {
    request: { level: RendererLogLevel; message: string; context?: unknown };
    response: void;
  };
  'settings:read': { request: void; response: AppSettings };
  /** Where `gamelist.xml` files live (§6, task 4.5). */
  'settings:set-gamelist-location': { request: GamelistLocation; response: AppSettings };
  /** Applies a settings-page change — watch, region chain, cache folder (10.1). */
  'settings:update': { request: SettingsPatch; response: AppSettings };
  /** Native folder picker for a settings path (the thumbnail cache folder, 10.1). */
  'settings:choose-directory': { request: { title?: string }; response: ChosenPath };
  /** Empties the on-disk thumbnail cache (task 10.1, §5.6). */
  'settings:clear-thumbnail-cache': { request: void; response: ThumbnailCacheClearResult };
  /** Opens the native folder dialog. Does not validate or persist anything. */
  'library:choose-root': { request: void; response: ChosenPath };
  /** Validates, creates `Data/` and `gamelists/` if needed, and persists (2.1). */
  'library:open-root': { request: { path: string }; response: LibraryOpenResult };
  'library:forget-root': { request: { path: string }; response: AppSettings };
  /** Reads the persisted index for a root — the app's startup read path (§5.4). */
  'library:read-index': { request: { path: string }; response: LibraryIndexResult };
  /** Re-stats one indexed game before the app acts on it (§5.6). */
  'library:check-game': {
    request: { rootPath: string; system: string; romPath: string };
    response: GameFreshnessResult;
  };
  /** Writes one game's metadata to `gamelist.xml` and patches the index (§6). */
  'library:write-metadata': { request: GameMetadataWrite; response: GameMetadataResult };
  /** Writes several games' metadata, one gamelist and one index patch (§8.6, 17.7). */
  'library:write-metadata-batch': {
    request: GameMetadataBatchWrite;
    response: GameMetadataBatchResult;
  };
  /**
   * Native open dialog for a local artwork/video/manual file, filtered to the
   * extensions the media type accepts (§8.3, task 6.5). Chooses only — the copy
   * is a separate, confirmable step.
   */
  'library:choose-media-file': { request: { type: MediaType }; response: ChosenPath };
  /** Copies a chosen file into place and patches the index (§8.3, task 6.5). */
  'library:replace-media': { request: MediaReplaceRequest; response: MediaChangeResult };
  /** Deletes one media file and patches the index (§8.3, task 6.6). */
  'library:delete-media': { request: MediaDeleteRequest; response: MediaChangeResult };
  /** Renames a ROM and its files transactionally, then patches the index (§8.4). */
  'library:rename-rom': { request: RenameRomRequest; response: RomOperationResult };
  /** Moves a ROM to another system transactionally, then patches the index (§8.4). */
  'library:move-rom': { request: MoveRomRequest; response: RomOperationResult };
  /** Deletes a ROM (± media, ± gamelist entry) and patches the index (§8.4). */
  'library:delete-rom': { request: DeleteRomRequest; response: RomOperationResult };
  /** Removes chosen orphan media / gamelist entries and patches the index (§8.4). */
  'library:cleanup-orphans': { request: OrphanCleanupRequest; response: OrphanCleanupResult };
  /** Multi-select native picker for ROMs/archives to import (§8.5.1, task 14.7). */
  'library:choose-import': { request: void; response: ChosenPaths };
  /** Native folder picker for a folder of ROMs to import, recursed (§8.5.1). */
  'library:choose-import-folder': { request: void; response: ChosenPath };
  /** Peeks the chosen files and returns the import plan for the preview (§8.5). */
  'library:plan-import': { request: ImportPlanRequest; response: ImportPlanResult };
  /** Native open dialog for a BIOS file to import (§10.6, task 12.6). Chooses only. */
  'bios:choose-file': { request: void; response: ChosenPath };
  /** Copies a chosen file in under its canonical name; refused if its hash is unknown (§10.6). */
  'bios:import': { request: BiosImportRequest; response: BiosImportResult };
  /** Places a correctly-named copy of a misnamed BIOS file and patches the index (§10.6). */
  'bios:fix-name': { request: BiosFixNameRequest; response: BiosChangeResult };
  /** Deletes an unknown or bad BIOS file and patches the index (§10.6). */
  'bios:delete': { request: BiosDeleteRequest; response: BiosChangeResult };
  /** Decides what a Play action does next — prompt / prepare / warn / spawn (§11.5). */
  'launch:resolve': { request: LaunchRequest; response: LaunchResolution };
  /** Spawns the game's emulator, or refuses with a reason the UI can act on (§11.5). */
  'launch:play': { request: LaunchRequest; response: LaunchResult };
  /** Applies a launch-settings change — default kind, RetroArch folder, per-system (§11.1). */
  'launch:configure': { request: LaunchSettingsPatch; response: AppSettings };
  /** Native open dialog for a custom emulator executable (§11.1, task 13.9). */
  'launch:choose-executable': { request: { system?: string }; response: ChosenPath };
  /**
   * Native exe picker for an existing RetroArch, verified before it comes back
   * (§21.2). **Chooses only** — nothing is persisted until the user confirms, the
   * same posture as `library:choose-root`.
   */
  'launch:choose-retroarch': { request: void; response: RetroArchProbeResult };
  /**
   * Inventories `<install>/cores` and joins it to the library's systems (§21.3).
   * A quick invoke like `export:scan-target` — a bounded `readdir` plus a pure
   * join — not a task.
   */
  'launch:audit-cores': { request: CoreAuditRequest; response: CoreAuditResult };
  /** Terminates a running emulator the app spawned (§11.5, step 4). */
  'launch:terminate': { request: { launchId: string }; response: { terminated: boolean } };
  /** The games currently running in a spawned emulator (§11.5). */
  'launch:list-running': { request: void; response: readonly RunningGame[] };
  /** Native folder picker for a direct-copy export target — SD card, device (§9, task 9.4). */
  'export:choose-directory': { request: void; response: ChosenPath };
  /** Native save dialog for a zip export target, seeded with a suggested name (§9, task 9.5). */
  'export:choose-archive': { request: { suggestedName?: string }; response: ChosenPath };
  /** Scans a card and resolves this scope's plan against it — the sync preview (§19.2). */
  'export:scan-target': { request: ScanExportTargetRequest; response: ScanExportTargetResult };
  /**
   * Hands a media file to the OS default application — the manual-open action
   * (§4.3, task 5.13). Restricted to files inside the open library, like every
   * other path the renderer names.
   */
  'media:open-external': { request: { path: string }; response: MediaOpenResult };
  /**
   * Shows a file in the OS file manager — Reveal in Explorer (§8.4, task 8.7).
   * Restricted to files inside the open library, like every path the renderer
   * names.
   */
  'shell:reveal': { request: { path: string }; response: RevealResult };
  /** The non-secret credential status: dev-key presence + member account (§7.1, 7.2). */
  'scrape:credentials-status': { request: void; response: ScraperCredentialsStatus };
  /** Saves the user's member account (encrypted, §7.2); a blank password keeps it. */
  'scrape:save-credentials': {
    request: ScraperAccountInput;
    response: ScraperCredentialsStatus;
  };
  /** Forgets the stored member account entirely (§7.2). */
  'scrape:clear-credentials': { request: void; response: ScraperCredentialsStatus };
  /** **Test connection** — `ssuserInfos`, reporting quota and threads (7.1). */
  'scrape:test-connection': { request: void; response: ScraperConnection };
  /** Looks a game up and reports what ScreenScraper offers for it (§7.4, 7.16). */
  'scrape:match': { request: ScrapeMatchRequest; response: ScrapeMatchResult };
  /** Downloads the chosen media and writes metadata, fill-gaps (§7.5, 7.16). */
  'scrape:apply': { request: ScrapeApplyRequest; response: ScrapeApplyResult };
  /** A manual game search for the needs-attention picker (7.18). */
  'scrape:search': { request: ScrapeSearchRequest; response: ScrapeSearchResult };
  /**
   * The updater's current state (§20.5). Not a `TaskKind`: every task carries a
   * `rootPath`, and the updater must work on the welcome screen with no library
   * open — so it rides its own push channel, which is also the shape
   * electron-updater's event stream already has.
   */
  'update:status': { request: void; response: UpdateState };
  /** Checks the feed. `manual` bypasses the 6-hour interval — *Check now* (§20.3). */
  'update:check': { request: { manual: boolean }; response: UpdateState };
  /** Downloads the available update — never automatic (§20.3). */
  'update:download': { request: void; response: UpdateState };
  /** Installs and restarts, or refuses with the §20.4 reason. */
  'update:install': { request: void; response: UpdateInstallResult };
  /**
   * Everything Settings ▸ Saves & sync shows (§23.10, §23.11): whether Syncthing
   * is there, what the saves folder looks like, who it is shared with, and any
   * pre-§23.3 saves waiting to be moved.
   *
   * Bounded invokes rather than a task — the app is not performing the transfer,
   * so there is nothing here to cancel (§23.11).
   */
  'sync:status': { request: { rootPath: string }; response: SyncStatus };
  /** Creates the saves folder, or adopts the one already covering that path (§23.4). */
  'sync:configure-folder': { request: { rootPath: string }; response: ConfigureFolderResult };
  /**
   * Takes the Syncthing setup the user already has as the app's own (task
   * 27.12). Writes settings and nothing else: no folder created, no share list
   * touched, no device added — everything it needs already exists.
   */
  'sync:adopt': { request: { rootPath: string }; response: ConfigureFolderResult };
  /** Writes the fenced `.stignore` block, preserving the user's own lines (§23.8). */
  'sync:write-ignores': { request: { rootPath: string }; response: WriteIgnoresResult };
  /** Adds the handheld and shares the folder — PC first, the only order that works (§23.11). */
  'sync:pair': { request: PairRequest; response: PairResult };
  /** The saves folder joined to the library: matched, orphans, mismatches, conflicts (§23.9). */
  'sync:scan-saves': { request: { rootPath: string }; response: SaveScanResult };
  /** Q31's migration, performed only when the user accepts the preview. */
  'sync:migrate-saves': { request: { rootPath: string }; response: MigrateSavesResult };
  /** Applies a change to the §23 settings block — the folder, the three switches. */
  'sync:configure': { request: SyncSettingsPatch; response: AppSettings };
  /**
   * Native folder picker for the save folder, the savestate folder, or a muOS
   * card (§23.12). Savestates get their own purpose because an adopted setup has
   * the two in unrelated places (task 27.13).
   */
  'sync:choose-directory': {
    request: { purpose: 'saves' | 'states' | 'card' | 'folder' };
    response: ChosenPath;
  };
  /**
   * Starts §23.11's `/rest/events` long poll while the panel is open, pushing
   * `sync:changed` when something moves. A **subscription, not a task**: the app
   * is not performing the transfer, so there is nothing to cancel and nothing to
   * report as progress. Idempotent — a second call while watching does nothing.
   */
  'sync:watch': { request: { rootPath: string }; response: { watching: boolean } };
  /** Stops the poll. Safe when nothing is watching. */
  'sync:unwatch': { request: void; response: { watching: boolean } };
  /**
   * The Syncthing tab: every device and folder the daemon has, not only the ones
   * carrying saves. Needs no library root, because none of it is about a library.
   *
   * `target` is another machine's device ID, from `syncthing:remotes`; without
   * one it is this PC. Every call names it, so a change cannot land on whichever
   * machine happens to be on screen by then.
   */
  'syncthing:overview': { request: { target?: string }; response: SyncthingOverview };
  /** One change the user asked for, answered with the overview after it. */
  'syncthing:act': {
    request: { target?: string; action: SyncthingAction };
    response: SyncthingActionResult;
  };
  /** A folder's `.stignore`; no `lines` when Syncthing could not read it. */
  'syncthing:ignores': {
    request: { target?: string; folderId: string };
    response: { lines?: readonly string[] };
  };
  /** Pushes `syncthing:changed` while the tab is on screen. Idempotent per target. */
  'syncthing:watch': { request: { target?: string }; response: { watching: boolean } };
  'syncthing:unwatch': { request: void; response: { watching: boolean } };
  /** Other machines whose Syncthing the tab can manage. Never their keys. */
  'syncthing:remotes': { request: void; response: { remotes: readonly SyncthingRemote[] } };
  'syncthing:add-remote': {
    request: { address: string; apiKey: string };
    response: ConnectRemoteResult;
  };
  'syncthing:forget-remote': {
    request: { id: string };
    response: { remotes: readonly SyncthingRemote[] };
  };
}

/** `error` is the shell's own explanation, worth showing rather than swallowing. */
export interface MediaOpenResult {
  readonly opened: boolean;
  readonly error?: string;
}

export type RendererLogLevel = 'error' | 'warn' | 'info' | 'debug';

export type IpcChannel = keyof IpcContract;

export type IpcRequest<C extends IpcChannel> = IpcContract[C]['request'];
export type IpcResponse<C extends IpcChannel> = IpcContract[C]['response'];

export const IPC_CHANNELS = [
  'app:info',
  'task:start',
  'task:cancel',
  'task:list',
  'log:write',
  'settings:read',
  'settings:set-gamelist-location',
  'settings:update',
  'settings:choose-directory',
  'settings:clear-thumbnail-cache',
  'library:choose-root',
  'library:open-root',
  'library:forget-root',
  'library:read-index',
  'library:check-game',
  'library:write-metadata',
  'library:write-metadata-batch',
  'library:choose-media-file',
  'library:replace-media',
  'library:delete-media',
  'library:rename-rom',
  'library:move-rom',
  'library:delete-rom',
  'library:cleanup-orphans',
  'library:choose-import',
  'library:choose-import-folder',
  'library:plan-import',
  'bios:choose-file',
  'bios:import',
  'bios:fix-name',
  'bios:delete',
  'launch:resolve',
  'launch:play',
  'launch:configure',
  'launch:choose-executable',
  'launch:choose-retroarch',
  'launch:audit-cores',
  'launch:terminate',
  'launch:list-running',
  'export:choose-directory',
  'export:choose-archive',
  'export:scan-target',
  'media:open-external',
  'shell:reveal',
  'scrape:credentials-status',
  'scrape:save-credentials',
  'scrape:clear-credentials',
  'scrape:test-connection',
  'scrape:match',
  'scrape:apply',
  'scrape:search',
  'update:status',
  'update:check',
  'update:download',
  'update:install',
  'sync:status',
  'sync:configure-folder',
  'sync:adopt',
  'sync:write-ignores',
  'sync:pair',
  'sync:scan-saves',
  'sync:migrate-saves',
  'sync:configure',
  'sync:choose-directory',
  'sync:watch',
  'sync:unwatch',
  'syncthing:overview',
  'syncthing:act',
  'syncthing:ignores',
  'syncthing:watch',
  'syncthing:unwatch',
  'syncthing:remotes',
  'syncthing:add-remote',
  'syncthing:forget-remote',
] as const satisfies readonly IpcChannel[];

/**
 * The library root changed on disk while the app was open (§5.6, task 3.13).
 * Carries the system keys the watcher saw touched, so the reaction can be a
 * per-system rescan rather than a full one.
 */
export interface LibraryChangedNotice {
  readonly rootPath: string;
  readonly systems: readonly string[];
}

/**
 * The index was patched directly after a write the app itself performed
 * (§5.5, task 3.10) — a scrape, an edit, a rename. The renderer applies the
 * diff exactly as it would a rescan's, so no rescan is needed.
 */
export interface LibraryPatchedNotice {
  readonly rootPath: string;
  readonly diff: LibraryDiff;
}

/**
 * The BIOS folder changed on disk while the app was open (§10.5, task 12.4).
 * The renderer answers with a BIOS rescan — the folder is not attributed to a
 * system, so it rides its own channel rather than `library:changed`.
 */
export interface BiosChangedNotice {
  readonly rootPath: string;
}

/** A main-process failure the user must be told about (surfaced as a toast). */
export interface AppErrorNotice {
  readonly error: IpcError;
  /** Where it came from, e.g. `uncaughtException`, `task:diagnostics:selftest`. */
  readonly source: string;
  /** True when the main process is no longer in a trustworthy state. */
  readonly fatal: boolean;
}

/** Main → renderer, push-only. */
export interface IpcEventContract {
  'task:event': TaskEvent;
  'app:error': AppErrorNotice;
  'library:changed': LibraryChangedNotice;
  'library:patched': LibraryPatchedNotice;
  'library:bios-changed': BiosChangedNotice;
  /** The set of games running in a spawned emulator changed (§11.5, step 4). */
  'launch:running-changed': RunningGamesNotice;
  /** The updater moved on — checking, available, downloading, ready, failed (§20.5). */
  'update:changed': UpdateState;
  /**
   * Syncthing's event stream said something changed (§23.11). Carries the whole
   * re-read status rather than a delta, because a discontinuity in the event ids
   * resolves to one full re-read — and a panel that patched a number it could
   * not trust would be worse than one that blinked.
   */
  'sync:changed': SyncStatus;
  /** The Syncthing tab's whole view, re-read after something moved. */
  'syncthing:changed': SyncthingOverview;
}

export type IpcEventChannel = keyof IpcEventContract;

export type IpcEventPayload<C extends IpcEventChannel> = IpcEventContract[C];

export const IPC_EVENT_CHANNELS = [
  'task:event',
  'app:error',
  'library:changed',
  'library:patched',
  'library:bios-changed',
  'launch:running-changed',
  'update:changed',
  'sync:changed',
  'syncthing:changed',
] as const satisfies readonly IpcEventChannel[];

/**
 * Compile-time guarantee that the arrays above list *every* contract channel —
 * a channel the preload allow-list forgot would be unreachable at runtime.
 */
type MissingChannels = Exclude<IpcChannel, (typeof IPC_CHANNELS)[number]>;
type MissingEventChannels = Exclude<IpcEventChannel, (typeof IPC_EVENT_CHANNELS)[number]>;

export type ChannelListsAreComplete = [MissingChannels, MissingEventChannels] extends [never, never]
  ? true
  : never;

export const CHANNEL_LISTS_ARE_COMPLETE: ChannelListsAreComplete = true;
