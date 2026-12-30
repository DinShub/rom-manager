import type { LibraryDiff } from '../../src/shared/library/diff';
import { findGame } from '../../src/shared/library/library-index';
import type { GameRef, IndexedGame } from '../../src/shared/library/library-index';
import type { MediaType } from '../../src/shared/library/media';
import type { SystemEntry } from '../../src/shared/library/model';
import { extensionOf, fileNameOf } from '../../src/shared/library/paths';
import { hashUpserts } from '../../src/shared/scrape/hash';
import { matchGame } from '../../src/shared/scrape/match';
import type { GameLookup } from '../../src/shared/scrape/match';
import type { MatchRequest } from '../../src/shared/scrape/match';
import { mediaTargetExtension, selectMedia } from '../../src/shared/scrape/media-selection';
import { languageChain, pickByPreference, regionChain } from '../../src/shared/scrape/region';
import { ScrapeQueue } from '../../src/shared/scrape/request-queue';
import { executeScrape, shouldMarkUnmatched } from '../../src/shared/scrape/scrape-execute';
import { scrapedMetadata } from '../../src/shared/scrape/scrape-merge';
import type { ScrapeMode } from '../../src/shared/scrape/scrape-merge';
import { screenScraperPlatformId } from '../../src/shared/scrape/platform-map';
import { hasMemberAccount } from '../../src/shared/scrape/screenscraper-credentials';
import type {
  ScraperAccountInput,
  ScraperConnection,
  ScraperCredentialsStatus,
} from '../../src/shared/scrape/screenscraper-credentials';
import type { ScrapedGame, ScraperError } from '../../src/shared/scrape/screenscraper';
import { mediaDownloadUrl } from '../../src/shared/scrape/screenscraper-request';
import type {
  ScrapeApplyRequest,
  ScrapeApplyResult,
  ScrapeMatchRequest,
  ScrapeMatchResult,
  ScrapeSearchRequest,
  ScrapeSearchResult,
} from '../../src/shared/scrape/scrape-flow';
import { pathKey } from '../../src/shared/library/paths';
import type { GamelistStore } from '../library/gamelist-store';
import type { IndexStore } from '../library/index-store';
import type { SettingsStore } from '../settings-store';
import type { Logger } from '../logger';
import type { CredentialsStore } from './credentials-store';
import { fetchMediaBytes, installMediaBytes } from './media-downloader';
import type { BinaryFetch } from './media-downloader';
import { hashRom } from './rom-hasher';
import type { ScreenScraperClient } from './screenscraper-client';

/**
 * Orchestrates a scrape (§7, tasks 7.16–7.18).
 *
 * It is the ScreenScraper counterpart of the gamelist and media stores: the pure
 * modules under `src/shared/scrape` decide *what* a scrape means — how to match
 * (§7.2), which region to prefer (§7.3), what to fill and what to leave (§7.5) —
 * and this executes it against the real API, the real filesystem, and the index.
 * It writes metadata through the one gamelist seam (`GamelistStore`), places
 * media the same atomic way `MediaFileStore` does, and patches the index in
 * place so a scrape shows with no rescan (task 3.10), exactly like every other
 * write the app performs.
 */
const MATCH_CACHE_LIMIT = 128;

export interface ScrapeStoreDeps {
  readonly indexes: IndexStore;
  readonly credentials: CredentialsStore;
  readonly gamelists: GamelistStore;
  readonly client: ScreenScraperClient;
  readonly mediaFetch: BinaryFetch;
  readonly settings: SettingsStore;
  readonly logger: Logger;
  readonly onPatched: (rootPath: string, diff: LibraryDiff) => void;
}

/** Options for scraping one game, shared by the interactive and batch paths. */
export interface ScrapeGameOptions {
  readonly mediaTypes: readonly MediaType[];
  readonly mode?: ScrapeMode;
  readonly replaceMediaTypes?: readonly MediaType[];
  readonly regionChainConfig?: readonly string[];
  /** How to run a `jeuInfos` call — queue-wrapped for a batch, direct otherwise. */
  readonly lookup: GameLookup;
  /**
   * The batch's request queue, so media downloads share its thread allowance,
   * backoff and halt with the data calls (review M15). Absent for a single
   * interactive scrape, which gets a short-lived queue of its own.
   */
  readonly queue?: ScrapeQueue;
  readonly signal?: AbortSignal;
}

export type ScrapeGameStatus = 'scraped' | 'skipped' | 'unmatched' | 'failed' | 'error';

export interface ScrapeGameOutcome {
  readonly status: ScrapeGameStatus;
  readonly matchedVia?: 'hash' | 'filename';
  readonly filledFields: readonly string[];
  readonly downloaded: readonly MediaType[];
  readonly skippedMedia: readonly MediaType[];
  readonly failedMedia: readonly MediaType[];
  readonly error?: ScraperError;
  readonly message?: string;
}

export class ScrapeStore {
  readonly #deps: ScrapeStoreDeps;
  readonly #logger: Logger;
  /** The last successful match per game, so apply need not re-query (§7.4). */
  readonly #matchCache = new Map<string, ScrapedGame>();

  constructor(deps: ScrapeStoreDeps) {
    this.#deps = deps;
    this.#logger = deps.logger.child('scrape');
  }

  // --- credentials (§7.1, task 7.2) -----------------------------------------

  credentialsStatus(): Promise<ScraperCredentialsStatus> {
    return this.#deps.credentials.status();
  }

  saveCredentials(input: ScraperAccountInput): Promise<ScraperCredentialsStatus> {
    return this.#deps.credentials.save(input);
  }

  async clearCredentials(): Promise<ScraperCredentialsStatus> {
    await this.#deps.credentials.clear();
    return this.#deps.credentials.status();
  }

  /** The **Test connection** call — reports the account's quota and threads (7.1). */
  async testConnection(): Promise<ScraperConnection> {
    const credentials = await this.#deps.credentials.fullCredentials();
    if (credentials === undefined) {
      return { state: 'unconfigured' };
    }

    // With a member account, ssuserInfos reports the real quota and threads (§7.6).
    if (hasMemberAccount(credentials)) {
      const { account, error } = await this.#deps.client.userInfo(credentials);
      if (account !== undefined) {
        this.#logger.info('ScreenScraper connection ok', {
          maxThreads: account.maxThreads,
          requestsToday: account.requestsToday,
          maxRequestsPerDay: account.maxRequestsPerDay,
        });
        return { state: 'connected', account };
      }
      return { state: 'error', message: error?.message ?? 'Could not reach ScreenScraper.' };
    }

    // Dev-only: ssuserInfos needs a member account to answer, so validate the
    // developer key on its own — scraping still works at the base allowance (§7.1).
    const { ok, error } = await this.#deps.client.verifyDeveloper(credentials);
    if (ok) {
      this.#logger.info('ScreenScraper developer key valid (no member account)');
      return {
        state: 'connected',
        account: {
          id: 'Developer key (no member account)',
          maxThreads: 1,
          requestsToday: 0,
          maxRequestsPerDay: 0,
        },
      };
    }
    return { state: 'error', message: error?.message ?? 'Could not reach ScreenScraper.' };
  }

  // --- interactive single-game flow (§7.4, task 7.16) -----------------------

  /** Looks a game up and reports what ScreenScraper offers for it (§7.4). */
  async match(request: ScrapeMatchRequest): Promise<ScrapeMatchResult> {
    const credentials = await this.#deps.credentials.fullCredentials();
    if (credentials === undefined) {
      return { outcome: 'error', message: 'ScreenScraper credentials are required.' };
    }
    const context = await this.#context(request.rootPath, request.system, request.romPath);
    if ('error' in context) {
      return { outcome: context.outcome, message: context.error };
    }

    const { game, systemId } = context;
    const { crc } = await this.#ensureHashed(request.rootPath, game);
    const outcome = await matchGame(this.#matchRequest(game, systemId, crc), (query) =>
      this.#deps.client.gameInfo(credentials, query),
    );
    if (outcome.kind === 'error') {
      return { outcome: 'error', message: outcome.error.message };
    }
    if (outcome.kind === 'unmatched') {
      return { outcome: 'unmatched', message: outcome.reason };
    }

    this.#cacheMatch(request.rootPath, game.romPath, outcome.game);
    const region = regionChain(fileNameOf(game.romPath), await this.#configuredRegionChain());
    const selection = selectMedia(outcome.game, { regionChain: region });
    return {
      outcome: 'matched',
      matchedVia: outcome.via,
      gameName:
        pickByPreference(outcome.game.names, region, (n) => n.region)?.text ?? game.basename,
      offered: selection.offered,
      existingMedia: Object.keys(game.media) as MediaType[],
      metadataPreview: scrapedMetadata(outcome.game, {
        regionChain: region,
        languageChain: languageChain(),
      }),
    };
  }

  /** Downloads the chosen media and writes the metadata under §7.5 (task 7.16). */
  async apply(request: ScrapeApplyRequest): Promise<ScrapeApplyResult> {
    const empty = { filledFields: [], downloaded: [], skippedMedia: [], failedMedia: [] } as const;
    const credentials = await this.#deps.credentials.fullCredentials();
    if (credentials === undefined) {
      return { matched: false, ...empty, message: 'ScreenScraper credentials are required.' };
    }
    const context = await this.#context(request.rootPath, request.system, request.romPath);
    if ('error' in context) {
      return { matched: false, ...empty, message: context.error };
    }
    const { game, systemEntry, systemId } = context;

    const candidate = await this.#resolveCandidate(request, game, systemId, credentials);
    if (candidate === undefined) {
      return { matched: false, ...empty, message: 'ScreenScraper has no match for this ROM.' };
    }

    const { gone: _gone, ...summary } = await this.#executeScrape(
      request.rootPath,
      systemEntry,
      game,
      candidate,
      credentials,
      {
        mediaTypes: request.mediaTypes,
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        ...(request.replaceMediaTypes === undefined
          ? {}
          : { replaceMediaTypes: request.replaceMediaTypes }),
        lookup: (query) => this.#deps.client.gameInfo(credentials, query),
      },
    );
    return { matched: true, ...summary };
  }

  /** A manual game search for the needs-attention picker (task 7.18). */
  async search(request: ScrapeSearchRequest): Promise<ScrapeSearchResult> {
    const credentials = await this.#deps.credentials.fullCredentials();
    if (credentials === undefined) {
      return { candidates: [], message: 'ScreenScraper credentials are required.' };
    }
    const context = await this.#context(request.rootPath, request.system, request.romPath);
    const systemId = 'error' in context ? undefined : context.systemId;
    const { games, error } = await this.#deps.client.searchGames(
      credentials,
      request.term,
      systemId,
    );
    if (error !== undefined && games.length === 0) {
      return {
        candidates: [],
        message: error.kind === 'not-found' ? 'No matches found.' : error.message,
      };
    }
    const region =
      'error' in context
        ? []
        : regionChain(fileNameOf(context.game.romPath), await this.#configuredRegionChain());
    return {
      candidates: games
        .filter((candidate) => Number.isFinite(Number(candidate.gameId)))
        .map((candidate) => ({
          gameId: Number(candidate.gameId),
          name:
            pickByPreference(candidate.names, region, (n) => n.region)?.text ??
            `Game ${candidate.gameId}`,
        })),
    };
  }

  // --- batch flow (task 7.17) -----------------------------------------------

  /**
   * Scrapes one game through an injected lookup (the queue, for a batch). Marks
   * a miss `unmatched` in the index so the needs-attention view can surface it,
   * and returns a per-game outcome the batch task tallies into its summary.
   */
  async scrapeGame(
    rootPath: string,
    ref: GameRef,
    options: ScrapeGameOptions,
  ): Promise<ScrapeGameOutcome> {
    const empty = { filledFields: [], downloaded: [], skippedMedia: [], failedMedia: [] } as const;
    const credentials = await this.#deps.credentials.fullCredentials();
    if (credentials === undefined) {
      return { status: 'error', ...empty, message: 'ScreenScraper credentials are required.' };
    }
    const context = await this.#context(rootPath, ref.system, ref.romPath);
    if ('error' in context) {
      // A system with no platform mapping is skipped, not failed — it is not the
      // ROM's fault, and reporting it as unmatched routes it to needs-attention.
      return {
        status: context.outcome === 'unsupported' ? 'unmatched' : 'failed',
        ...empty,
        message: context.error,
      };
    }

    const { game, systemEntry, systemId } = context;
    const { crc } = await this.#ensureHashed(rootPath, game, options.signal);
    const outcome = await matchGame(this.#matchRequest(game, systemId, crc), options.lookup);
    if (outcome.kind === 'error') {
      return { status: 'error', ...empty, error: outcome.error, message: outcome.error.message };
    }
    if (outcome.kind === 'unmatched') {
      if (await this.#markUnmatched(rootPath, game)) {
        return { status: 'unmatched', ...empty, message: outcome.reason };
      }
      // Already scraped — usually fixed by hand — so a miss changes nothing.
      return {
        status: 'skipped',
        ...empty,
        message: `${outcome.reason} Its existing scrape was kept.`,
      };
    }

    const { gone, ...summary } = await this.#executeScrape(
      rootPath,
      systemEntry,
      game,
      outcome.game,
      credentials,
      options,
    );
    if (gone) {
      return { status: 'failed', matchedVia: outcome.via, ...summary };
    }
    const changed = summary.filledFields.length > 0 || summary.downloaded.length > 0;
    if (!changed && summary.failedMedia.length > 0) {
      // Wanted, and not one arrived: "skipped" would say nothing was missing.
      return {
        status: 'failed',
        matchedVia: outcome.via,
        ...summary,
        message: `Could not download ${summary.failedMedia.join(', ')}.`,
      };
    }
    return { status: changed ? 'scraped' : 'skipped', matchedVia: outcome.via, ...summary };
  }

  // --- internals ------------------------------------------------------------

  /**
   * The user's configured region preference (§7.3, task 10.1), read fresh so a
   * change in Settings takes effect on the next scrape with no restart. Spliced
   * into every ROM's inferred chain by {@link regionChain}, ahead of the tail.
   */
  async #configuredRegionChain(): Promise<readonly string[]> {
    return (await this.#deps.settings.read()).scraperRegionChain;
  }

  /**
   * Downloads the chosen media and writes the metadata; patches the index.
   *
   * The sequencing — and above all, re-planning against the game as it is at
   * each write rather than as it was when the scrape began (review M16) — lives
   * in `executeScrape`; this only supplies the real effects.
   */
  async #executeScrape(
    rootPath: string,
    systemEntry: SystemEntry,
    game: IndexedGame,
    candidate: ScrapedGame,
    credentials: Parameters<ScreenScraperClient['userInfo']>[0],
    options: Omit<ScrapeGameOptions, 'lookup'> & { lookup?: GameLookup },
  ): Promise<
    Omit<ScrapeGameOutcome, 'status' | 'matchedVia' | 'error'> & { readonly gone: boolean }
  > {
    const region = regionChain(
      fileNameOf(game.romPath),
      options.regionChainConfig ?? (await this.#configuredRegionChain()),
    );
    const selection = selectMedia(candidate, { regionChain: region, types: options.mediaTypes });
    const signal = options.signal;
    // Media goes through the request queue like every data call (review M15),
    // so a 429 backs off and a 430 halts instead of silently failing the slot.
    // A batch hands in its own queue, which also counts these against the
    // account's thread allowance; a single interactive apply gets a short-lived
    // one that retries once and gives up on the first outage, since a person is
    // watching a dialog for it.
    const queue =
      options.queue ??
      new ScrapeQueue({
        concurrency: 1,
        maxRetries: 1,
        outageHaltAfter: 1,
        ...(signal === undefined ? {} : { signal }),
      });

    const result = await executeScrape(
      candidate,
      selection.chosen,
      {
        regionChain: region,
        languageChain: languageChain(),
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        ...(options.replaceMediaTypes === undefined
          ? {}
          : { replaceMediaTypes: options.replaceMediaTypes }),
      },
      {
        currentGame: () => this.#currentGame(rootPath, game.system, game.romPath),
        fetchMedia: async (_type, media) => {
          const url = mediaDownloadUrl(media.url, credentials);
          const fetched = await queue.run(async () => {
            const outcome = await fetchMediaBytes(
              url,
              this.#deps.mediaFetch,
              signal === undefined ? {} : { signal },
            );
            return outcome.bytes !== undefined
              ? { value: outcome.bytes }
              : {
                  error: outcome.error ?? {
                    kind: 'unknown',
                    message: 'The media download failed.',
                    retryable: false,
                  },
                };
          });
          return {
            ...(fetched.value === undefined ? {} : { bytes: fetched.value }),
            ...(fetched.error === undefined ? {} : { error: fetched.error }),
          };
        },
        installMedia: (current, type, media, bytes) =>
          installMediaBytes({
            mediaPath: systemEntry.mediaPath,
            type,
            basename: current.basename,
            extension: mediaTargetExtension(media),
            bytes,
          }),
        writeMetadata: async (current, plan) => {
          await this.#deps.gamelists.writeMetadata({
            rootPath,
            system: current.system,
            romPath: current.romPath,
            metadata: plan,
            manual: false,
          });
        },
        updateGame: (target, update) => this.#updateGame(rootPath, target, update),
        ...(signal === undefined ? {} : { signal }),
      },
    );

    this.#logger.info('Scraped a game', {
      system: game.system,
      basename: game.basename,
      filled: result.filledFields,
      downloaded: result.downloaded,
      failedMedia: result.failedMedia,
      ...(result.gone ? { gone: true } : {}),
    });
    return {
      filledFields: result.filledFields,
      downloaded: result.downloaded,
      skippedMedia: result.skippedMedia,
      failedMedia: result.failedMedia,
      gone: result.gone,
      ...(result.gone ? { message: 'The game left the library while it was being scraped.' } : {}),
    };
  }

  /** The candidate for an apply: a manual pick by id, the cached match, or a re-match. */
  async #resolveCandidate(
    request: ScrapeApplyRequest,
    game: IndexedGame,
    systemId: number,
    credentials: Parameters<ScreenScraperClient['userInfo']>[0],
  ): Promise<ScrapedGame | undefined> {
    if (request.gameId !== undefined) {
      const result = await this.#deps.client.gameInfo(credentials, {
        systemId,
        gameId: request.gameId,
      });
      return result.game;
    }
    const cached = this.#matchCache.get(this.#cacheKey(request.rootPath, game.romPath));
    if (cached !== undefined) {
      return cached;
    }
    const { crc } = await this.#ensureHashed(request.rootPath, game);
    const outcome = await matchGame(this.#matchRequest(game, systemId, crc), (query) =>
      this.#deps.client.gameInfo(credentials, query),
    );
    return outcome.kind === 'matched' ? outcome.game : undefined;
  }

  /** Builds a match request; a zipped ROM matches on CRC alone, not the file size. */
  #matchRequest(game: IndexedGame, systemId: number, crc: string | undefined): MatchRequest {
    const isZip = extensionOf(game.romPath) === '.zip';
    return {
      systemId,
      romName: fileNameOf(game.romPath),
      ...(crc === undefined ? {} : { crc }),
      ...(crc !== undefined && !isZip ? { romSize: game.romSize } : {}),
    };
  }

  /** Computes the CRC if absent and caches it in the index for next time (7.9). */
  async #ensureHashed(
    rootPath: string,
    game: IndexedGame,
    signal?: AbortSignal,
  ): Promise<{ crc?: string }> {
    if (game.hashes?.crc32 !== undefined && game.hashes.crc32 !== '') {
      return { crc: game.hashes.crc32 };
    }
    let crc: string;
    try {
      crc = (await hashRom(game.romPath, signal === undefined ? {} : { signal })).crc32;
    } catch (cause) {
      if (signal?.aborted === true) {
        throw cause;
      }
      this.#logger.warn('Could not hash a ROM before scraping', {
        romPath: game.romPath,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
      return {};
    }
    // Only the hash, onto the entry as it is after the (possibly long) read —
    // never the snapshot it started from, which would revert anything written
    // to the game meanwhile (review M16).
    const diff = await this.#deps.indexes.patch(rootPath, (index) => {
      const upsertGames = hashUpserts(index, [
        {
          system: game.system,
          romPath: game.romPath,
          romSize: game.romSize,
          romMtimeMs: game.romMtimeMs,
          crc32: crc,
        },
      ]);
      return upsertGames.length === 0 ? undefined : { upsertGames };
    });
    if (diff !== undefined) {
      this.#deps.onPatched(rootPath, diff);
    }
    return { crc };
  }

  /**
   * Records a scraper miss in the index so needs-attention shows it (7.18).
   * Returns whether the game is flagged now: a game already scraped — typically
   * one the user fixed by manual search — is left as it is (review M17), and
   * the flag goes onto the current entry rather than the scrape's snapshot.
   */
  async #markUnmatched(rootPath: string, game: IndexedGame): Promise<boolean> {
    let flagged = false;
    await this.#updateGame(rootPath, game, (current) => {
      if (current.scrapeState === 'unmatched') {
        flagged = true;
        return undefined;
      }
      if (!shouldMarkUnmatched(current)) {
        return undefined;
      }
      flagged = true;
      return { ...current, scrapeState: 'unmatched' };
    });
    return flagged;
  }

  /**
   * Changes one game as the index holds it at that moment. Returns false when it
   * has left the index: a game removed meanwhile is never put back.
   */
  async #updateGame(
    rootPath: string,
    game: IndexedGame,
    update: (current: IndexedGame) => IndexedGame | undefined,
  ): Promise<boolean> {
    let found = false;
    const diff = await this.#deps.indexes.patch(rootPath, (index) => {
      const current = findGame(index, game.system, game.romPath);
      if (current === undefined) {
        return undefined;
      }
      found = true;
      const next = update(current);
      return next === undefined ? undefined : { upsertGames: [next] };
    });
    if (diff !== undefined) {
      this.#deps.onPatched(rootPath, diff);
    }
    return found;
  }

  async #currentGame(
    rootPath: string,
    system: string,
    romPath: string,
  ): Promise<IndexedGame | undefined> {
    const index = await this.#deps.indexes.load(rootPath);
    return index === undefined ? undefined : findGame(index, system, romPath);
  }

  async #context(
    rootPath: string,
    system: string,
    romPath: string,
  ): Promise<
    | { game: IndexedGame; systemEntry: SystemEntry; systemId: number }
    | { error: string; outcome: 'unmatched' | 'unsupported' | 'error' }
  > {
    const index = await this.#deps.indexes.load(rootPath);
    const game = index === undefined ? undefined : findGame(index, system, romPath);
    if (index === undefined || game === undefined) {
      return { error: 'That ROM is not in the library index; rescan first.', outcome: 'error' };
    }
    const systemEntry = index.systems.find((entry) => entry.key === system);
    if (systemEntry === undefined) {
      return { error: `${system} is not a system in the library.`, outcome: 'error' };
    }
    const systemId = screenScraperPlatformId(systemEntry.scrapePlatform, systemEntry.key);
    if (systemId === undefined) {
      return {
        error: `${systemEntry.displayName} has no ScreenScraper platform mapping.`,
        outcome: 'unsupported',
      };
    }
    return { game, systemEntry, systemId };
  }

  #cacheKey(rootPath: string, romPath: string): string {
    return `${pathKey(rootPath)}::${pathKey(romPath)}`;
  }

  #cacheMatch(rootPath: string, romPath: string, game: ScrapedGame): void {
    const key = this.#cacheKey(rootPath, romPath);
    this.#matchCache.delete(key);
    this.#matchCache.set(key, game);
    if (this.#matchCache.size > MATCH_CACHE_LIMIT) {
      const oldest = this.#matchCache.keys().next().value;
      if (oldest !== undefined) {
        this.#matchCache.delete(oldest);
      }
    }
  }
}
