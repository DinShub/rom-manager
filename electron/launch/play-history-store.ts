import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';

import {
  PLAY_HISTORY_FILE,
  corruptPlayHistoryName,
  emptyPlayHistory,
  normalisePlayHistory,
  playHistoryRecovery,
  recordSession,
} from '../../src/shared/launch/play-history';
import type { PlayHistory, PlaySession } from '../../src/shared/launch/play-history';
import { writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';

/**
 * `play-history.json` in `userData` (§22.8, task 25.4).
 *
 * Thin by construction: read, append, write, all decided by the pure
 * `play-history.ts` — including what counts as a session and what gets pruned,
 * and what a failed read means (`playHistoryRecovery`). It lives beside
 * `settings.json` rather than in the library, because an append-only list of
 * sessions is not a metadata field, and it must not turn into a file ES-DE has
 * to tolerate.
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

  /**
   * The whole history. A missing or corrupt file is an empty one, never an
   * error; a file that could not be *read* shows as empty too, but is not
   * cached, so the next read tries again.
   */
  async read(): Promise<PlayHistory> {
    // Queued like the writes: a read that overlapped an append could otherwise
    // cache the file as it was before it.
    return this.#enqueue(async () => (await this.#load()).history);
  }

  /**
   * Appends one finished session. A session the pure policy rejects (too short,
   * malformed) writes nothing at all — no file touched, no error raised. When
   * the existing file could not be read, the append **fails** and the file is
   * left exactly as it was (review 2026-12).
   */
  append(session: PlaySession): Promise<PlayHistory> {
    return this.#enqueue(async () => {
      const loaded = await this.#load();
      if (!loaded.trusted) {
        throw new Error(
          'The play history could not be read, so this session was not added — the file was left as it was.',
        );
      }
      const current = loaded.history;
      const next = recordSession(current, session);
      if (next === current) {
        return current;
      }
      await writeFileAtomic(this.#filePath, `${JSON.stringify(next, null, 2)}\n`);
      this.#cache = next;
      return next;
    });
  }

  /** `trusted` — whether writing `history` back could lose nothing. */
  async #load(): Promise<{ history: PlayHistory; trusted: boolean }> {
    if (this.#cache !== undefined) {
      return { history: this.#cache, trusted: true };
    }
    let parsed: unknown;
    let failure: { code?: string; unparsable?: true; cause: unknown } | undefined;
    try {
      const text = await readFile(this.#filePath, 'utf8');
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        failure = { unparsable: true, cause };
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      failure = { ...(code === undefined ? {} : { code }), cause };
    }
    if (failure === undefined) {
      this.#cache = normalisePlayHistory(parsed);
      return { history: this.#cache, trusted: true };
    }

    switch (playHistoryRecovery(failure)) {
      case 'start-empty':
        this.#cache = emptyPlayHistory();
        return { history: this.#cache, trusted: true };
      case 'set-aside':
        return this.#setAside(failure.cause);
      case 'refuse':
        this.#logger.warn('Could not read the play history; leaving it untouched', {
          cause: String(failure.cause),
        });
        return { history: emptyPlayHistory(), trusted: false };
    }
  }

  /** Renames a corrupt file out of the way, keeping its bytes, then starts afresh. */
  async #setAside(cause: unknown): Promise<{ history: PlayHistory; trusted: boolean }> {
    const aside = path.join(
      path.dirname(this.#filePath),
      corruptPlayHistoryName(path.basename(this.#filePath), new Date()),
    );
    try {
      await rename(this.#filePath, aside);
    } catch (renameCause) {
      // Could not be moved aside, so it must not be overwritten either.
      this.#logger.warn('The play history is corrupt and could not be set aside', {
        cause: String(cause),
        renameCause: String(renameCause),
      });
      return { history: emptyPlayHistory(), trusted: false };
    }
    this.#logger.warn('The play history was corrupt; set it aside and started a new one', {
      cause: String(cause),
      keptAs: aside,
    });
    this.#cache = emptyPlayHistory();
    return { history: this.#cache, trusted: true };
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
