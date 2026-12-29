import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryScrapePayload, LibraryScrapeResult } from '../../src/shared/ipc/tasks';
import { pooledMap } from '../../src/shared/library/fs';
import type { GameRef } from '../../src/shared/library/library-index';
import { redactString } from '../../src/shared/logging/redact';
import { hasMemberAccount } from '../../src/shared/scrape/screenscraper-credentials';
import type { GameLookup } from '../../src/shared/scrape/match';
import { ScrapeQueue } from '../../src/shared/scrape/request-queue';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import type { Logger } from '../logger';
import type { CredentialsStore } from './credentials-store';
import type { ScreenScraperClient } from './screenscraper-client';
import type { ScrapeGameOutcome, ScrapeStore } from './scrape-store';

/**
 * The `library:scrape` batch task (§7.6, task 7.17).
 *
 * It reads the account's reported thread allowance and runs no more scrapes at
 * once than that (§7.6), matches and writes each game through the scrape store
 * under the fill-gaps policy (§7.5), and stops the whole run the moment the queue
 * reports the quota or credentials failed — the remaining games are left
 * untouched rather than each hashed only to fail. The end summary tallies
 * scraped / skipped / unmatched / failed, and the unmatched games are handed back
 * for the needs-attention view (7.18).
 */
const MAX_CONCURRENCY = 4;

export interface ScrapeRunnerDeps {
  readonly logger: Logger;
  readonly credentials: CredentialsStore;
  readonly client: ScreenScraperClient;
  readonly scrapeStore: ScrapeStore;
}

export function createScrapeRunner(deps: ScrapeRunnerDeps): TaskRunner {
  const scrapeLog = deps.logger.child('scrape-batch');

  return async (context: TaskContext): Promise<LibraryScrapeResult> => {
    const payload = context.payload as Partial<LibraryScrapePayload> | undefined;
    const rootPath = payload?.rootPath;
    const games = payload?.games;
    if (typeof rootPath !== 'string' || rootPath.trim() === '' || !Array.isArray(games)) {
      throw invalid('library:scrape needs a rootPath and a list of games.');
    }
    const mediaTypes = Array.isArray(payload?.mediaTypes) ? payload.mediaTypes : [];

    const credentials = await deps.credentials.fullCredentials();
    if (credentials === undefined) {
      throw invalid('This build has no ScreenScraper developer key, so scraping is unavailable.');
    }

    // The account decides how many requests may run at once (§7.6). Only a member
    // account can answer ssuserInfos, so a dev-only key skips the call and runs at
    // the base allowance of one thread rather than paying a guaranteed failure.
    const account = hasMemberAccount(credentials)
      ? (await deps.client.userInfo(credentials, context.signal)).account
      : undefined;
    const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, account?.maxThreads ?? 1));
    const queue = new ScrapeQueue({ concurrency, signal: context.signal });
    const lookup: GameLookup = async (query) => {
      const result = await queue.run(() =>
        deps.client
          .gameInfo(credentials, query, context.signal)
          .then((response) =>
            response.game !== undefined ? { value: response.game } : { error: response.error },
          ),
      );
      return { game: result.value, error: result.error };
    };

    scrapeLog.info('Batch scrape started', {
      rootPath,
      games: games.length,
      mediaTypes,
      concurrency,
    });

    let done = 0;
    const results = await pooledMap(
      games,
      concurrency,
      async (
        ref: GameRef,
      ): Promise<{ ref: GameRef; outcome?: ScrapeGameOutcome; halted: boolean }> => {
        // Once the queue has halted, skip the rest without paying to hash them.
        if (queue.stopped) {
          return { ref, halted: true };
        }
        context.throwIfCancelled();
        let outcome: ScrapeGameOutcome;
        try {
          outcome = await deps.scrapeStore.scrapeGame(rootPath, ref, {
            mediaTypes,
            ...(payload?.mode === undefined ? {} : { mode: payload.mode }),
            ...(payload?.regionChain === undefined
              ? {}
              : { regionChainConfig: payload.regionChain }),
            lookup,
            queue,
            signal: context.signal,
          });
        } catch (cause) {
          if (context.signal.aborted) {
            throw cause; // a cancellation, not a per-game failure
          }
          // One game's EPERM or full disk is that game's failure, not the run's
          // (review H3): it used to reject the whole pool, settle the task
          // `failed` with no summary, and leave the other workers writing.
          scrapeLog.warn('Could not scrape a game', {
            romPath: ref.romPath,
            cause: describe(cause),
          });
          outcome = {
            status: 'failed',
            filledFields: [],
            downloaded: [],
            skippedMedia: [],
            failedMedia: [],
            message: describe(cause),
          };
        }
        done += 1;
        context.report({
          completed: done,
          total: games.length,
          message: `${ref.basename} — ${outcome.status}`,
        });
        return { ref, outcome, halted: false };
      },
      context.signal,
    );

    let scraped = 0;
    let skipped = 0;
    let unmatched = 0;
    let failed = 0;
    const unmatchedGames: GameRef[] = [];

    for (const item of results) {
      if (item === null || item.halted || item.outcome === undefined) {
        continue; // a game the halt prevented us from attempting
      }
      const { status, error } = item.outcome;
      if (status === 'scraped') {
        scraped += 1;
      } else if (status === 'skipped') {
        skipped += 1;
      } else if (status === 'unmatched') {
        unmatched += 1;
        unmatchedGames.push(item.ref);
      } else if (
        status === 'error' &&
        (error?.kind === 'quota' ||
          error?.kind === 'auth' ||
          (error !== undefined && error === queue.stopError))
      ) {
        // Not a per-game failure — a casualty of the halt; the reason is reported.
      } else {
        failed += 1;
      }
    }

    const stoppedReason = queue.stopError?.message;
    scrapeLog.info('Batch scrape finished', {
      rootPath,
      scraped,
      skipped,
      unmatched,
      failed,
      ...(stoppedReason === undefined ? {} : { stoppedReason }),
    });
    return {
      scraped,
      skipped,
      unmatched,
      failed,
      unmatchedGames,
      ...(stoppedReason === undefined ? {} : { stoppedReason }),
    };
  };
}

function invalid(message: string): IpcError {
  return { code: 'invalid-request', message };
}

/** Redacted here too: the message goes to the renderer, not only to the log. */
function describe(cause: unknown): string {
  return redactString(cause instanceof Error ? cause.message : String(cause));
}
