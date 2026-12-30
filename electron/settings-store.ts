import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { retryTransient } from '../src/shared/app/fs-retry';
import {
  SETTINGS_BACKUP_FILE_NAME,
  SETTINGS_FILE_NAME,
  forgetRoot,
  normaliseSettings,
  recoverSettings,
  rememberRoot,
  settingsRecoveryMessage,
  unusablePrimaryName,
} from '../src/shared/settings/settings';
import type {
  AppSettings,
  SettingsRecovery,
  SettingsSource,
} from '../src/shared/settings/settings';
import { writeJsonAtomic } from './fs-atomic';
import type { Logger } from './logger';

/**
 * How a recovery, or a save that failed, reaches the user. Injected so the store
 * stays testable. `source` says which: `settings:load` or `settings:write`.
 */
export type SettingsNotifier = (
  message: string,
  detail: string | undefined,
  source?: 'settings:load' | 'settings:write',
) => void;

/**
 * Owns `userData/settings.json` (task 2.2).
 *
 * Reads are cached and never throw: a missing file is a first run, and a
 * corrupt one is a file the user (or a crash) mangled — either way the app
 * starts rather than refusing to start at all. Writes are queued so two
 * overlapping updates cannot interleave and lose one another.
 *
 * But "starts" is not the same as "starts from defaults". Settings hold the
 * library roots, the sync configuration and the window layout, and none of it
 * can be rebuilt the way a rescan rebuilds the index — so a file that fails to
 * load is answered with `settings.json.bak`, the last copy that parsed, and
 * only then with defaults. Whichever of the two it lands on, the user is told:
 * being handed the first-run screen with no explanation is how this looked from
 * the outside, and it is indistinguishable from the app having forgotten
 * everything on purpose.
 */
export class SettingsStore {
  readonly filePath: string;
  readonly backupPath: string;
  readonly #logger: Logger;
  readonly #notify: SettingsNotifier | undefined;
  #cached: AppSettings | undefined;
  #loading: Promise<AppSettings> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  /**
   * Where the unusable `settings.json` goes before the first save replaces it,
   * when the load had to fall back — `undefined` once it is safely aside (or
   * when there was nothing to keep).
   */
  #setAsideAs: string | undefined;
  /** True after a failed save, so a run of failures is reported once. */
  #writeFailing = false;

  constructor(userDataPath: string, logger: Logger, notify?: SettingsNotifier) {
    this.filePath = path.join(userDataPath, SETTINGS_FILE_NAME);
    this.backupPath = path.join(userDataPath, SETTINGS_BACKUP_FILE_NAME);
    this.#logger = logger.child('settings');
    this.#notify = notify;
  }

  async read(): Promise<AppSettings> {
    if (this.#cached !== undefined) {
      return this.#cached;
    }
    // Concurrent first reads share one load, and a load that finishes *after* an
    // update has already populated the cache must not overwrite it. Without both,
    // a background write racing a UI read silently reverted in memory — which is
    // exactly what the §20 updater does when it records `lastCheckedAt` while the
    // settings dialog is reading.
    this.#loading ??= this.#load();
    const loaded = await this.#loading;
    this.#loading = undefined;
    this.#cached ??= loaded;
    return this.#cached;
  }

  /** Applies a pure reducer to the current settings and persists the result. */
  async update(reduce: (current: AppSettings) => AppSettings): Promise<AppSettings> {
    const run = this.#queue.then(async (): Promise<AppSettings> => {
      const next = normaliseSettings(reduce(await this.read()));
      this.#cached = next;
      try {
        // A file that would not load is moved aside before anything replaces
        // it. If it will not move, nothing is written over it this time.
        await this.#setAsideUnusablePrimary();
        await writeJsonAtomic(this.filePath, next);
        this.#writeFailing = false;
      } catch (cause) {
        // The in-memory settings still apply for this session. That used to be
        // all — a log line — so a save that never landed looked exactly like
        // one that had, until the next launch. Now the user is told, once per
        // run of failures.
        this.#logger.error('Could not write settings.json', cause);
        if (!this.#writeFailing) {
          this.#writeFailing = true;
          this.#notify?.(
            'Your settings could not be saved. Changes apply until you quit, but will be lost then unless a later save succeeds.',
            String(cause),
            'settings:write',
          );
        }
      }
      return next;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  rememberRoot(rootPath: string): Promise<AppSettings> {
    return this.update((current) => rememberRoot(current, rootPath));
  }

  forgetRoot(rootPath: string): Promise<AppSettings> {
    return this.update((current) => forgetRoot(current, rootPath));
  }

  async #load(): Promise<AppSettings> {
    // Both are read before either is judged. Whether the primary is usable is
    // `recoverSettings`'s decision, not this one's, and reading a second small
    // file at startup costs nothing next to the failure mode it closes.
    const [file, backup] = await Promise.all([
      readSource(this.filePath),
      readSource(this.backupPath),
    ]);
    const recovery = recoverSettings(file, backup);

    this.#report(recovery);
    this.#setAsideAs = unusablePrimaryName(recovery, new Date());
    if (recovery.source === 'file' && file.kind === 'text') {
      // This file parsed, so it is worth keeping a copy of. Best-effort: a
      // backup that cannot be written is not a reason to fail the load.
      await writeFile(this.backupPath, file.text, 'utf8').catch((cause: unknown) => {
        this.#logger.warn('Could not refresh settings.json.bak', cause);
      });
    }
    return recovery.settings;
  }

  /**
   * Renames the `settings.json` that would not load to `#setAsideAs`, once.
   * Throws when it is still there and will not move, so the caller does not
   * write over it; a file that has since vanished has nothing left to keep.
   */
  async #setAsideUnusablePrimary(): Promise<void> {
    const name = this.#setAsideAs;
    if (name === undefined) {
      return;
    }
    const aside = path.join(path.dirname(this.filePath), name);
    try {
      await retryTransient(() => rename(this.filePath, aside));
      this.#logger.warn('Moved the settings file that would not load aside', { kept: aside });
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'ENOENT') {
        throw cause;
      }
    }
    this.#setAsideAs = undefined;
  }

  /** Logs a recovery and, when there is something to say, tells the user. */
  #report(recovery: SettingsRecovery): void {
    if (recovery.source === 'file' || recovery.source === 'first-run') {
      return;
    }
    const context = { failure: recovery.failure, detail: recovery.detail };
    if (recovery.source === 'backup') {
      this.#logger.warn('Restored settings from settings.json.bak', context);
    } else {
      this.#logger.error('Could not load settings; starting from defaults', context);
    }
    const message = settingsRecoveryMessage(recovery);
    if (message !== undefined) {
      this.#notify?.(message, recovery.detail, 'settings:load');
    }
  }
}

/**
 * Reads a candidate settings file, keeping "not there" apart from "would not
 * read". A file held open for a moment (`EBUSY`/`EPERM` from a scanner or a
 * sync client) is retried briefly first: treated as final, that blip sent the
 * app to the backup or to defaults.
 */
async function readSource(filePath: string): Promise<SettingsSource> {
  try {
    return { kind: 'text', text: await retryTransient(() => readFile(filePath, 'utf8')) };
  } catch (cause) {
    const code = (cause as { code?: string } | null)?.code;
    return code === 'ENOENT'
      ? { kind: 'absent' }
      : { kind: 'error', detail: `${code ?? 'read failed'}: ${String(cause)}` };
  }
}
