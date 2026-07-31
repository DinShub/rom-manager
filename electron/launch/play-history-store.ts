import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  PLAY_HISTORY_FILE,
  emptyPlayHistory,
  normalisePlayHistory,
  recordSession,
} from '../../src/shared/launch/play-history';
import type { PlayHistory, PlaySession } from '../../src/shared/launch/play-history';
import { writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';

/**
 * `play-history.json` in `userData` (§22.8, task 25.4).
 *
 * Thin by construction: read, append, write, all decided by the pure
 * `play-history.ts` — including what counts as a session and what gets pruned.
 * It lives beside `settings.json` rather than in the library, because an
 * append-only list of sessions is not a metadata field, and it must not turn
 * into a file ES-DE has to tolerate.
 *
 * Reads are cached and writes are queued, so a game exiting while the history
 * view is open cannot interleave two writes of the same file.
 */
export class PlayHistoryStore {
  readonly #filePath: string;
  readonly #logger: Logger;
  #cache: PlayHistory | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(userDataPath: string, logger: Logger) {
    this.#filePath = path.join(userDataPath, PLAY_HISTORY_FILE);
    this.#logger = logger.child('play-history');
  }

  get filePath(): string {
    return this.#filePath;
  }

  /** The whole history. A missing or unreadable file is an empty one, never an error. */
  async read(): Promise<PlayHistory> {
    if (this.#cache !== undefined) {
      return this.#cache;
    }
    try {
      const history = normalisePlayHistory(JSON.parse(await readFile(this.#filePath, 'utf8')));
      this.#cache = history;
      return history;
    } catch (cause) {
      // A first run has no file; a corrupt one is not worth losing a launch over.
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.#logger.warn('Could not read the play history', { cause: String(cause) });
      }
      this.#cache = emptyPlayHistory();
      return this.#cache;
    }
  }

  /**
   * Appends one finished session. A session the pure policy rejects (too short,
   * malformed) writes nothing at all — no file touched, no error raised.
   */
  append(session: PlaySession): Promise<PlayHistory> {
    return this.#enqueue(async () => {
      const current = await this.read();
      const next = recordSession(current, session);
      if (next === current) {
        return current;
      }
      this.#cache = next;
      await writeFileAtomic(this.#filePath, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
