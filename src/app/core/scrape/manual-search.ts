import { signal } from '@angular/core';

import type { ScrapeCandidate, ScrapeSearchResult } from '../../../shared/scrape/scrape-flow';

/**
 * One manual ScreenScraper search at a time, answered under the game it was
 * asked for (task 7.18; review 2026-12, H4). Shared by the needs-attention
 * list and the single-game scrape dialog.
 *
 * A search takes seconds, and the user does not wait: they open another row,
 * or close the dialog and reopen it on another game. The answer to the old
 * search still arrives, and before this it was simply shown — under whichever
 * game was open by then — and its **Use** wrote the old game's ScreenScraper id,
 * metadata and media onto the new one.
 *
 * So an answer is kept only if nothing newer was asked (or reset) since, it is
 * only ever shown for the game it was asked for, and {@link offers} lets a
 * caller refuse an id that was not offered for the game it is about to write.
 */
export class ManualSearch {
  readonly #searching = signal(false);
  readonly #answer = signal<{ key: string; candidates: readonly ScrapeCandidate[] } | undefined>(
    undefined,
  );
  #request = 0;

  /** A search is in flight; another is refused until it answers or is reset. */
  readonly searching = this.#searching.asReadonly();

  /**
   * Runs `search` for the game `key`. Resolves to its answer, or `undefined`
   * when it was refused (one already in flight — Enter does not respect a
   * disabled button), superseded by a {@link reset}, or failed.
   */
  async run(
    key: string,
    search: () => Promise<ScrapeSearchResult | undefined>,
  ): Promise<ScrapeSearchResult | undefined> {
    if (this.#searching()) {
      return undefined;
    }
    const request = ++this.#request;
    this.#searching.set(true);
    try {
      const result = await search();
      if (request !== this.#request) {
        return undefined; // the user moved on; this answer is for nobody
      }
      this.#answer.set({ key, candidates: result?.candidates ?? [] });
      return result;
    } finally {
      if (request === this.#request) {
        this.#searching.set(false);
      }
    }
  }

  /** The candidates found for `key` — none if the last answer was for another game. */
  candidatesFor(key: string | undefined): readonly ScrapeCandidate[] {
    const answer = this.#answer();
    return answer !== undefined && answer.key === key ? answer.candidates : [];
  }

  /** Whether `gameId` was offered for the game `key` — the check before a write. */
  offers(key: string, gameId: number): boolean {
    return this.candidatesFor(key).some((candidate) => candidate.gameId === gameId);
  }

  /** Forgets the answer and drops any search still in flight. */
  reset(): void {
    this.#request++;
    this.#searching.set(false);
    this.#answer.set(undefined);
  }
}
