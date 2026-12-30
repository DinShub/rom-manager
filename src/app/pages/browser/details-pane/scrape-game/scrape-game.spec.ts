import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { mergeScan } from '../../../../../shared/library/library-index';
import type { IndexedGame } from '../../../../../shared/library/library-index';
import { scanLibrary } from '../../../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../../../shared/library/testing/fixture-library';
import type {
  ScrapeMatchResult,
  ScrapeSearchResult,
} from '../../../../../shared/scrape/scrape-flow';
import { LibraryStore } from '../../../../core/library/library-store';
import { ScraperService } from '../../../../core/scrape/scraper.service';
import { ScrapeGame } from './scrape-game';

/**
 * The single-game scrape dialog across a close and reopen (review 2026-12, H4).
 *
 * Open it on game A, close it before the lookup answers, select game B and
 * open it again: A's answer used to land in B's dialog — and from the manual
 * search, **Use** wrote A's ScreenScraper id onto B.
 */

const unmatched = (message: string): ScrapeMatchResult =>
  ({ outcome: 'unmatched', message, offered: [] }) as unknown as ScrapeMatchResult;
const goldenSunHits: ScrapeSearchResult = { candidates: [{ gameId: 1001, name: 'Golden Sun' }] };

class FakeScraper {
  readonly configured = signal(true);
  readonly matches: {
    game: IndexedGame;
    answer: (result: ScrapeMatchResult | undefined) => void;
  }[] = [];
  readonly searches: {
    game: IndexedGame;
    answer: (result: ScrapeSearchResult | undefined) => void;
  }[] = [];
  readonly applies: { game: IndexedGame; gameId: number | undefined }[] = [];

  canScrape(): boolean {
    return true;
  }

  match(game: IndexedGame): Promise<ScrapeMatchResult | undefined> {
    return new Promise((answer) => this.matches.push({ game, answer }));
  }

  search(game: IndexedGame): Promise<ScrapeSearchResult | undefined> {
    return new Promise((answer) => this.searches.push({ game, answer }));
  }

  async apply(game: IndexedGame, options: { gameId?: number }): Promise<unknown> {
    this.applies.push({ game, gameId: options.gameId });
    return { matched: true, filledFields: [], downloaded: [] };
  }
}

describe('ScrapeGame — answers that outlive the dialog (H4)', () => {
  let scraper: FakeScraper;
  let store: LibraryStore;
  let dialog: ScrapeGame;
  let goldenSun: IndexedGame;
  let advanceWars: IndexedGame;

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** Opens the dialog on `game` and answers its lookup with "no match". */
  async function openUnmatched(game: IndexedGame): Promise<void> {
    store.selectGame(game);
    const shown = dialog.show();
    scraper.matches.at(-1)?.answer(unmatched(`no match for ${game.basename}`));
    await shown;
  }

  beforeEach(async () => {
    scraper = new FakeScraper();
    TestBed.configureTestingModule({
      providers: [{ provide: ScraperService, useValue: scraper }],
    });
    store = TestBed.inject(LibraryStore);
    const scan = await scanLibrary(createFixtureLibrary(), {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    });
    store.setIndex(mergeScan(undefined, scan, { revision: 'r1' }));
    store.selectSystem('gba');
    const gba = store.gamesFor('gba');
    goldenSun = gba.find((game) => game.basename.startsWith('Golden Sun'))!;
    advanceWars = gba.find((game) => game.basename.startsWith('Advance Wars'))!;
    dialog = TestBed.runInInjectionContext(() => new ScrapeGame());
  });

  it('ignores A’s lookup when it answers after the dialog reopened on B', async () => {
    store.selectGame(goldenSun);
    void dialog.show();
    dialog.onVisible(false);

    store.selectGame(advanceWars);
    void dialog.show();
    scraper.matches[0]?.answer(unmatched('no match for Golden Sun'));
    await flush();

    // Still waiting on B's own lookup.
    expect(dialog.phase()).toBe('loading');
    expect(dialog.message()).not.toContain('Golden Sun');
  });

  it('does not show A’s search results in B’s dialog', async () => {
    await openUnmatched(goldenSun);
    void dialog.runSearch();
    dialog.onVisible(false);

    await openUnmatched(advanceWars);
    scraper.searches[0]?.answer(goldenSunHits);
    await flush();

    expect(dialog.candidates()).toEqual([]);
  });

  it('refuses to write an id that was not offered for this game', async () => {
    await openUnmatched(goldenSun);
    void dialog.runSearch();
    dialog.onVisible(false);
    await openUnmatched(advanceWars);
    scraper.searches[0]?.answer(goldenSunHits);
    await flush();

    // What a stale **Use** in B's dialog would have sent.
    await dialog.apply(1001);

    expect(scraper.applies).toEqual([]);
  });

  it('writes a pick offered for this game', async () => {
    await openUnmatched(goldenSun);
    const searched = dialog.runSearch();
    scraper.searches[0]?.answer(goldenSunHits);
    await searched;

    await dialog.apply(1001);

    expect(scraper.applies).toEqual([{ game: goldenSun, gameId: 1001 }]);
    expect(dialog.phase()).toBe('done');
  });

  it('lets Enter start no second search while one is in flight', async () => {
    await openUnmatched(goldenSun);
    void dialog.runSearch();
    void dialog.runSearch();

    expect(scraper.searches).toHaveLength(1);
  });

  it('writes nothing when the selection moved under the open dialog', async () => {
    await openUnmatched(goldenSun);
    const searched = dialog.runSearch();
    scraper.searches[0]?.answer(goldenSunHits);
    await searched;

    store.selectGame(advanceWars);
    await dialog.apply(1001);

    expect(scraper.applies).toEqual([]);
    expect(dialog.phase()).toBe('error');
  });
});
