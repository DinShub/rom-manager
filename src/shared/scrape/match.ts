import type { GameInfoQuery } from './screenscraper-request';
import type { ScrapedGame, ScraperError } from './screenscraper';

/**
 * The match pipeline (§7.2, task 7.10): hash first, filename second, unmatched
 * last.
 *
 * The decision is pure — it takes an injected `lookup` that performs one
 * `jeuInfos` call (the queue and HTTP client live behind it) and returns either
 * a game or a typed error. That keeps every branch of "try the CRC, fall back to
 * the name, give up" unit-testable without a network, and lets the same logic
 * run against the mock server (7.20) and the real API unchanged.
 *
 * The branch that matters is the difference between a *miss* and a *failure*: a
 * `not-found` means try the next strategy and, ultimately, mark the game
 * `unmatched` for the needs-attention list (7.18); anything else (auth, quota,
 * a server error the queue already gave up on) stops the whole run, because
 * scraping a thousand more games would only exhaust the quota faster.
 */

/** The result of one `jeuInfos` lookup, as the client hands it back. */
export interface GameLookupResult {
  readonly game?: ScrapedGame;
  readonly error?: ScraperError;
}

/** Performs a single lookup — the queue-and-HTTP seam the pipeline calls. */
export type GameLookup = (query: GameInfoQuery) => Promise<GameLookupResult>;

export interface MatchRequest {
  readonly systemId: number;
  /** ROM file name with extension — the filename fallback's search term. */
  readonly romName: string;
  /** CRC-32 as hex; absent means "hashing was skipped, go straight to name". */
  readonly crc?: string;
  readonly romSize?: number;
  readonly romType?: string;
}

export type MatchOutcome =
  | { readonly kind: 'matched'; readonly game: ScrapedGame; readonly via: 'hash' | 'filename' }
  | { readonly kind: 'unmatched'; readonly reason: string }
  | { readonly kind: 'error'; readonly error: ScraperError };

/**
 * Runs the pipeline for one ROM. Tries the CRC when there is one, falls back to
 * the filename, and returns `unmatched` only after both miss — while a genuine
 * failure short-circuits to `error` so the caller can stop.
 */
export async function matchGame(request: MatchRequest, lookup: GameLookup): Promise<MatchOutcome> {
  const base: GameInfoQuery = {
    systemId: request.systemId,
    ...(request.romType === undefined ? {} : { romType: request.romType }),
  };

  if (request.crc !== undefined && request.crc !== '') {
    // Hash first, on its own (§7.2), so a match is unambiguously a hash match and
    // a miss cleanly falls through to the filename search below.
    const byHash = await lookup({
      ...base,
      crc: request.crc,
      ...(request.romSize === undefined ? {} : { romSize: request.romSize }),
    });
    if (byHash.game !== undefined) {
      return { kind: 'matched', game: byHash.game, via: 'hash' };
    }
    if (byHash.error !== undefined && byHash.error.kind !== 'not-found') {
      return { kind: 'error', error: byHash.error };
    }
  }

  const byName = await lookup({ ...base, romName: request.romName });
  if (byName.game !== undefined) {
    return { kind: 'matched', game: byName.game, via: 'filename' };
  }
  if (byName.error !== undefined && byName.error.kind !== 'not-found') {
    return { kind: 'error', error: byName.error };
  }
  return {
    kind: 'unmatched',
    reason:
      request.crc !== undefined && request.crc !== ''
        ? 'No ScreenScraper match by hash or filename.'
        : 'No ScreenScraper match by filename.',
  };
}
