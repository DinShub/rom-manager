import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import type { IpcMainInvokeEvent, OpenDialogOptions, SaveDialogOptions } from 'electron';
import { existsSync } from 'node:fs';
import nodePath from 'node:path';

import type {
  AppErrorNotice,
  IpcChannel,
  IpcEventChannel,
  IpcEventPayload,
  IpcRequest,
  IpcResponse,
} from '../src/shared/ipc/contract';
import { admitLibraryRoot } from '../src/shared/app/library-root';
import { samePath } from '../src/shared/library/paths';
import type { PortableMode } from '../src/shared/app/portable';
import { canInstallNow } from '../src/shared/app/update';
import { ipcFail, ipcOk, toIpcError } from '../src/shared/ipc/errors';
import type { IpcError, IpcResult } from '../src/shared/ipc/errors';
import { isTaskKind, taskKindLabel } from '../src/shared/ipc/tasks';
import type { LibraryWriteFs } from '../src/shared/library/fs';
import { importableExtensions } from '../src/shared/library/import-plan';
import { findGame } from '../src/shared/library/library-index';
import { MEDIA_EXTENSIONS, isMediaType } from '../src/shared/library/media';
import type { MediaType } from '../src/shared/library/media';
import { checkGameFreshness } from '../src/shared/library/staleness';
import { isLogLevel } from '../src/shared/logging/log-level';
import { summariseForLog } from '../src/shared/logging/summarise';
import type { LaunchSettingsPatch } from '../src/shared/launch/launch-settings';
import {
  applySettingsPatch,
  setGamelistLocation,
  updateLaunchSettings,
} from '../src/shared/settings/settings';
import type { SettingsPatch } from '../src/shared/settings/settings';
import { parseSyncthingAction } from '../src/shared/sync/syncthing-overview';
import type { TaskManager } from '../src/shared/tasks/task-manager';
import type { BiosStore } from './bios/bios-store';
import type { LaunchStore } from './launch/launch-store';
import { scanExportTarget } from './library/export-task';
import type { GamelistStore } from './library/gamelist-store';
import { isCollisionMode, normaliseImportOverrides } from './library/import-store';
import type { ImportStore } from './library/import-store';
import type { IndexStore } from './library/index-store';
import type { MediaFileStore } from './library/media-file-store';
import type { RomFileStore } from './library/rom-file-store';
import { openLibraryRoot } from './library/root';
import { isInsideMediaRoot, isServableMedia } from './media/protocol';
import type { ThumbnailCache } from './media/thumbnails';
import type { Logger } from './logger';
import type { ScrapeStore } from './scrape/scrape-store';
import type { SyncStore } from './sync/sync-store';
import type { SyncthingConsole } from './sync/syncthing-console';
import type { SettingsStore } from './settings-store';
import type { Updater } from './update/updater';

/**
 * Whether an invoke came from the app's own page. Set once by
 * `registerIpcHandlers`; until then every sender is refused, so a handler can
 * never answer before the rule exists.
 */
let isTrustedSender: (url: string) => boolean = () => false;

/** Typed `ipcMain.handle` — the handler signature is derived from the contract. */
function handle<C extends IpcChannel>(
  logger: Logger,
  channel: C,
  handler: (
    request: IpcRequest<C>,
    event: IpcMainInvokeEvent,
  ) => Promise<IpcResponse<C>> | IpcResponse<C>,
): void {
  ipcMain.handle(
    channel,
    async (event, request: IpcRequest<C>): Promise<IpcResult<IpcResponse<C>>> => {
      // Defence in depth (review 2026-12): the preload bridge goes wherever the
      // window goes, and `launch:configure` + `launch:play` together run any
      // exe. `will-navigate` already keeps the window on the app; this refuses
      // a frame that is somewhere else anyway — a subframe, or a navigation
      // that slipped past. A frame that is gone has no URL, and is refused too.
      const senderUrl = event.senderFrame?.url;
      if (
        senderUrl === undefined ||
        event.senderFrame?.parent !== null ||
        !isTrustedSender(senderUrl)
      ) {
        logger.warn('Refused an IPC call from outside the app', { channel, senderUrl });
        return ipcFail(invalidRequest('This call is only accepted from the app itself.'));
      }
      try {
        return ipcOk(await handler(request, event));
      } catch (cause) {
        const error = toIpcError(cause);
        // `cancelled` is a normal outcome, not a defect. The request is
        // summarised, not logged whole: a batch write is megabytes, and the log
        // rotates at 2 MB, taking the history that would explain it along.
        logger.log(error.code === 'cancelled' ? 'debug' : 'error', `${channel} failed`, {
          error,
          request: summariseForLog(request),
        });
        return ipcFail(error);
      }
    },
  );
}

/**
 * The library root a request names, if the user has chosen it (M32).
 *
 * One policy for both handlers that arm the media boundary — `open-root` and
 * `read-index` — in `admitLibraryRoot`; see `src/shared/app/library-root.ts` for
 * why drive roots are admitted and how the boundary is scoped for them.
 */
async function knownLibraryRoot(
  settings: SettingsStore,
  requested: string,
  picked: readonly string[] = [],
): Promise<string | undefined> {
  const current = await settings.read();
  return admitLibraryRoot(
    requested,
    {
      ...(current.libraryRoot === undefined ? {} : { libraryRoot: current.libraryRoot }),
      recentRoots: current.recentRoots,
    },
    picked,
  );
}

function invalidRequest(message: string): IpcError {
  return { code: 'invalid-request', message };
}

/** The shared shape of a media replace/delete request, before the extras. */
function isMediaChangeRequest(
  request: unknown,
): request is { rootPath: string; system: string; romPath: string; type: MediaType } {
  return (
    request !== null &&
    typeof request === 'object' &&
    typeof (request as Record<string, unknown>)['rootPath'] === 'string' &&
    typeof (request as Record<string, unknown>)['system'] === 'string' &&
    typeof (request as Record<string, unknown>)['romPath'] === 'string' &&
    isMediaType((request as Record<string, unknown>)['type'])
  );
}

/** The shared shape of a ROM file operation, before the per-operation extras. */
function isRomRequest(
  request: unknown,
): request is { rootPath: string; system: string; romPath: string } & Record<string, unknown> {
  return (
    request !== null &&
    typeof request === 'object' &&
    typeof (request as Record<string, unknown>)['rootPath'] === 'string' &&
    typeof (request as Record<string, unknown>)['system'] === 'string' &&
    typeof (request as Record<string, unknown>)['romPath'] === 'string'
  );
}

/** A friendly label for the open dialog's file filter. */
function mediaFilterName(type: MediaType): string {
  if (type === 'videos') {
    return 'Videos';
  }
  return type === 'manuals' ? 'Documents' : 'Images';
}

/** Sends a push-channel payload to every open window. */
export function broadcast<C extends IpcEventChannel>(
  channel: C,
  payload: IpcEventPayload<C>,
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
  }
}

/**
 * Notices raised before the renderer could hear them.
 *
 * `notifyError` is called from the error boundary and from stores built during
 * `bootstrap`, both of which run before the first window has loaded its
 * listeners. `webContents.send` into a window that is not listening yet is not
 * an error — it is simply dropped, which made a startup failure invisible
 * everywhere but the log. They queue instead, and go out when the renderer is
 * ready.
 */
const pendingErrors: AppErrorNotice[] = [];
/** A cap, so a boot loop that fails repeatedly cannot grow this without bound. */
const MAX_PENDING_ERRORS = 10;
let renderersReady = false;

export function notifyError(notice: AppErrorNotice): void {
  if (!renderersReady) {
    if (pendingErrors.length < MAX_PENDING_ERRORS) {
      pendingErrors.push(notice);
    }
    return;
  }
  broadcast('app:error', notice);
}

/** Called once the first window has finished loading: delivers what was held. */
export function flushPendingErrors(): void {
  renderersReady = true;
  for (const notice of pendingErrors.splice(0, pendingErrors.length)) {
    broadcast('app:error', notice);
  }
}

export interface IpcDependencies {
  readonly logger: Logger;
  readonly tasks: TaskManager;
  readonly settings: SettingsStore;
  readonly fs: LibraryWriteFs;
  readonly indexes: IndexStore;
  readonly gamelists: GamelistStore;
  readonly mediaFiles: MediaFileStore;
  readonly romFiles: RomFileStore;
  readonly imports: ImportStore;
  readonly bios: BiosStore;
  readonly launch: LaunchStore;
  readonly scrape: ScrapeStore;
  /** Save syncing (§23, task 27.4) — probe, folder, pairing, the scan kick. */
  readonly sync: SyncStore;
  /** The Syncthing tab — every device and folder, not only the saves. */
  readonly syncthing: SyncthingConsole;
  /** The auto-updater, real on an installed build and inert otherwise (§20.1). */
  readonly updater: Updater;
  readonly thumbnails: ThumbnailCache;
  /** The default thumbnail-cache base folder, when the setting names no other (10.1). */
  readonly userDataPath: string;
  /** How the data location was resolved, for `app:info` (§17.6, task 15.3). */
  readonly portable: PortableMode;
  /** Starts or stops watching whichever root is open (task 3.13). */
  readonly onRootOpened: (rootPath: string) => void;
  /** Re-applies the `watchLibrary` setting to the open root after a change (10.1). */
  /** A library was taken off the list; if it is the open one, it is open no more. */
  readonly onRootForgotten: (rootPath: string) => void;
  readonly onWatchSettingChanged: () => void;
  /** Whether a sender frame's URL is the app itself — every handler asks first. */
  readonly isAppUrl: (url: string) => boolean;
}

export function registerIpcHandlers({
  logger,
  tasks,
  settings,
  fs,
  indexes,
  gamelists,
  mediaFiles,
  romFiles,
  imports,
  bios,
  launch,
  scrape,
  sync,
  syncthing,
  updater,
  thumbnails,
  userDataPath,
  portable,
  onRootOpened,
  onRootForgotten,
  onWatchSettingChanged,
  isAppUrl,
}: IpcDependencies): void {
  isTrustedSender = isAppUrl;
  const rendererLog = logger.child('renderer');
  /**
   * The folder the native library picker last returned (M32). It is how a new
   * library becomes known: `open-root` admits it, or a remembered root, and
   * nothing else — so a folder can only arm the media boundary if the user
   * chose it in a dialog the renderer cannot fake.
   */
  let pickedRoot: string | undefined;

  handle(logger, 'app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electronVersion: process.versions.electron ?? 'unknown',
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    userDataPath: app.getPath('userData'),
    logFilePath: logger.filePath,
    portable,
  }));

  handle(logger, 'task:start', (request) => {
    if (request === null || typeof request !== 'object' || !isTaskKind(request.kind)) {
      throw invalidRequest('task:start requires a known task kind.');
    }
    const taskHandle = tasks.start(request);
    logger.debug('Task started', taskHandle);
    return taskHandle;
  });

  handle(logger, 'task:cancel', (request) => {
    if (request === null || typeof request !== 'object' || typeof request.taskId !== 'string') {
      throw invalidRequest('task:cancel requires a taskId.');
    }
    return { cancelled: tasks.cancel(request.taskId) };
  });

  handle(logger, 'task:list', () => tasks.list());

  handle(logger, 'log:write', (request) => {
    if (request === null || typeof request !== 'object' || typeof request.message !== 'string') {
      throw invalidRequest('log:write requires a message.');
    }
    rendererLog.log(
      isLogLevel(request.level) ? request.level : 'info',
      request.message,
      request.context,
    );
  });

  handle(logger, 'settings:read', () => settings.read());

  handle(logger, 'settings:set-gamelist-location', async (request) => {
    if (request === null || typeof request !== 'object') {
      throw invalidRequest('settings:set-gamelist-location requires a location.');
    }
    // One authority for what a valid location is: `setGamelistLocation`
    // normalises, so a mode this build does not know — or a custom location
    // with no folder behind it — lands on the ES-DE default rather than
    // splitting the rule between here and there.
    return settings.update((current) => setGamelistLocation(current, request));
  });

  handle(logger, 'settings:update', async (request) => {
    if (request === null || typeof request !== 'object') {
      throw invalidRequest('settings:update requires a settings patch.');
    }
    const patch = request as SettingsPatch;
    const next = await settings.update((current) => applySettingsPatch(current, patch));

    // Reconcile the side effects of the fields that have them. `applySettingsPatch`
    // has already validated everything, so these read the *result*, not the request.
    if ('thumbnailCacheDir' in patch) {
      thumbnails.setBaseDir(next.thumbnailCacheDir ?? userDataPath);
    }
    // Both toggling watching and moving the BIOS folder change what the watcher
    // should be watching, so both re-evaluate it (task 12.4).
    if ('watchLibrary' in patch || 'biosPath' in patch) {
      onWatchSettingChanged();
    }
    return next;
  });

  handle(logger, 'settings:choose-directory', async (request, event) => {
    const title =
      request !== null && typeof request === 'object' && typeof request.title === 'string'
        ? request.title
        : 'Choose a folder';
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title,
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory'],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });

  handle(logger, 'settings:clear-thumbnail-cache', async () => {
    const cleared = await thumbnails.clear();
    logger.info('Cleared the thumbnail cache', { cleared });
    return { cleared };
  });

  handle(logger, 'library:choose-root', async (_request, event) => {
    const current = await settings.read();
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose your ROM library folder',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory'],
      ...(current.libraryRoot === undefined ? {} : { defaultPath: current.libraryRoot }),
    };

    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);

    const [chosen] = result.filePaths;
    if (result.canceled || chosen === undefined) {
      return {};
    }
    pickedRoot = chosen;
    return { path: chosen };
  });

  handle(logger, 'library:open-root', async (request) => {
    if (request === null || typeof request !== 'object' || typeof request.path !== 'string') {
      throw invalidRequest('library:open-root requires a path.');
    }
    // M32: the same rule `read-index` applies, plus the folder just picked.
    // This used to take any path with a `Roms/` subfolder and arm the media
    // boundary on it — S6's `read-index` gate, reachable around the side.
    const admitted = await knownLibraryRoot(
      settings,
      request.path,
      pickedRoot === undefined ? [] : [pickedRoot],
    );
    if (admitted === undefined) {
      throw invalidRequest(
        'That folder has not been chosen as a library — pick it with “Choose library folder”.',
      );
    }
    const root = await openLibraryRoot(fs, admitted);
    if (root.createdDirectories.length > 0) {
      logger.info('Created missing library folders', {
        root: root.path,
        created: root.createdDirectories,
      });
    }
    const updated = await settings.rememberRoot(root.path);
    onRootOpened(root.path);
    return { root, settings: updated };
  });

  handle(logger, 'library:forget-root', async (request) => {
    if (request === null || typeof request !== 'object' || typeof request.path !== 'string') {
      throw invalidRequest('library:forget-root requires a path.');
    }
    // Forgetting a library means forgetting what we learned about it, too.
    await indexes.discard(request.path);
    if (pickedRoot !== undefined && samePath(pickedRoot, request.path)) {
      pickedRoot = undefined;
    }
    onRootForgotten(request.path);
    return settings.forgetRoot(request.path);
  });

  handle(logger, 'library:read-index', async (request) => {
    if (request === null || typeof request !== 'object' || typeof request.path !== 'string') {
      throw invalidRequest('library:read-index requires a path.');
    }
    // `onRootOpened` arms media serving — its first act is `setMediaRoot` — and
    // `isInsideMediaRoot` is the *only* gate on the `rom-media://` handler,
    // `media:open-external` (which reaches `shell.openPath`) and `shell:reveal`.
    // This handler used to take any string and set the media root to it, which
    // is the whole gate handed to the caller. `library:open-root` validates via
    // `openLibraryRoot`; this one validated nothing.
    //
    // It cannot simply be removed — `library.service.ts` calls it at startup
    // without `open-root`, so it is how media serving is armed on launch. What
    // was missing is the check that the path is a library this app knows about.
    //
    // It no longer refuses a drive root (M32): `open-root` admitted one, so a
    // dedicated ROM drive opened once and then 403'd every tile after each
    // restart. The disk-wide boundary that refusal guarded against is closed
    // where it lives instead — `setMediaRoot` scopes a drive root to its own
    // `Roms`, `Data` and `BIOS`.
    const known = await knownLibraryRoot(settings, request.path);
    if (known === undefined) {
      throw invalidRequest('That folder is not one of this app’s libraries.');
    }
    const index = await indexes.load(known);
    onRootOpened(known);
    return index === undefined ? {} : { index };
  });

  handle(logger, 'library:check-game', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      typeof request.system !== 'string' ||
      typeof request.romPath !== 'string'
    ) {
      throw invalidRequest('library:check-game requires a rootPath, system and romPath.');
    }

    const index = indexes.current(request.rootPath) ?? (await indexes.load(request.rootPath));
    const game = index === undefined ? undefined : findGame(index, request.system, request.romPath);
    if (game === undefined) {
      // Not indexed at all is the strongest form of stale there is.
      return {
        freshness: {
          system: request.system,
          basename: '',
          romPath: request.romPath,
          state: 'missing' as const,
          rom: 'missing' as const,
          media: [],
          stale: true,
        },
      };
    }
    return { freshness: await checkGameFreshness(fs, game) };
  });

  handle(logger, 'library:write-metadata', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      typeof request.system !== 'string' ||
      typeof request.romPath !== 'string' ||
      request.metadata === null ||
      typeof request.metadata !== 'object'
    ) {
      throw invalidRequest(
        'library:write-metadata requires a rootPath, system, romPath and metadata.',
      );
    }

    // The store patches the index and announces it itself, so a task runner
    // calling it directly (Phases 7 and 8) gets the same behaviour (3.10).
    return gamelists.writeMetadata({
      rootPath: request.rootPath,
      system: request.system,
      romPath: request.romPath,
      metadata: request.metadata,
      manual: request.manual === true,
    });
  });

  handle(logger, 'library:write-metadata-batch', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      !Array.isArray(request.edits)
    ) {
      throw invalidRequest('library:write-metadata-batch requires a rootPath and an edits array.');
    }
    for (const edit of request.edits) {
      if (
        edit === null ||
        typeof edit !== 'object' ||
        typeof edit.system !== 'string' ||
        typeof edit.romPath !== 'string' ||
        edit.metadata === null ||
        typeof edit.metadata !== 'object'
      ) {
        throw invalidRequest('each edit needs a system, romPath and metadata.');
      }
    }

    // Grouped and index-patched once by the store (task 17.7) — the batch seam
    // Normalize (§8.6) uses so a whole-library pass is not one index write a game.
    return gamelists.writeMetadataBatch({
      rootPath: request.rootPath,
      edits: request.edits.map((edit) => ({
        system: edit.system,
        romPath: edit.romPath,
        metadata: edit.metadata,
        manual: edit.manual === true,
      })),
    });
  });

  handle(logger, 'library:choose-media-file', async (request, event) => {
    if (request === null || typeof request !== 'object' || !isMediaType(request.type)) {
      throw invalidRequest('library:choose-media-file requires a known media type.');
    }
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: `Choose a ${request.type} file`,
      buttonLabel: 'Use this file',
      properties: ['openFile'],
      filters: [
        {
          name: mediaFilterName(request.type),
          // Electron wants extensions without the leading dot.
          extensions: MEDIA_EXTENSIONS[request.type].map((extension) => extension.slice(1)),
        },
      ],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });

  handle(logger, 'library:replace-media', async (request) => {
    if (!isMediaChangeRequest(request) || typeof request.sourcePath !== 'string') {
      throw invalidRequest(
        'library:replace-media requires a rootPath, system, romPath, type and sourcePath.',
      );
    }
    // Like the metadata writer, the store patches the index and announces the
    // change itself, so nothing here has to trigger a rescan (task 3.10).
    return mediaFiles.replace({
      rootPath: request.rootPath,
      system: request.system,
      romPath: request.romPath,
      type: request.type,
      sourcePath: request.sourcePath,
    });
  });

  handle(logger, 'library:delete-media', async (request) => {
    if (!isMediaChangeRequest(request)) {
      throw invalidRequest('library:delete-media requires a rootPath, system, romPath and type.');
    }
    return mediaFiles.delete({
      rootPath: request.rootPath,
      system: request.system,
      romPath: request.romPath,
      type: request.type,
    });
  });

  handle(logger, 'library:rename-rom', async (request) => {
    if (!isRomRequest(request) || typeof request.newName !== 'string') {
      throw invalidRequest('library:rename-rom requires a rootPath, system, romPath and newName.');
    }
    // The store re-stats, plans, runs the transaction, patches the index and
    // announces it, so this handler only checks the request is well-formed.
    return romFiles.rename(request);
  });

  handle(logger, 'library:move-rom', async (request) => {
    if (!isRomRequest(request) || typeof request.targetSystem !== 'string') {
      throw invalidRequest(
        'library:move-rom requires a rootPath, system, romPath and targetSystem.',
      );
    }
    return romFiles.move(request);
  });

  handle(logger, 'library:delete-rom', async (request) => {
    if (
      !isRomRequest(request) ||
      typeof request.deleteMedia !== 'boolean' ||
      typeof request.deleteGamelistEntry !== 'boolean'
    ) {
      throw invalidRequest(
        'library:delete-rom requires a rootPath, system, romPath and two flags.',
      );
    }
    return romFiles.delete(request);
  });

  handle(logger, 'library:cleanup-orphans', async (request) => {
    if (request === null || typeof request !== 'object' || typeof request.rootPath !== 'string') {
      throw invalidRequest('library:cleanup-orphans requires a rootPath.');
    }
    // The store only ever removes files the index already knows to be orphans,
    // so a malformed selection here can at worst be a no-op, never a delete of
    // something it should not touch.
    return romFiles.cleanupOrphans({
      rootPath: request.rootPath,
      media: Array.isArray(request.media)
        ? request.media.filter((path): path is string => typeof path === 'string')
        : [],
      gamelistEntries: Array.isArray(request.gamelistEntries)
        ? request.gamelistEntries.filter(
            (entry): entry is { system: string; basename: string } =>
              entry !== null &&
              typeof entry === 'object' &&
              typeof (entry as Record<string, unknown>)['system'] === 'string' &&
              typeof (entry as Record<string, unknown>)['basename'] === 'string',
          )
        : [],
    });
  });

  handle(logger, 'library:choose-import', async (_request, event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose ROMs or archives to import',
      buttonLabel: 'Add these',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'ROMs & archives', extensions: importableExtensions() },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    return result.canceled ? { paths: [] } : { paths: result.filePaths };
  });

  handle(logger, 'library:choose-import-folder', async (_request, event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose a folder of ROMs to import',
      buttonLabel: 'Add this folder',
      properties: ['openDirectory'],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });

  handle(logger, 'library:plan-import', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      !Array.isArray(request.paths)
    ) {
      throw invalidRequest('library:plan-import requires a rootPath and paths.');
    }
    const paths = request.paths.filter((path): path is string => typeof path === 'string');
    if (paths.length === 0) {
      throw invalidRequest('library:plan-import needs at least one file or folder.');
    }
    // The store lists each archive and runs the same pure planner the renderer
    // will show — no bytes are touched, only peeked.
    const plan = await imports.plan({
      rootPath: request.rootPath,
      paths,
      overrides: normaliseImportOverrides(request.overrides),
      ...(isCollisionMode(request.defaultCollision)
        ? { defaultCollision: request.defaultCollision }
        : {}),
    });
    return { plan };
  });

  handle(logger, 'bios:choose-file', async (_request, event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose a BIOS file to import',
      buttonLabel: 'Import',
      properties: ['openFile'],
      filters: [
        { name: 'BIOS images', extensions: ['bin', 'rom', 'img', 'bios'] },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });

  handle(logger, 'bios:import', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      typeof request.sourcePath !== 'string'
    ) {
      throw invalidRequest('bios:import requires a rootPath and sourcePath.');
    }
    // The store hashes the file, refuses it if no known BIOS matches, copies it
    // in under the canonical name, then patches the index and announces it.
    return bios.import({ rootPath: request.rootPath, sourcePath: request.sourcePath });
  });

  handle(logger, 'bios:fix-name', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      typeof request.path !== 'string'
    ) {
      throw invalidRequest('bios:fix-name requires a rootPath and path.');
    }
    return bios.fixName({
      rootPath: request.rootPath,
      path: request.path,
      ...(request.removeOriginal === true ? { removeOriginal: true } : {}),
    });
  });

  handle(logger, 'bios:delete', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      typeof request.path !== 'string'
    ) {
      throw invalidRequest('bios:delete requires a rootPath and path.');
    }
    return bios.delete({ rootPath: request.rootPath, path: request.path });
  });

  handle(logger, 'launch:resolve', (request) => {
    if (!namesOneGame(request)) {
      throw invalidRequest('launch:resolve requires a rootPath, system and romPath.');
    }
    return launch.resolve(request);
  });

  handle(logger, 'launch:play', (request) => {
    if (!namesOneGame(request)) {
      throw invalidRequest('launch:play requires a rootPath, system and romPath.');
    }
    return launch.play(request);
  });

  handle(logger, 'launch:configure', (request) => {
    if (request === null || typeof request !== 'object') {
      throw invalidRequest('launch:configure requires a launch-settings patch.');
    }
    // One authority for a valid launch config: `updateLaunchSettings` normalises,
    // so an invalid custom emulator (no executable) is dropped here rather than
    // trusted because it came over IPC.
    return settings.update((current) =>
      updateLaunchSettings(current, request as LaunchSettingsPatch),
    );
  });

  handle(logger, 'launch:choose-executable', async (_request, event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose an emulator executable',
      buttonLabel: 'Use this emulator',
      properties: ['openFile'],
      filters: [
        // No `.bat`/`.cmd`: Node refuses to spawn a batch file without a shell
        // (CVE-2024-27980), and launches never go through one (§11.5).
        { name: 'Programs', extensions: ['exe', 'com'] },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });

  handle(logger, 'launch:choose-retroarch', async (_request, event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose your RetroArch executable',
      buttonLabel: 'Use this install',
      properties: ['openFile'],
      // Seeded at the usual places; the app never scans the machine (§21.2).
      ...(defaultRetroArchDir() === undefined ? {} : { defaultPath: defaultRetroArchDir() }),
      filters: [
        { name: 'RetroArch', extensions: ['exe'] },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    if (result.canceled || chosen === undefined) {
      return {};
    }
    // Chooses only: the probe reports, and nothing is persisted until the user
    // confirms with a `launch:configure` of their own (§21.2).
    return { probe: await launch.probeRetroArch(chosen) };
  });

  handle(logger, 'launch:audit-cores', async (request) => {
    if (request === null || typeof request !== 'object' || !Array.isArray(request.systems)) {
      throw invalidRequest('launch:audit-cores requires a systems array.');
    }
    const systems = request.systems
      .filter(
        (system): system is { system: string; games?: number } =>
          system !== null &&
          typeof system === 'object' &&
          typeof (system as { system?: unknown }).system === 'string',
      )
      .map((system) => ({
        system: system.system,
        ...(typeof system.games === 'number' ? { games: system.games } : {}),
      }));
    return launch.auditCores(systems);
  });

  handle(logger, 'launch:terminate', (request) => {
    if (request === null || typeof request !== 'object' || typeof request.launchId !== 'string') {
      throw invalidRequest('launch:terminate requires a launchId.');
    }
    return { terminated: launch.terminate(request.launchId) };
  });

  handle(logger, 'launch:list-running', () => launch.listRunning());

  handle(logger, 'export:choose-directory', async (_request, event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Choose a folder to export into',
      buttonLabel: 'Export here',
      properties: ['openDirectory', 'createDirectory'],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });

  handle(logger, 'export:choose-archive', async (request, event) => {
    const suggested =
      request !== null && typeof request === 'object' && typeof request.suggestedName === 'string'
        ? request.suggestedName
        : 'library.zip';
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: SaveDialogOptions = {
      title: 'Save the export as a zip archive',
      buttonLabel: 'Export',
      defaultPath: suggested,
      filters: [{ name: 'Zip archive', extensions: ['zip'] }],
    };
    const result =
      owner === null
        ? await dialog.showSaveDialog(options)
        : await dialog.showSaveDialog(owner, options);
    return result.canceled || !result.filePath ? {} : { path: result.filePath };
  });

  handle(logger, 'export:scan-target', async (request) => {
    if (
      request === null ||
      typeof request !== 'object' ||
      typeof request.rootPath !== 'string' ||
      typeof request.path !== 'string' ||
      (request.format !== 'es-de' && request.format !== 'muos') ||
      request.scope === null ||
      typeof request.scope !== 'object'
    ) {
      throw invalidRequest('export:scan-target requires a rootPath, path, format and scope.');
    }
    // The shared resolver plans against the persisted index and scans the card,
    // returning the compact profile + diff — the write re-scans and never trusts
    // this preview (§19.2). `scanExportTarget` validates the scope itself.
    return scanExportTarget(indexes, {
      rootPath: request.rootPath,
      path: request.path,
      format: request.format,
      scope: request.scope,
      overwrite: request.overwrite === true,
      includeBios: request.includeBios === true,
      includeUnidentifiedBios: request.includeUnidentifiedBios === true,
      ...(request.muos ? { muos: request.muos } : {}),
    });
  });

  handle(logger, 'media:open-external', async (request) => {
    if (request === null || typeof request !== 'object' || typeof request.path !== 'string') {
      throw invalidRequest('media:open-external requires a path.');
    }
    // Same rule as the media protocol: the renderer may name files inside the
    // open library and nowhere else. Handing an arbitrary path to the shell is
    // how a manual-open action becomes an execute-anything action.
    if (!(await isServableMedia(request.path))) {
      throw invalidRequest('That is not a picture, video or manual in the open library.');
    }

    const error = await shell.openPath(request.path);
    if (error !== '') {
      logger.warn('The shell refused to open a file', { path: request.path, error });
      return { opened: false, error };
    }
    return { opened: true };
  });

  handle(logger, 'shell:reveal', async (request) => {
    if (request === null || typeof request !== 'object' || typeof request.path !== 'string') {
      throw invalidRequest('shell:reveal requires a path.');
    }
    // Same boundary as the media protocol and the open action: the renderer may
    // point the file manager at files inside the open library and nowhere else.
    if (!isInsideMediaRoot(request.path)) {
      throw invalidRequest('That file is not inside the open library.');
    }
    shell.showItemInFolder(request.path);
    return { revealed: true };
  });

  handle(logger, 'scrape:credentials-status', () => scrape.credentialsStatus());

  handle(logger, 'scrape:save-credentials', (request) => {
    if (request === null || typeof request !== 'object') {
      throw invalidRequest('scrape:save-credentials requires the member account fields.');
    }
    // Only the member account is user-entered — the developer key is embedded at
    // build time. A blank password means "keep the saved one" (§7.2).
    return scrape.saveCredentials({
      ssid: asString(request.ssid),
      sspassword: asString(request.sspassword),
    });
  });

  handle(logger, 'scrape:clear-credentials', () => scrape.clearCredentials());

  handle(logger, 'scrape:test-connection', () => scrape.testConnection());

  handle(logger, 'scrape:match', (request) => {
    if (!namesOneGame(request)) {
      throw invalidRequest('scrape:match requires a rootPath, system and romPath.');
    }
    return scrape.match(request);
  });

  handle(logger, 'scrape:apply', (request) => {
    if (!namesOneGame(request)) {
      throw invalidRequest('scrape:apply requires a rootPath, system and romPath.');
    }
    const mediaTypes = Array.isArray(request.mediaTypes)
      ? request.mediaTypes.filter(isMediaType)
      : [];
    const replaceMediaTypes = Array.isArray(request.replaceMediaTypes)
      ? request.replaceMediaTypes.filter(isMediaType)
      : undefined;
    return scrape.apply({
      rootPath: request.rootPath,
      system: request.system,
      romPath: request.romPath,
      mediaTypes,
      ...(request.mode === 'overwrite' || request.mode === 'fill-gaps'
        ? { mode: request.mode }
        : {}),
      ...(replaceMediaTypes === undefined ? {} : { replaceMediaTypes }),
      ...(typeof request.gameId === 'number' ? { gameId: request.gameId } : {}),
    });
  });

  handle(logger, 'scrape:search', (request) => {
    if (!namesOneGame(request) || typeof request.term !== 'string' || request.term.trim() === '') {
      throw invalidRequest('scrape:search requires a rootPath, system, romPath and term.');
    }
    return scrape.search(request);
  });

  handle(logger, 'update:status', () => updater.state());

  handle(logger, 'update:check', (request) =>
    updater.check(request !== null && typeof request === 'object' && request.manual === true),
  );

  handle(logger, 'update:download', () => updater.download());

  handle(logger, 'update:install', () => {
    // §20.4, wired to the real sources: an install never interrupts work. The
    // refusal is returned, not thrown — a refusal is a normal outcome here, as it
    // is for `launch:play` (§11.5).
    const verdict = canInstallNow(updater.state(), {
      availability: updater.availability(),
      tasksRunning: tasks.list().map((task) => taskKindLabel(task.kind)),
      gamesRunning: launch.listRunning().map((game) => game.basename),
    });
    if (!verdict.ok) {
      logger.info('Refused to install an update', { refusal: verdict.refusal });
      return { installing: false, refusal: verdict.refusal };
    }
    updater.install();
    return { installing: true };
  });

  /* ---------------------------------------------------------------------- */
  /* §23 — saves and savestates (task 27.5–27.8)                             */
  /* ---------------------------------------------------------------------- */

  handle(logger, 'sync:status', (request) => sync.status(rootOf(request, 'sync:status')));

  handle(logger, 'sync:configure-folder', (request) =>
    sync.configureFolder(rootOf(request, 'sync:configure-folder')),
  );

  handle(logger, 'sync:adopt', (request) => sync.adopt(rootOf(request, 'sync:adopt')));

  handle(logger, 'sync:write-ignores', (request) =>
    sync.writeIgnores(rootOf(request, 'sync:write-ignores')),
  );

  handle(logger, 'sync:pair', (request) => {
    if (request === null || typeof request !== 'object' || typeof request.rootPath !== 'string') {
      throw invalidRequest('sync:pair requires a library root.');
    }
    return sync.pair(request);
  });

  handle(logger, 'sync:scan-saves', (request) =>
    sync.scanSaves(rootOf(request, 'sync:scan-saves')),
  );

  handle(logger, 'sync:migrate-saves', (request) =>
    sync.migrateSaves(rootOf(request, 'sync:migrate-saves')),
  );

  handle(logger, 'sync:configure', async (request) => {
    if (request === null || typeof request !== 'object') {
      throw invalidRequest('sync:configure requires a sync-settings patch.');
    }
    // Through the block's own reducer, so an invalid folder id or a relative
    // saves path is dropped here rather than trusted because it came over IPC.
    return settings.update((current) => applySettingsPatch(current, { sync: request }));
  });

  handle(logger, 'sync:watch', (request) => {
    // The push carries the whole status (§23.11): a discontinuity in the event
    // ids means one full re-read, so there is no delta worth sending.
    sync.watch(rootOf(request, 'sync:watch'), (status) => broadcast('sync:changed', status));
    return { watching: true };
  });

  handle(logger, 'sync:unwatch', () => {
    sync.unwatch();
    return { watching: false };
  });

  const syncthingTarget = (request: { target?: unknown } | undefined): string | undefined => {
    const target = request?.target;
    if (target !== undefined && (typeof target !== 'string' || target === '')) {
      // Never read as "this PC": that would send the change to the wrong machine.
      throw invalidRequest('A Syncthing target must be a device ID.');
    }
    return target;
  };

  handle(logger, 'syncthing:overview', (request) => syncthing.overview(syncthingTarget(request)));

  handle(logger, 'syncthing:act', (request) => {
    const action = parseSyncthingAction(request?.action);
    if (action === undefined) {
      throw invalidRequest('syncthing:act requires a complete action.');
    }
    return syncthing.act(action, syncthingTarget(request));
  });

  handle(logger, 'syncthing:ignores', async (request) => {
    if (typeof request?.folderId !== 'string' || request.folderId.trim() === '') {
      throw invalidRequest('syncthing:ignores requires a folder id.');
    }
    const lines = await syncthing.ignoreLines(request.folderId, syncthingTarget(request));
    return lines === undefined ? {} : { lines };
  });

  handle(logger, 'syncthing:watch', (request) => {
    syncthing.watch(
      (overview) => broadcast('syncthing:changed', overview),
      syncthingTarget(request),
    );
    return { watching: true };
  });

  handle(logger, 'syncthing:unwatch', () => {
    syncthing.unwatch();
    return { watching: false };
  });

  handle(logger, 'syncthing:remotes', async () => ({ remotes: await syncthing.remotes() }));

  handle(logger, 'syncthing:add-remote', (request) => {
    if (typeof request?.address !== 'string' || typeof request.apiKey !== 'string') {
      throw invalidRequest('syncthing:add-remote requires an address and an API key.');
    }
    return syncthing.addRemote(request.address, request.apiKey);
  });

  handle(logger, 'syncthing:forget-remote', async (request) => {
    if (typeof request?.id !== 'string') {
      throw invalidRequest('syncthing:forget-remote requires a device ID.');
    }
    return { remotes: await syncthing.forgetRemote(request.id) };
  });

  handle(logger, 'sync:choose-directory', async (request, event) => {
    const purpose = request !== null && typeof request === 'object' ? request.purpose : 'saves';
    const forCard = purpose === 'card';
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: forCard
        ? 'Choose the muOS card'
        : purpose === 'states'
          ? 'Choose the folder for savestates'
          : purpose === 'folder'
            ? 'Choose the folder to sync'
            : 'Choose the folder for save files',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', ...(forCard ? [] : (['createDirectory'] as const))],
    };
    const result =
      owner === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(owner, options);
    const [chosen] = result.filePaths;
    return result.canceled || chosen === undefined ? {} : { path: chosen };
  });
}

/** Every `sync:` channel names one library root; this is that one check. */
function rootOf(request: unknown, channel: string): string {
  const rootPath = (request as { rootPath?: unknown } | null)?.rootPath;
  if (typeof rootPath !== 'string' || rootPath.trim() === '') {
    throw invalidRequest(`${channel} requires a library root.`);
  }
  return rootPath;
}

/**
 * Where the exe picker opens: the common RetroArch homes, in the order a user is
 * likely to have one. The app **never scans** the machine for installs (§21.2) —
 * this only seeds the dialog, and an install anywhere else is one click away.
 */
function defaultRetroArchDir(): string | undefined {
  const candidates = [
    process.env['ProgramFiles'],
    process.env['LOCALAPPDATA'],
    process.env['ProgramFiles(x86)'],
  ];
  for (const base of candidates) {
    if (base === undefined || base.trim() === '') {
      continue;
    }
    const candidate = nodePath.join(base, 'RetroArch');
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates.find((base) => base !== undefined && base.trim() !== '');
}

/** True when a request carries the rootPath/system/romPath a scrape needs. */
function namesOneGame(request: unknown): boolean {
  return (
    request !== null &&
    typeof request === 'object' &&
    typeof (request as Record<string, unknown>)['rootPath'] === 'string' &&
    typeof (request as Record<string, unknown>)['system'] === 'string' &&
    typeof (request as Record<string, unknown>)['romPath'] === 'string'
  );
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
