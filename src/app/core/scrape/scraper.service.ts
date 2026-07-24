import { Injectable, computed, inject, signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { GameRef } from '../../../shared/library/library-index';
import type { MediaType } from '../../../shared/library/media';
import type { SystemEntry } from '../../../shared/library/model';
import { isScrapablePlatform } from '../../../shared/scrape/platform-map';
import type { ScrapeMode } from '../../../shared/scrape/scrape-merge';
import type {
  ScraperAccountInput,
  ScraperConnection,
  ScraperCredentialsStatus,
} from '../../../shared/scrape/screenscraper-credentials';
import type {
  ScrapeApplyRequest,
  ScrapeApplyResult,
  ScrapeMatchResult,
  ScrapeSearchResult,
} from '../../../shared/scrape/scrape-flow';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryService } from '../library/library.service';

const EMPTY_STATUS: ScraperCredentialsStatus = {
  hasDevKey: false,
  ssid: '',
  hasSsPassword: false,
  configured: false,
};

/**
 * The renderer face of ScreenScraper (§7).
 *
 * It keeps the credential status and connection state as signals — the whole app
 * reads `configured` to decide whether scraper actions are enabled (§7.3, task
 * 7.3) — and forwards every scrape to the main process, which owns the network,
 * the secrets, and the writes. Nothing here ever holds a password: saving sends
 * one to be encrypted (§7.2) and the status that comes back only says whether one
 * is present.
 */
@Injectable({ providedIn: 'root' })
export class ScraperService {
  readonly #ipc = inject(IpcService);
  readonly #tasks = inject(TaskService);
  readonly #errors = inject(AppErrorService);
  readonly #library = inject(LibraryService);

  readonly status = signal<ScraperCredentialsStatus>(EMPTY_STATUS);
  readonly connection = signal<ScraperConnection>({ state: 'unconfigured' });
  readonly testing = signal(false);

  /** The gate every scraper action reads — a developer key is present (§7.3). */
  readonly configured = computed(() => this.status().configured);

  /** Reads the stored credential status on startup — no secrets cross (§7.2). */
  async loadStatus(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      const status = await this.#ipc.invoke('scrape:credentials-status', undefined);
      this.status.set(status);
      this.connection.set(status.configured ? { state: 'untested' } : { state: 'unconfigured' });
    } catch (cause) {
      this.#report('Could not read your scraper settings', cause);
    }
  }

  /** Saves the user's member account (encrypted, §7.2); a blank password keeps it. */
  async saveCredentials(input: ScraperAccountInput): Promise<boolean> {
    try {
      const status = await this.#ipc.invoke('scrape:save-credentials', input);
      this.status.set(status);
      this.connection.set(status.configured ? { state: 'untested' } : { state: 'unconfigured' });
      return true;
    } catch (cause) {
      this.#report('Could not save your ScreenScraper credentials', cause);
      return false;
    }
  }

  async clearCredentials(): Promise<void> {
    try {
      const status = await this.#ipc.invoke('scrape:clear-credentials', undefined);
      this.status.set(status);
      this.connection.set({ state: 'unconfigured' });
    } catch (cause) {
      this.#report('Could not clear your credentials', cause);
    }
  }

  /** **Test connection** — reports the account's quota and thread allowance (7.1). */
  async testConnection(): Promise<void> {
    this.testing.set(true);
    this.connection.set({ state: 'testing' });
    try {
      this.connection.set(await this.#ipc.invoke('scrape:test-connection', undefined));
    } catch (cause) {
      this.connection.set({ state: 'error', message: 'Could not reach ScreenScraper.' });
      this.#report('The connection test failed', cause);
    } finally {
      this.testing.set(false);
    }
  }

  /** True when a system can be scraped at all — used to disable the action (7.3). */
  canScrape(system: Pick<SystemEntry, 'scrapePlatform' | 'key'>): boolean {
    return isScrapablePlatform(system.scrapePlatform, system.key);
  }

  /** Looks a game up and reports what ScreenScraper offers (§7.4, task 7.16). */
  async match(game: GameRef): Promise<ScrapeMatchResult | undefined> {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('scrape:match', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
      });
    } catch (cause) {
      this.#report('Could not look that game up', cause);
      return undefined;
    }
  }

  /** Downloads the chosen media and writes metadata, fill-gaps (§7.5, task 7.16). */
  async apply(
    game: GameRef,
    options: Omit<ScrapeApplyRequest, 'rootPath' | 'system' | 'romPath'>,
  ): Promise<ScrapeApplyResult | undefined> {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('scrape:apply', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        ...options,
      });
    } catch (cause) {
      this.#report('Could not save the scraped details', cause);
      return undefined;
    }
  }

  /** A manual game search for the needs-attention picker (task 7.18). */
  async search(game: GameRef, term: string): Promise<ScrapeSearchResult | undefined> {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    try {
      return await this.#ipc.invoke('scrape:search', {
        rootPath,
        system: game.system,
        romPath: game.romPath,
        term,
      });
    } catch (cause) {
      this.#report('That search could not run', cause);
      return undefined;
    }
  }

  /** Starts a batch scrape as a cancellable task (§7.6, task 7.17). */
  startScrape(
    games: readonly GameRef[],
    mediaTypes: readonly MediaType[],
    mode?: ScrapeMode,
  ): TaskRun | undefined {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    return this.#tasks.start('library:scrape', {
      rootPath,
      games,
      mediaTypes,
      ...(mode === undefined ? {} : { mode }),
    });
  }

  /** Kicks off a hashing pass — the CRC the scraper matches by (§7.2, task 7.9). */
  startHash(systems?: readonly string[]): TaskRun | undefined {
    const rootPath = this.#library.currentRoot();
    if (rootPath === undefined) {
      return undefined;
    }
    return this.#tasks.start('library:hash', {
      rootPath,
      ...(systems === undefined ? {} : { systems }),
    });
  }

  #report(summary: string, cause: unknown): void {
    this.#errors.report(
      summary,
      cause instanceof IpcCallError
        ? cause.toIpcError()
        : { code: 'unknown', message: 'Unexpected failure.' },
    );
  }
}
