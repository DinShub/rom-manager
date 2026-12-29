import { autoUpdater } from 'electron-updater';
import type { ProgressInfo, UpdateDownloadedEvent, UpdateInfo } from 'electron-updater';

import type { PortableMode } from '../../src/shared/app/portable';
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_STARTUP_DELAY_MS,
  canCheckForUpdates,
  initialUpdateState,
  releaseUrl,
  resolveAvailability,
  resolveCheckDecision,
} from '../../src/shared/app/update';
import type {
  CheckDecision,
  UpdateAvailability,
  UpdateSettings,
  UpdateState,
} from '../../src/shared/app/update';
import { toIpcError } from '../../src/shared/ipc/errors';
import type { Logger } from '../logger';
import { isMetered } from '../net/metered';
import type { SettingsStore } from '../settings-store';

/**
 * The `electron-updater` seam (§20.5, task 20.4).
 *
 * Deliberately thin: it constructs the updater, sets the three flags §20.3's
 * policy depends on, routes its log into the app logger, and translates its six
 * events into one broadcast `UpdateState`. It **decides** nothing — when a check
 * is due, whether an install may run, and what the status line reads all live in
 * the pure `src/shared/app/update.ts` (the testing boundary).
 *
 * It refuses to construct on a notify-only or unpackaged build (§20.1), so on a
 * portable exe nothing is scheduled and nothing is ever fetched: the surfaces
 * render the `unavailable` state and link to Releases instead.
 */

/**
 * Env-gated development override so the §20.13 smoke can drive the real chain
 * against a local static feed. This is electron-updater's own testing path
 * (`forceDevUpdateConfig` + a `dev-app-update.yml` beside the project), never on
 * in a normal `npm run desktop`, and logged loudly when it is.
 */
export const FORCE_DEV_UPDATES_ENV = 'ROM_MANAGER_DEV_UPDATES';

export function devUpdatesForced(): boolean {
  return process.env[FORCE_DEV_UPDATES_ENV] === '1';
}

/**
 * §20.1's table, plus the one development escape hatch. Everything real goes
 * through the pure `resolveAvailability`; only the forced dev case is added here,
 * where `process.env` may be read.
 */
export function resolveUpdateAvailability(
  packaged: boolean,
  portable: PortableMode,
): UpdateAvailability {
  if (!packaged && devUpdatesForced()) {
    return {
      capability: 'full',
      build: 'installed',
      reason: 'Development build pointed at a local update feed.',
    };
  }
  return resolveAvailability({ packaged, portable });
}

export interface UpdaterDeps {
  readonly logger: Logger;
  readonly settings: SettingsStore;
  readonly availability: UpdateAvailability;
  /** The running app's version — what an `up-to-date` state reports. */
  readonly currentVersion: string;
  /** Broadcasts every state change on `update:changed` (§20.5). */
  readonly onChanged: (state: UpdateState) => void;
  /**
   * §22.1's connection probe; the real WinRT one unless a test injects another.
   * Only ever consulted for an automatic check that is otherwise due.
   */
  readonly isMetered?: () => Promise<boolean>;
}

export interface Updater {
  /** What this build may do about an update (§20.1) — the §20.4 guard's input. */
  availability(): UpdateAvailability;
  /** The last state the updater produced — what `update:status` answers with. */
  state(): UpdateState;
  /** Starts the §20.3 schedule: once after the startup delay, then every interval. */
  start(): void;
  /** Checks now. `manual` bypasses the interval — the *Check now* button. */
  check(manual: boolean): Promise<UpdateState>;
  /** Downloads the available update; refused in any other state (§20.3). */
  download(): Promise<UpdateState>;
  /** Quits and installs silently (§20.8). The §20.4 guard runs before this. */
  install(): void;
  /** Clears the schedule — called on shutdown. */
  dispose(): void;
}

/**
 * The real updater, or an inert one that only ever reports why it cannot update
 * (§20.1). Both satisfy `Updater`, so nothing above this has to branch.
 */
export function createUpdater(deps: UpdaterDeps): Updater {
  return deps.availability.capability === 'full'
    ? new ElectronUpdater(deps)
    : new InertUpdater(deps.availability);
}

class InertUpdater implements Updater {
  readonly #availability: UpdateAvailability;
  readonly #state: UpdateState;

  constructor(availability: UpdateAvailability) {
    this.#availability = availability;
    this.#state = { status: 'unavailable', availability };
  }

  availability(): UpdateAvailability {
    return this.#availability;
  }

  state(): UpdateState {
    return this.#state;
  }

  start(): void {
    // Nothing is scheduled and nothing is fetched (§20.1).
  }

  async check(): Promise<UpdateState> {
    return this.#state;
  }

  async download(): Promise<UpdateState> {
    return this.#state;
  }

  install(): void {
    // Never — installing the NSIS setup over a portable exe splits the data
    // folder in two, which is the migration §17.3 refuses to perform.
  }

  dispose(): void {
    // Nothing was ever scheduled.
  }
}

class ElectronUpdater implements Updater {
  readonly #deps: UpdaterDeps;
  readonly #logger: Logger;
  #state: UpdateState;
  #info: UpdateInfo | undefined;
  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #intervalTimer: ReturnType<typeof setInterval> | undefined;
  #checking = false;
  /** When the feed was last read successfully, for a `failed` state's context. */
  #checkedAt: string | undefined;

  constructor(deps: UpdaterDeps) {
    this.#deps = deps;
    this.#logger = deps.logger.child('update');
    this.#state = initialUpdateState(deps.availability);

    // §20.3: check on its own, move bytes only when asked. Both flags are the
    // opposite of electron-updater's defaults, so neither is optional.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    // §20.9: an already-updated user is never walked backwards; a bad release is
    // fixed by shipping a *higher* version.
    autoUpdater.allowDowngrade = false;
    autoUpdater.forceDevUpdateConfig = devUpdatesForced();
    autoUpdater.logger = {
      info: (message) => this.#logger.info(String(message)),
      warn: (message) => this.#logger.warn(String(message)),
      error: (message) => this.#logger.error(String(message)),
      debug: (message) => this.#logger.debug(String(message)),
    };

    autoUpdater.on('checking-for-update', () => this.#set({ status: 'checking' }));
    autoUpdater.on('update-available', (info: UpdateInfo) => {
      this.#info = info;
      void this.#stampChecked();
      this.#set(availableState(info));
    });
    autoUpdater.on('update-not-available', () => {
      this.#info = undefined;
      const lastCheckedAt = new Date().toISOString();
      void this.#stampChecked(lastCheckedAt);
      this.#set({ status: 'up-to-date', version: this.#deps.currentVersion, lastCheckedAt });
    });
    autoUpdater.on('download-progress', (progress: ProgressInfo) => {
      const version = this.#info?.version ?? this.#deps.currentVersion;
      this.#set({
        status: 'downloading',
        version,
        received: Math.max(0, Math.round(progress.transferred)),
        ...(progress.total > 0 ? { total: Math.round(progress.total) } : {}),
      });
    });
    autoUpdater.on('update-downloaded', (event: UpdateDownloadedEvent) => {
      this.#info = event;
      this.#set({ status: 'ready', version: event.version, url: releaseUrl(event.version) });
    });
    autoUpdater.on('error', (cause: Error) => {
      // §20.3: a failure is not an event the user must dismiss. It is recorded,
      // shown in place, and retried on the next interval — no toast, no modal.
      const error = toIpcError(cause);
      this.#logger.warn('Update check or download failed', error);
      this.#set({ status: 'failed', error, ...this.#lastCheckedAt() });
    });
  }

  availability(): UpdateAvailability {
    return this.#deps.availability;
  }

  state(): UpdateState {
    return this.#state;
  }

  start(): void {
    // Delayed so the first check never competes with the startup index load and
    // background rescan (§5.4) — the path the startup budget was won on.
    this.#startupTimer = setTimeout(() => {
      void this.#checkIfDue();
      this.#intervalTimer = setInterval(() => void this.#checkIfDue(), UPDATE_CHECK_INTERVAL_MS);
    }, UPDATE_STARTUP_DELAY_MS);
    this.#startupTimer.unref?.();
  }

  async check(manual: boolean): Promise<UpdateState> {
    // `ready` refuses too (M31): a re-check wiped the downloaded state while
    // `autoInstallOnAppQuit` still installed it. The pure guard says why.
    if (this.#checking || !canCheckForUpdates(this.#state)) {
      return this.#state;
    }
    if (!manual) {
      const settings = await this.#deps.settings.read();
      const decision = await this.#automaticDecision(settings.updates);
      if (!decision.check) {
        if (decision.reason === 'metered') {
          this.#noteMeteredSkip();
        }
        return this.#state;
      }
      // Both of those waits — the second runs a program — leave time for someone
      // to press Download, and a check now would wipe the state it set (M31).
      if (this.#checking || !canCheckForUpdates(this.#state)) {
        return this.#state;
      }
    }
    this.#checking = true;
    try {
      await autoUpdater.checkForUpdates();
    } catch (cause) {
      // `checkForUpdates` both emits `error` and rejects; the event already set
      // the state, so this only keeps the promise from escaping.
      this.#logger.debug('checkForUpdates rejected', { cause: String(cause) });
    } finally {
      this.#checking = false;
    }
    return this.#state;
  }

  async download(): Promise<UpdateState> {
    if (this.#state.status !== 'available') {
      return this.#state;
    }
    const version = this.#state.version;
    this.#set({ status: 'downloading', version, received: 0 });
    try {
      await autoUpdater.downloadUpdate();
    } catch (cause) {
      this.#logger.debug('downloadUpdate rejected', { cause: String(cause) });
    }
    return this.#state;
  }

  install(): void {
    // §20.8: silent, because an assisted installer re-runs its wizard pages on
    // every update otherwise; force-run-after, because a silent assisted install
    // is reported not to relaunch on its own.
    this.#logger.info('Installing update and restarting', { version: this.#info?.version });
    autoUpdater.quitAndInstall(true, true);
  }

  dispose(): void {
    if (this.#startupTimer !== undefined) {
      clearTimeout(this.#startupTimer);
      this.#startupTimer = undefined;
    }
    if (this.#intervalTimer !== undefined) {
      clearInterval(this.#intervalTimer);
      this.#intervalTimer = undefined;
    }
  }

  async #checkIfDue(): Promise<void> {
    try {
      await this.check(false);
    } catch (cause) {
      this.#logger.debug('Scheduled update check failed', { cause: String(cause) });
    }
  }

  /**
   * §20.3's "is it due" plus §22.1's "should it stand down", in that order.
   *
   * The order is the point: the connection is only probed for a check that was
   * going to happen, so a restart an hour after the last check spawns nothing,
   * and the gate costs one PowerShell run per six hours at worst.
   */
  async #automaticDecision(updates: UpdateSettings): Promise<CheckDecision> {
    const now = new Date();
    const due = resolveCheckDecision(updates.lastCheckedAt, now, updates);
    if (!due.check || !updates.skipOnMetered) {
      return due;
    }
    return resolveCheckDecision(updates.lastCheckedAt, now, updates, await this.#metered());
  }

  /** Never throws and never blocks the check: an unknown connection is not metered. */
  async #metered(): Promise<boolean> {
    try {
      return await (this.#deps.isMetered ?? (() => isMetered({ logger: this.#logger })))();
    } catch (cause) {
      this.#logger.debug('Metered check failed; treating as unmetered', { cause: String(cause) });
      return false;
    }
  }

  /**
   * Says that a check stood down, but only over an `idle` state: every other
   * status already carries a truer sentence (an available update, a download, a
   * failure), and a skipped *automatic* check does not supersede any of them.
   */
  #noteMeteredSkip(): void {
    if (this.#state.status !== 'idle' || this.#state.skipped === 'metered') {
      return;
    }
    this.#logger.debug('Automatic update check skipped on a metered connection');
    this.#set({
      status: 'idle',
      ...(this.#state.lastCheckedAt === undefined
        ? {}
        : { lastCheckedAt: this.#state.lastCheckedAt }),
      skipped: 'metered',
    });
  }

  #set(state: UpdateState): void {
    this.#state = state;
    this.#deps.onChanged(state);
  }

  /** Records a completed check, so `shouldCheck` and the Settings line agree. */
  async #stampChecked(at = new Date().toISOString()): Promise<void> {
    this.#checkedAt = at;
    try {
      await this.#deps.settings.update((current) => ({
        ...current,
        updates: { ...current.updates, lastCheckedAt: at },
      }));
    } catch (cause) {
      this.#logger.warn('Could not record the update check time', { cause: String(cause) });
    }
  }

  /**
   * The last **successful** check, carried into a `failed` state so the UI can
   * still say when it last managed to look. A failure deliberately does not stamp
   * it: the next interval should retry, not consider itself up to date (§20.9).
   */
  #lastCheckedAt(): { lastCheckedAt?: string } {
    return this.#checkedAt === undefined ? {} : { lastCheckedAt: this.#checkedAt };
  }
}

/** The `available` state an `UpdateInfo` describes (§20.5). */
function availableState(info: UpdateInfo): UpdateState {
  const bytes = info.files.find((file) => typeof file.size === 'number')?.size;
  return {
    status: 'available',
    version: info.version,
    url: releaseUrl(info.version),
    ...(typeof info.releaseDate === 'string' && info.releaseDate !== ''
      ? { releasedAt: info.releaseDate }
      : {}),
    ...(bytes === undefined ? {} : { bytes }),
  };
}
