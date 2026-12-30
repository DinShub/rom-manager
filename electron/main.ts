// `UV_THREADPOOL_SIZE` is set in `scripts/build-electron.mjs`'s **banner**, not
// here. libuv sizes its pool the first time anything uses it and ignores the
// variable afterwards, and esbuild runs every bundled module's body before this
// file's — so a statement at the top of this file is not actually first. The
// banner is the only place in the output that is. See the comment there for why
// the default of 4 was the wrong number for a scanner.
import { app, BrowserWindow, dialog, Menu, net, safeStorage, session, shell } from 'electron';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isAppUrl as isAppUrlFor } from '../src/shared/app/app-url';
import type { AppUrlOptions } from '../src/shared/app/app-url';
import { PORTABLE_DATA_DIRNAME, resolveUserDataDir } from '../src/shared/app/portable';
import type { ResolvedUserData } from '../src/shared/app/portable';
import { RendererRecovery } from '../src/shared/app/renderer-recovery';
import {
  EMULATOR_CLOSE_TIMEOUT_MS,
  INDEX_FLUSH_TIMEOUT_MS,
  QuitGate,
  TASK_DRAIN_TIMEOUT_MS,
  quitConfirmation,
  settleWithin,
  waitUntil,
} from '../src/shared/app/shutdown';
import type { RunningWork } from '../src/shared/app/shutdown';
import { toIpcError } from '../src/shared/ipc/errors';
import { taskKindLabel } from '../src/shared/ipc/tasks';
import type { LibraryDiff } from '../src/shared/library/diff';
import { biosDirectoryFor, resolveLibraryLayout } from '../src/shared/library/layout';
import { samePath } from '../src/shared/library/paths';
import { broadcast, flushPendingErrors, notifyError, registerIpcHandlers } from './ipc';
import { BiosStore } from './bios/bios-store';
import { LaunchStore } from './launch/launch-store';
import { PlayHistoryStore } from './launch/play-history-store';
import { RetroArchInstaller } from './launch/retroarch-install';
import { GamelistStore } from './library/gamelist-store';
import { ImportStore } from './library/import-store';
import { IndexStore } from './library/index-store';
import { MediaFileStore } from './library/media-file-store';
import { RomFileStore } from './library/rom-file-store';
import { nodeLibraryFs } from './library/node-fs';
import { watchLibrary } from './library/watcher';
import type { LibraryWatcher } from './library/watcher';
import { createLogger, flushLogs } from './logger';
import type { Logger } from './logger';
import { contentSecurityPolicy } from '../src/shared/app/content-security-policy';
import { MEDIA_SCHEME } from '../src/shared/media/media-url';
import { registerMediaScheme, serveMedia, setMediaRoot } from './media/protocol';
import { ThumbnailCache } from './media/thumbnails';
import { CredentialsStore } from './scrape/credentials-store';
import { ScreenScraperClient } from './scrape/screenscraper-client';
import { ScrapeStore } from './scrape/scrape-store';
import { SyncStore } from './sync/sync-store';
import { SyncthingConsole } from './sync/syncthing-console';
import { SyncthingRemotes } from './sync/syncthing-remotes';
import { SettingsStore } from './settings-store';
import { createTaskManager } from './tasks';
import { createUpdater, resolveUpdateAvailability } from './update/updater';
import type { Updater } from './update/updater';
import type { TaskManager } from '../src/shared/tasks/task-manager';

const DEV_SERVER_URL = 'http://localhost:4200';

/** Schemes a link may be handed to the OS with. */
function isWebUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** Renderer output, relative to the compiled `dist/electron/main.js`. */
const RENDERER_INDEX = path.join(__dirname, '..', 'rom-manager', 'browser', 'index.html');

let appUrlOptions: AppUrlOptions | undefined;

/**
 * Whether a URL is the app itself: the renderer bundle's own files, or — in
 * development only — the dev server, so a packaged app can never be navigated
 * to `localhost` by anything. It used to accept *any* `file:` URL; the rule and
 * its reasons are in `src/shared/app/app-url.ts`. `will-navigate` and every IPC
 * handler's sender check both ask it.
 */
function isAppUrl(url: string): boolean {
  appUrlOptions ??= {
    rendererIndexUrl: pathToFileURL(RENDERER_INDEX).toString(),
    ...(isDevelopment ? { devServerUrl: DEV_SERVER_URL } : {}),
  };
  return isAppUrlFor(url, appUrlOptions);
}

/**
 * The window icon (task 10.5). Only used in development: a packaged build takes
 * its icon from the executable itself, which `electron-builder` stamps from the
 * same `build/icon.ico`. `build/` is not bundled into the app, so this path only
 * resolves when running from the source tree.
 */
const APP_ICON = path.join(__dirname, '..', '..', 'build', 'icon.png');

/** `--dev` is passed by the `desktop` script; packaged builds never load the dev server. */
const isDevelopment = !app.isPackaged && process.argv.includes('--dev');

let logger: Logger;
let tasks: TaskManager;
let launchStore: LaunchStore | undefined;
let updater: Updater | undefined;
let watcher: LibraryWatcher | undefined;
/** Counts `startWatching` calls, so an overtaken one can tell. */
let watchAttempt = 0;
/** Held only so `before-quit` can flush the debounced index write. */
let indexStore: IndexStore | undefined;
/** The library currently open, so watching can be re-evaluated on a settings change. */
let openRoot: string | undefined;
/** `before-quit`'s re-entrancy guard (H9): one shutdown, awaited, then the real quit. */
const quitGate = new QuitGate();
/** Reloads a crashed renderer, up to a limit (review 2026-12). */
const rendererRecovery = new RendererRecovery();

/** What is running right now — the close prompt names it (H9). */
function runningWork(): RunningWork {
  return {
    tasks: tasks?.list().map((task) => taskKindLabel(task.kind)) ?? [],
    games: launchStore?.listRunning().map((game) => game.basename) ?? [],
  };
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'ROM Manager',
    backgroundColor: '#09090b',
    ...(existsSync(APP_ICON) ? { icon: APP_ICON } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.once('ready-to-show', () => window.show());

  // Anything that went wrong before this point — a settings file that would not
  // load, an exception during bootstrap — has been waiting for someone to tell.
  window.webContents.once('did-finish-load', () => flushPendingErrors());

  // External links open in the user's browser, never in an app window — and
  // only if they are actually web links. The popup was already denied; the URL
  // was then handed to the OS regardless of scheme, which makes `file:`,
  // `\\server\share` and every registered protocol handler on the machine
  // reachable from one `window.open`. The app's posture everywhere else is the
  // opposite: `media:open-external` and `shell:reveal` both refuse a path
  // outside the library, on the grounds that handing an arbitrary path to the
  // shell is how a manual-open action becomes an execute-anything action.
  //
  // The only caller is the About dialog's release-notes link, which is always
  // an https GitHub URL, so an allow-list costs nothing.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) {
      void shell.openExternal(url);
    } else {
      logger.warn('Refused to open a non-web URL', { url });
    }
    return { action: 'deny' };
  });

  // Nothing in this app navigates: it is one Angular route tree inside one
  // window. A navigation away from the bundle would carry the preload bridge to
  // whatever it landed on, so anything that is not the app itself is cancelled.
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      logger.warn('Blocked a navigation away from the app', { url });
    }
  });

  // A dead renderer used to be logged and left as a blank window, with tasks and
  // emulators still running behind it and no way to see them. It is reloaded —
  // through `loadRenderer`, not `reload()`: the router has rewritten the address
  // to `…/browser/library`, which is not a file — unless it is a clean exit (a
  // window closing) or a crash loop, which stops and says so.
  window.webContents.on('render-process-gone', (_event, details) => {
    const action = rendererRecovery.onGone(details.reason, Date.now());
    if (action === 'ignore' || quitGate.quitting) {
      logger.info('Renderer process exited', details);
      return;
    }
    logger.error('Renderer process gone', { ...details, action });
    if (window.isDestroyed()) {
      return;
    }
    if (action === 'reload') {
      window.webContents.once('did-finish-load', () =>
        notifyError({
          error: {
            code: 'unknown',
            message: 'The window stopped responding and was reloaded. Anything running carried on.',
            details: `render-process-gone: ${details.reason} (exit code ${details.exitCode})`,
          },
          source: 'renderer:recovered',
          fatal: false,
        }),
      );
      loadRenderer(window);
      return;
    }
    void window.loadURL(
      messagePage(
        'The window keeps crashing',
        `<p>ROM Manager reloaded it several times in the last minute and has stopped trying.</p>
         <p>Restart the app. If it happens again, the log is at <code>${escapeHtml(logger.filePath)}</code>.</p>`,
      ),
    );
  });

  // H9: closing while a game or a task is running asks first, and names what
  // is running. It used to close at once — and quitting killed the emulator
  // (unsaved SRAM gone) and cancelled the tasks without waiting for them.
  let closeConfirmed = false;
  let confirming = false;
  window.on('close', (event) => {
    // Once a quit is under way (`app.quit()`, an update install) the decision
    // has been made; asking again would only stall it.
    if (closeConfirmed || quitGate.quitting) {
      return;
    }
    const prompt = quitConfirmation(runningWork());
    if (prompt === undefined) {
      return;
    }
    event.preventDefault();
    if (confirming) {
      return;
    }
    confirming = true;
    void dialog
      .showMessageBox(window, {
        type: 'warning',
        title: prompt.title,
        message: prompt.message,
        detail: prompt.detail,
        buttons: [...prompt.buttons],
        defaultId: prompt.defaultId,
        cancelId: prompt.cancelId,
        noLink: true,
      })
      .then(({ response }) => {
        if (response === 0 && !window.isDestroyed()) {
          logger.info('Closing with work still running', runningWork());
          closeConfirmed = true;
          window.close();
        }
      })
      .catch((cause: unknown) => {
        logger.warn('The close confirmation failed', { cause: String(cause) });
      })
      .finally(() => {
        confirming = false;
      });
  });

  if (isDevelopment) {
    window.webContents.openDevTools({ mode: 'detach' });
  }
  loadRenderer(window);

  return window;
}

/** Loads the app into a window — at startup, and again after a renderer crash. */
function loadRenderer(window: BrowserWindow): void {
  if (isDevelopment) {
    void window.loadURL(DEV_SERVER_URL);
  } else if (existsSync(RENDERER_INDEX)) {
    void window.loadFile(RENDERER_INDEX);
  } else {
    // Blank-window failure mode from before: say so instead of showing nothing.
    logger.error('Renderer bundle missing', { expected: RENDERER_INDEX });
    void window.loadURL(
      messagePage(
        'Renderer bundle not found',
        `<p>Expected it at <code>${escapeHtml(RENDERER_INDEX)}</code>.</p>
         <p>Run <code>npm run build</code> before packaging.</p>`,
      ),
    );
  }
}

/** A plain page for a failure the renderer cannot show itself. */
function messagePage(title: string, body: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(
    `<body style="background:#09090b;color:#e4e4e7;font:14px system-ui;padding:2rem">
       <h1>${escapeHtml(title)}</h1>
       ${body}
     </body>`,
  )}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Watches whichever library is open (task 3.13), one at a time. The renderer
 * decides what to do about a change — the main process only reports it.
 */
async function startWatching(rootPath: string, settings: SettingsStore): Promise<void> {
  // The open library is also the only place media may be served from (5.6).
  setMediaRoot(rootPath);
  openRoot = rootPath;

  if (watcher !== undefined && samePath(watcher.rootPath, rootPath)) {
    return;
  }
  watcher?.close();
  watcher = undefined;

  // `open-root` and `read-index` both land here for one open, so a later call can
  // overtake this one while it waits; only the latest may set the watcher.
  const attempt = ++watchAttempt;
  const current = await settings.read();
  if (!current.watchLibrary) {
    return;
  }
  const layout = await resolveLibraryLayout(nodeLibraryFs, rootPath);
  if (attempt !== watchAttempt) {
    return;
  }
  watcher = watchLibrary(layout, {
    logger,
    onChange: (systems) => broadcast('library:changed', { rootPath, systems }),
    // Watch the BIOS folder too (§10.5): a file dropped in shows in the coverage
    // view within the debounce window, with no reload (task 12.4).
    biosPath: biosDirectoryFor(nodeLibraryFs, rootPath, current.biosPath),
    onBiosChange: () => broadcast('library:bios-changed', { rootPath }),
  });
}

/** Closes the open library when it is the one just forgotten: no media, no watcher. */
function stopWatching(rootPath: string): void {
  if (openRoot === undefined || !samePath(openRoot, rootPath)) {
    return;
  }
  setMediaRoot(undefined);
  openRoot = undefined;
  watchAttempt++;
  watcher?.close();
  watcher = undefined;
}

/**
 * Re-applies the `watchLibrary` setting to whatever library is open (task 10.1).
 * Toggling watching off in Settings should stop the watcher now, not on the next
 * library open — so the settings handler calls this after a change.
 */
async function reevaluateWatch(settings: SettingsStore): Promise<void> {
  if (openRoot === undefined) {
    return;
  }
  watcher?.close();
  watcher = undefined;
  await startWatching(openRoot, settings);
}

function installErrorBoundary(): void {
  const report = (source: string, cause: unknown, fatal: boolean): void => {
    const error = toIpcError(cause);
    logger.error(`Unhandled ${source}`, error);
    notifyError({ error, source, fatal });
  };

  process.on('uncaughtException', (cause) => report('uncaughtException', cause, true));
  process.on('unhandledRejection', (cause) => report('unhandledRejection', cause, false));
}

/**
 * A Content-Security-Policy on every document the app serves itself.
 *
 * Belt and braces rather than a fix for a known hole: `contextIsolation` and
 * `sandbox` are both on, the renderer only ever loads the bundled local build,
 * and the 2026-08 review found no injection sink — no `innerHTML`, no
 * `bypassSecurityTrust`. What it also found was no CSP anywhere, so a sink
 * introduced later would have nothing standing behind it.
 *
 * The directives follow what the app actually does: scripts and styles from the
 * bundle (`'unsafe-inline'` for styles, because Angular writes component styles
 * inline), images from the bundle and the `rom-media://` scheme, connections to
 * the bundle and that scheme only — ScreenScraper, Syncthing and the update feed
 * are reached from this process, never the renderer — and `object-src 'none'`.
 * Development adds the dev server and its websocket, and nothing else.
 */
function installContentSecurityPolicy(): void {
  const directives = contentSecurityPolicy({
    mediaScheme: MEDIA_SCHEME,
    development: isDevelopment,
  });

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [directives],
      },
    });
  });
}

function bootstrap(): void {
  logger = createLogger(app.getPath('userData'), isDevelopment);
  installErrorBoundary();
  installContentSecurityPolicy();
  logger.info('Starting ROM Manager', {
    version: app.getVersion(),
    packaged: app.isPackaged,
    development: isDevelopment,
    logFile: logger.filePath,
    // Where all app data lives, and how that was decided (§17.6, task 15.3).
    dataMode: portableLocation.mode,
    userData: app.getPath('userData'),
  });

  const userDataPath = app.getPath('userData');
  const settings = new SettingsStore(userDataPath, logger, (message, details, source) =>
    notifyError({
      error: { code: 'io', message, ...(details === undefined ? {} : { details }) },
      source: source ?? 'settings:load',
      fatal: false,
    }),
  );
  const indexes = new IndexStore(userDataPath, logger);
  indexStore = indexes;
  const thumbnails = new ThumbnailCache(userDataPath, logger);
  serveMedia({ logger, thumbnails });
  // Honour a saved thumbnail-cache-folder override once settings are read (10.1).
  void settings.read().then((current) => {
    if (current.thumbnailCacheDir !== undefined) {
      thumbnails.setBaseDir(current.thumbnailCacheDir);
    }
  });
  const onPatched = (rootPath: string, diff: LibraryDiff): void =>
    broadcast('library:patched', { rootPath, diff });
  const gamelists = new GamelistStore(nodeLibraryFs, indexes, settings, logger, onPatched);
  const mediaFiles = new MediaFileStore(indexes, logger, onPatched);
  const romFiles = new RomFileStore(nodeLibraryFs, indexes, settings, logger, onPatched);
  const imports = new ImportStore(nodeLibraryFs, indexes, settings, logger, onPatched);
  const bios = new BiosStore(nodeLibraryFs, indexes, settings, logger, onPatched);

  // Game launching (§11). `net.fetch` (Electron's own network stack) streams the
  // RetroArch and core downloads; the store spawns the emulator and tracks it.
  const retroarchInstaller = new RetroArchInstaller({
    fetch: (url, init) => net.fetch(url, init),
    settings,
    userDataPath,
    logger,
  });
  // §22.8: the session history rides beside settings.json in userData, and only
  // ever hears about managed launches (task 25.5).
  const playHistory = new PlayHistoryStore(userDataPath, logger);
  const launch = new LaunchStore({
    fs: nodeLibraryFs,
    indexes,
    settings,
    gamelists,
    installer: retroarchInstaller,
    userDataPath,
    history: playHistory,
    logger,
    onRunningChanged: (running) => broadcast('launch:running-changed', { running }),
  });
  launchStore = launch;

  // The ScreenScraper HTTP surface (§7). `net.fetch` uses Electron's own network
  // stack — system proxy, certificates — which is what a desktop app wants for an
  // external API; the same transport downloads media (task 7.13).
  const scraperFetch = (url: string, init?: { signal?: AbortSignal }): Promise<Response> =>
    net.fetch(url, init);
  const credentials = new CredentialsStore(app.getPath('userData'), logger);
  const scraperClient = new ScreenScraperClient({ fetch: scraperFetch, logger });
  const scrape = new ScrapeStore({
    indexes,
    credentials,
    gamelists,
    client: scraperClient,
    mediaFetch: scraperFetch,
    settings,
    logger,
    onPatched,
  });

  // Save syncing (§23). It shares `net.fetch` with the scraper — the same reason,
  // Electron's own network stack — but only ever reaches a daemon on this machine
  // or on the LAN, and never installs, starts or stops it (§23.1).
  const sync = new SyncStore({
    settings,
    indexes,
    logger,
    fetch: scraperFetch,
    userDataPath,
    installer: retroarchInstaller,
  });
  const syncthing = new SyncthingConsole({
    sync,
    remotes: new SyncthingRemotes({ userDataPath, cipher: safeStorage, logger }),
    settings,
    logger,
  });
  // §23.6: the kick when a managed session ends. Handed to the launch store as a
  // callback rather than a dependency, so a launch never waits on Syncthing and
  // the two can be built in either order.
  launch.setSyncHooks({
    onSessionEnded: (rootPath) => void sync.kickScan(rootPath),
    checkBeforeLaunch: (rootPath, basename) => sync.checkBeforeLaunch(rootPath, basename),
  });

  // Auto-update (§20). Real only on an installed, packaged build: a portable exe
  // gets the inert updater, which reports why and never fetches (§20.1).
  const availability = resolveUpdateAvailability(app.isPackaged, portableLocation.mode);
  const appUpdater = createUpdater({
    logger,
    settings,
    availability,
    currentVersion: app.getVersion(),
    onChanged: (state) => broadcast('update:changed', state),
  });
  updater = appUpdater;
  logger.info('Update policy resolved', availability);

  tasks = createTaskManager({
    logger,
    fs: nodeLibraryFs,
    indexes,
    settings,
    appVersion: () => app.getVersion(),
    onPatched,
    bios,
    imports,
    launch,
    scrape: { credentials, client: scraperClient, store: scrape },
  });
  registerIpcHandlers({
    logger,
    tasks,
    settings,
    fs: nodeLibraryFs,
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
    updater: appUpdater,
    thumbnails,
    userDataPath,
    portable: portableLocation.mode,
    onRootOpened: (rootPath) => void startWatching(rootPath, settings),
    onRootForgotten: (rootPath) => stopWatching(rootPath),
    onWatchSettingChanged: () => void reevaluateWatch(settings),
    isAppUrl,
  });

  // No application menu (task: remove the File/Edit/View/Window bar). It adds
  // nothing for this app, and its accelerators — copy, paste, undo, select-all —
  // are handled natively by Chromium inside the web content regardless.
  Menu.setApplicationMenu(null);
  createWindow();
  // §20.3: the first check runs well after the window is shown, so it never
  // competes with the startup index load and background rescan.
  appUpdater.start();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

/**
 * The exe's real directory when this is a portable build, or a folder that opts
 * in via a `portable.dat` marker (§17.1, task 15.6); `undefined` otherwise.
 *
 * electron-builder's portable target sets `PORTABLE_EXECUTABLE_DIR` to the true
 * launch directory (the exe self-extracts to `%TEMP%`, so `__dirname` cannot be
 * used — §17.1). The optional marker beside `process.execPath` makes an
 * installed/unpacked build portable too, for power users; off by default.
 */
function portableDirCandidate(): string | undefined {
  const fromEnv = process.env['PORTABLE_EXECUTABLE_DIR'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return fromEnv;
  }
  const exeDir = path.dirname(process.execPath);
  return existsSync(path.join(exeDir, 'portable.dat')) ? exeDir : undefined;
}

/** The real writability probe (§17.2): create the folder, write and delete a probe file. */
function probeWritableDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-probe');
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves where all app data lives and points Electron's `userData` at it — the
 * single seam every store inherits (§5.1, §17). Run at the very top of the module
 * so the logger, the media scheme, the single-instance lock and every store all
 * resolve through the chosen root (task 15.2).
 */
function resolvePortableLocation(): ResolvedUserData {
  const defaultUserData = app.getPath('userData');
  const portableDir = portableDirCandidate();
  const resolved = resolveUserDataDir({
    ...(portableDir === undefined ? {} : { portableDir }),
    defaultUserData,
    dataDirName: PORTABLE_DATA_DIRNAME,
    probeWritable: probeWritableDir,
  });
  // A no-op for `installed`/`portable-fallback` (dir === default); only a writable
  // portable build redirects userData beside the exe.
  if (resolved.dir !== defaultUserData) {
    app.setPath('userData', resolved.dir);
  }
  return resolved;
}

const portableLocation = resolvePortableLocation();

// Privileged schemes have to be declared before the app is ready, so this runs
// at import time rather than in `bootstrap`.
registerMediaScheme();

// One library, one index writer: a second instance would race the first.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window !== undefined) {
      if (window.isMinimized()) {
        window.restore();
      }
      window.focus();
    }
  });

  void app.whenReady().then(bootstrap);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // The tasks are not cancelled here any more: `before-quit` cancels them
    // *and waits* for them, and cancelling first would settle them on the spot
    // and leave nothing to wait for (H9).
    app.quit();
    return;
  }
  tasks?.cancelAll();
});

/**
 * Quitting waits for the work it stops (H9).
 *
 * `before-quit` cannot be awaited, so the first one is held (`preventDefault`),
 * the shutdown runs, and `app.quit()` is called again — which `QuitGate` lets
 * through. It used to do all of this without waiting: tasks were settled on the
 * spot while their runners (and `FileTransaction` rollbacks) were still going,
 * emulators were killed, and the index flush was fired and forgotten.
 */
app.on('before-quit', (event) => {
  const action = quitGate.beforeQuit();
  if (action === 'proceed') {
    return;
  }
  event.preventDefault();
  if (action === 'wait') {
    return;
  }
  void shutDown()
    .catch((cause: unknown) => logger?.error('Shutdown failed', { cause: String(cause) }))
    .finally(() => {
      quitGate.drained();
      app.quit();
    });
});

async function shutDown(): Promise<void> {
  logger?.info('Shutting down', runningWork());
  updater?.dispose();
  // First, so the writes the shutdown itself causes do not start a rescan.
  watcher?.close();

  // Cancelled the way the Cancel button does it — a request — so each runner
  // unwinds, rollbacks included, and leaves the list when it has really
  // stopped. Whatever has not stopped by the ceiling is settled regardless: a
  // quit that never finishes is worse than one that stops waiting.
  const taskManager = tasks as TaskManager | undefined;
  if (taskManager !== undefined && taskManager.activeCount > 0) {
    for (const task of taskManager.list()) {
      taskManager.cancel(task.taskId);
    }
    const stopped = await waitUntil(() => taskManager.activeCount === 0, {
      timeoutMs: TASK_DRAIN_TIMEOUT_MS,
    });
    if (!stopped) {
      logger?.warn('Tasks did not stop in time; quitting anyway', {
        still: taskManager.list().map((task) => task.kind),
      });
    }
    taskManager.cancelAll();
  }

  // A running emulator is a detached child; closing it with the app is the safe
  // default (§11.7 leaves making this a setting to Q12). `terminateAll` may be
  // synchronous or return a promise — `settleWithin` waits for either, and a
  // closing emulator that hangs costs the ceiling, not the quit.
  const launch = launchStore;
  if (launch !== undefined) {
    const closed = await settleWithin(() => launch.terminateAll(), EMULATOR_CLOSE_TIMEOUT_MS);
    if (closed !== 'settled') {
      logger?.warn('Emulators did not close cleanly', { outcome: closed });
    }
  }

  // The index's write is debounced, so a quit within the window would drop the
  // last patches — including the ones the tasks above wrote while stopping.
  const indexes = indexStore;
  if (indexes !== undefined) {
    const flushed = await settleWithin(() => indexes.flush(), INDEX_FLUSH_TIMEOUT_MS);
    if (flushed !== 'settled') {
      logger?.warn('The library index did not flush before quitting', { outcome: flushed });
    }
  }
  logger?.info('Shut down');
  // Last, and synchronous: log lines are batched now, so anything still in the
  // buffer — including the shutdown lines above — exists only in memory until
  // this runs.
  flushLogs();
}
