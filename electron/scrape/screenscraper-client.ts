import {
  classifyHttpStatus,
  parseAccountInfo,
  parseGame,
  parseSearchResults,
} from '../../src/shared/scrape/screenscraper-parse';
import type {
  ScrapedGame,
  ScraperAccountInfo,
  ScraperError,
} from '../../src/shared/scrape/screenscraper';
import type { ScraperCredentials } from '../../src/shared/scrape/screenscraper';
import type { GameLookupResult } from '../../src/shared/scrape/match';
import {
  describeScraperRequest,
  gameInfoRequest,
  gameSearchRequest,
  scraperRequestUrl,
  systemListRequest,
  userInfoRequest,
} from '../../src/shared/scrape/screenscraper-request';
import type { GameInfoQuery } from '../../src/shared/scrape/screenscraper-request';
import type { Logger } from '../logger';

/**
 * The HTTP side of ScreenScraper (task 7.4).
 *
 * Deliberately thin: it builds a request with the pure builder, fetches it, and
 * hands the body to the pure parser — so the matching pipeline is exercised
 * whole against a mock (7.20) with only this seam swapped, and the live API is
 * the same code with a real `fetch`. Every HTTP outcome is turned into the typed
 * {@link ScraperError} the queue reasons about (§7.6); only a URL with the
 * secrets stripped is ever logged (§7.1).
 */

/** The `fetch`-shaped transport — satisfied by Electron `net.fetch` and global `fetch`. */
export type HttpFetch = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * How long one ScreenScraper call may take before it is abandoned.
 *
 * There was no timeout anywhere in this path, so a connection that opened and
 * then stopped answering — the ordinary shape of an overloaded server, and
 * ScreenScraper is regularly overloaded — held its slot in the request queue
 * indefinitely. With a queue of four, four such calls stall a whole batch
 * scrape with no progress and nothing to cancel but the task itself.
 *
 * Generous, because their responses genuinely are slow under load: this is a
 * bound on *hung*, not on *slow*.
 */
export const SCRAPER_REQUEST_TIMEOUT_MS = 45_000;

export interface ScreenScraperClientOptions {
  readonly fetch: HttpFetch;
  readonly baseUrl?: string;
  readonly logger?: Logger;
  /** Overridable so a smoke can prove the timeout without waiting 45 seconds. */
  readonly timeoutMs?: number;
}

export class ScreenScraperClient {
  readonly #fetch: HttpFetch;
  readonly #baseUrl: string | undefined;
  readonly #logger: Logger | undefined;
  readonly #timeoutMs: number;

  constructor(options: ScreenScraperClientOptions) {
    this.#fetch = options.fetch;
    this.#baseUrl = options.baseUrl;
    this.#logger = options.logger?.child('ss-client');
    this.#timeoutMs = options.timeoutMs ?? SCRAPER_REQUEST_TIMEOUT_MS;
  }

  /** `ssuserInfos` — the account's quota and thread allowance (task 7.1). */
  async userInfo(
    credentials: ScraperCredentials,
    signal?: AbortSignal,
  ): Promise<{ account?: ScraperAccountInfo; error?: ScraperError }> {
    const outcome = await this.#send(userInfoRequest(credentials), signal);
    if (outcome.error !== undefined) {
      return { error: outcome.error };
    }
    const account = parseAccountInfo(outcome.json);
    if (account === undefined) {
      // A clean 200 with no user record means the account was not accepted.
      return {
        error: {
          kind: 'auth',
          message: 'ScreenScraper did not accept the credentials.',
          retryable: false,
        },
      };
    }
    return { account };
  }

  /** One `jeuInfos` lookup — a value or a typed error, for the match pipeline (§7.2). */
  async gameInfo(
    credentials: ScraperCredentials,
    query: GameInfoQuery,
    signal?: AbortSignal,
  ): Promise<GameLookupResult> {
    const outcome = await this.#send(gameInfoRequest(credentials, query), signal);
    if (outcome.error !== undefined) {
      return { error: outcome.error };
    }
    const game = parseGame(outcome.json);
    if (game === undefined) {
      return { error: { kind: 'not-found', message: 'No ScreenScraper match.', retryable: false } };
    }
    return { game };
  }

  /**
   * Verifies the developer key alone, no member account (§7.1).
   *
   * `ssuserInfos` needs a member account to answer, so a dev-only key cannot be
   * tested that way; `systemesListe` accepts the developer pair by itself, so a
   * clean response proves the key is good even without an `ssid`.
   */
  async verifyDeveloper(
    credentials: ScraperCredentials,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; error?: ScraperError }> {
    const outcome = await this.#send(systemListRequest(credentials), signal);
    return outcome.error === undefined ? { ok: true } : { ok: false, error: outcome.error };
  }

  /** A free-text game search — the manual pick for unmatched games (task 7.18). */
  async searchGames(
    credentials: ScraperCredentials,
    term: string,
    systemId?: number,
    signal?: AbortSignal,
  ): Promise<{ games: readonly ScrapedGame[]; error?: ScraperError }> {
    const outcome = await this.#send(
      gameSearchRequest(credentials, { term, ...(systemId === undefined ? {} : { systemId }) }),
      signal,
    );
    if (outcome.error !== undefined) {
      // A search that finds nothing comes back as a not-found, not a failure.
      return { games: [], error: outcome.error };
    }
    return { games: parseSearchResults(outcome.json) };
  }

  async #send(
    request: { endpoint: string; params: Readonly<Record<string, string>> },
    signal?: AbortSignal,
  ): Promise<{ json?: unknown; error?: ScraperError }> {
    let response: { status: number; text(): Promise<string> };
    let body: string;
    // The caller's signal *and* a timeout, composed: cancelling the task still
    // cancels, and a server that accepts the connection then goes quiet no
    // longer holds its slot in the request queue for ever.
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      response = await this.#fetch(scraperRequestUrl(request, this.#baseUrl), {
        signal: combined,
      });
      // Inside the try: a cancel or a stall halfway through the body is the same
      // cancel or stall, not an empty answer.
      body = await response.text();
    } catch (cause) {
      // A genuine cancellation must propagate as such — not be retried as a
      // network blip — so it is rethrown rather than turned into an error result.
      // A *timeout* is the opposite: it is exactly the retryable network case,
      // so it falls through to the error result below.
      if (signal?.aborted === true) {
        throw cause;
      }
      if (timeout.aborted) {
        this.#logger?.debug('ScreenScraper request timed out', {
          request: describeScraperRequest(request, this.#baseUrl),
          timeoutMs: this.#timeoutMs,
        });
        return {
          error: {
            kind: 'network',
            message: 'ScreenScraper took too long to answer.',
            retryable: true,
          },
        };
      }
      this.#logger?.debug('ScreenScraper request failed', {
        request: describeScraperRequest(request, this.#baseUrl),
        cause: describe(cause),
      });
      return {
        error: { kind: 'network', message: 'Could not reach ScreenScraper.', retryable: true },
      };
    }

    const httpError = classifyHttpStatus(response.status, body);
    if (httpError !== undefined) {
      this.#logger?.debug('ScreenScraper returned an error', {
        status: response.status,
        kind: httpError.kind,
        request: describeScraperRequest(request, this.#baseUrl),
      });
      return { error: httpError };
    }

    try {
      return { json: JSON.parse(body) };
    } catch {
      return {
        error: {
          kind: 'bad-response',
          status: response.status,
          message: 'ScreenScraper returned a response that could not be read.',
          retryable: false,
        },
      };
    }
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
