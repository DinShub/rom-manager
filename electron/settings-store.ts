import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  SETTINGS_FILE_NAME,
  defaultSettings,
  forgetRoot,
  normaliseSettings,
  rememberRoot,
} from '../src/shared/settings/settings';
import type { AppSettings } from '../src/shared/settings/settings';
import { writeJsonAtomic } from './fs-atomic';
import type { Logger } from './logger';

/**
 * Owns `userData/settings.json` (task 2.2).
 *
 * Reads are cached and never throw: a missing file is a first run, and a
 * corrupt one is a file the user (or a crash) mangled — either way the app
 * starts on defaults rather than refusing to start at all. Writes are queued so
 * two overlapping updates cannot interleave and lose one another.
 */
export class SettingsStore {
  readonly filePath: string;
  readonly #logger: Logger;
  #cached: AppSettings | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(userDataPath: string, logger: Logger) {
    this.filePath = path.join(userDataPath, SETTINGS_FILE_NAME);
    this.#logger = logger.child('settings');
  }

  async read(): Promise<AppSettings> {
    if (this.#cached !== undefined) {
      return this.#cached;
    }
    this.#cached = await this.#load();
    return this.#cached;
  }

  /** Applies a pure reducer to the current settings and persists the result. */
  async update(reduce: (current: AppSettings) => AppSettings): Promise<AppSettings> {
    const run = this.#queue.then(async (): Promise<AppSettings> => {
      const next = normaliseSettings(reduce(await this.read()));
      this.#cached = next;
      try {
        await writeJsonAtomic(this.filePath, next);
      } catch (cause) {
        // The in-memory settings still apply for this session; say so and move on.
        this.#logger.error('Could not write settings.json', cause);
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
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'ENOENT') {
        this.#logger.warn('Could not read settings.json; starting from defaults', cause);
      }
      return defaultSettings();
    }

    try {
      return normaliseSettings(JSON.parse(raw));
    } catch (cause) {
      this.#logger.warn('settings.json is not valid JSON; starting from defaults', cause);
      return defaultSettings();
    }
  }
}
