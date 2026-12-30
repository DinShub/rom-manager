import type { LibraryHashPayload, LibraryHashResult } from '../../src/shared/ipc/tasks';
import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryDiff } from '../../src/shared/library/diff';
import { pooledMap } from '../../src/shared/library/fs';
import { allGames } from '../../src/shared/library/library-index';
import type { IndexedGame } from '../../src/shared/library/library-index';
import { hashUpserts, needsHash } from '../../src/shared/scrape/hash';
import type { ComputedHash } from '../../src/shared/scrape/hash';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import type { IndexStore } from '../library/index-store';
import type { Logger } from '../logger';
import { hashRom } from './rom-hasher';

/**
 * The `library:hash` task (§7.2, tasks 7.7–7.9).
 *
 * Computes the CRC-32 the scraper matches ROMs by, streamed so a large ISO does
 * not block anything and cancellable between (and within) files. The results are
 * patched straight into the index — where a hash lives (§5.5) and survives until
 * the file's bytes change — so hashing is paid once, not once per scrape.
 *
 * Hashing on demand rather than up front is the §5 scale rule; this task is what
 * a scrape run kicks off first, and it re-hashes nothing that is already cached
 * unless `force` is set.
 */
const HASH_CONCURRENCY = 4;

/**
 * How often the *within-a-file* byte progress may reach the renderer.
 *
 * `hashRom` reports per 1 MiB chunk, so a 40 GB library produced roughly 40 000
 * IPC events — for a percentage in a popover that no display can redraw at that
 * rate, competing with real traffic the whole time. Ten a second is already more
 * than the eye resolves, and the per-file report below is unthrottled, so the
 * count of files done is never late.
 */
const PROGRESS_INTERVAL_MS = 100;

export function createHashRunner(
  logger: Logger,
  indexes: IndexStore,
  onPatched: (rootPath: string, diff: LibraryDiff) => void,
): TaskRunner {
  const hashLog = logger.child('hash');

  return async (context: TaskContext): Promise<LibraryHashResult> => {
    const payload = context.payload as Partial<LibraryHashPayload> | undefined;
    const rootPath = payload?.rootPath;
    if (typeof rootPath !== 'string' || rootPath.trim() === '') {
      throw invalid('library:hash needs the library root path.');
    }

    const index = await indexes.load(rootPath);
    if (index === undefined) {
      throw notFound('There is no library index to hash; scan first.');
    }

    const scope = new Set(payload?.systems ?? []);
    const inScope = (game: IndexedGame): boolean => scope.size === 0 || scope.has(game.system);
    const candidates = allGames(index).filter(inScope);
    const targets = payload?.force === true ? candidates : candidates.filter(needsHash);

    if (targets.length === 0) {
      return { hashed: 0, skipped: candidates.length, failed: 0 };
    }

    let done = 0;
    let failed = 0;
    // Shared across the four concurrent files deliberately: the bar shows one
    // task, so four streams each reporting on their own schedule is four times
    // the traffic for the same one line.
    let lastProgressAt = 0;
    const reportProgress = (message: string): void => {
      const now = Date.now();
      if (now - lastProgressAt < PROGRESS_INTERVAL_MS) {
        return;
      }
      lastProgressAt = now;
      context.report({ completed: done, total: targets.length, message });
    };

    const hashed = await pooledMap(
      targets,
      HASH_CONCURRENCY,
      async (game): Promise<ComputedHash | undefined> => {
        context.throwIfCancelled();
        try {
          const result = await hashRom(game.romPath, {
            signal: context.signal,
            onProgress: (bytes, total) =>
              reportProgress(`Hashing ${game.basename} (${percent(bytes, total)})`),
          });
          done += 1;
          context.report({ completed: done, total: targets.length, message: game.basename });
          return {
            system: game.system,
            romPath: game.romPath,
            romSize: game.romSize,
            romMtimeMs: game.romMtimeMs,
            crc32: result.crc32,
          };
        } catch (cause) {
          if (context.signal.aborted) {
            throw cause; // a cancellation, not a per-file failure
          }
          failed += 1;
          done += 1;
          hashLog.warn('Could not hash a ROM', { romPath: game.romPath, cause: describe(cause) });
          context.report({ completed: done, total: targets.length, message: game.basename });
          return undefined;
        }
      },
      context.signal,
    );

    const computed = hashed.filter((result): result is ComputedHash => result !== undefined);
    context.throwIfCancelled();
    // Onto the index as it is *now*, not the snapshot read before the pass: a
    // scrape or edit during it must survive, and a game removed must stay gone.
    let hashedCount = 0;
    const diff = await indexes.patch(rootPath, (current) => {
      const upserts = hashUpserts(current, computed);
      hashedCount = upserts.length;
      return upserts.length === 0 ? undefined : { upsertGames: upserts };
    });
    if (diff !== undefined) {
      onPatched(rootPath, diff);
    }

    hashLog.info('Hashing finished', {
      rootPath,
      hashed: hashedCount,
      skipped: candidates.length - targets.length,
      failed,
    });
    return {
      hashed: hashedCount,
      skipped: candidates.length - targets.length,
      failed,
    };
  };
}

function percent(bytes: number, total: number): string {
  return total > 0 ? `${Math.min(100, Math.round((bytes / total) * 100))}%` : '…';
}

function invalid(message: string): IpcError {
  return { code: 'invalid-request', message };
}

function notFound(message: string): IpcError {
  return { code: 'not-found', message };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
