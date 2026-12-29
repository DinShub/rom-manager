import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { IndexedGame } from '../../../../shared/library/library-index';
import type { ScrapeSearchResult } from '../../../../shared/scrape/scrape-flow';
import { IpcService } from '../../../core/ipc/ipc.service';
import { ScraperService } from '../../../core/scrape/scraper.service';
import { NeedsAttention } from './needs-attention';

/**
 * The needs-attention picker, rows A and B (review 2026-12, H4).
 *
 * Search on A, open B before A's answer arrives: A's candidates used to
 * render under B, and **Use** wrote A's ScreenScraper id — its metadata and
 * media — onto B. The specs drive the component's own methods, as its template
 * does, against a scraper whose answers the test releases.
 */

const goldenSun = {
  system: 'gba',
  basename: 'Golden Sun (USA, Europe).gba',
  romPath: 'D:\\Games\\roms\\gba\\Golden Sun (USA, Europe).gba',
} as IndexedGame;
const advanceWars = {
  system: 'gba',
  basename: 'Advance Wars (USA).gba',
  romPath: 'D:\\Games\\roms\\gba\\Advance Wars (USA).gba',
} as IndexedGame;

const goldenSunHits: ScrapeSearchResult = { candidates: [{ gameId: 1001, name: 'Golden Sun' }] };
const advanceWarsHits: ScrapeSearchResult = {
  candidates: [{ gameId: 2002, name: 'Advance Wars' }],
};

class FakeScraper {
  readonly configured = signal(true);
  readonly searches: {
    game: IndexedGame;
    term: string;
    answer: (result: ScrapeSearchResult | undefined) => void;
  }[] = [];
  readonly applies: { game: IndexedGame; gameId: number | undefined }[] = [];

  search(game: IndexedGame, term: string): Promise<ScrapeSearchResult | undefined> {
    return new Promise((answer) => this.searches.push({ game, term, answer }));
  }

  async apply(game: IndexedGame, options: { gameId?: number }): Promise<unknown> {
    this.applies.push({ game, gameId: options.gameId });
    return { matched: true, filledFields: [], downloaded: [] };
  }
}

describe('NeedsAttention — manual search across rows (H4)', () => {
  let scraper: FakeScraper;
  let view: NeedsAttention;

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    scraper = new FakeScraper();
    TestBed.configureTestingModule({
      providers: [
        { provide: ScraperService, useValue: scraper },
        { provide: IpcService, useValue: { available: () => true } },
      ],
    });
    view = TestBed.runInInjectionContext(() => new NeedsAttention());
    view.show();
  });

  it('shows a row its own answer', async () => {
    view.openRow(goldenSun);
    const searched = view.search(goldenSun);
    scraper.searches[0]?.answer(goldenSunHits);
    await searched;

    expect(view.candidates()).toEqual(goldenSunHits.candidates);
  });

  it('does not show row A’s late answer under row B', async () => {
    view.openRow(goldenSun);
    void view.search(goldenSun);
    view.openRow(advanceWars);

    scraper.searches[0]?.answer(goldenSunHits);
    await flush();

    expect(view.candidates()).toEqual([]);
    expect(view.searching()).toBe(false);
  });

  it('refuses to write row A’s pick onto row B', async () => {
    view.openRow(goldenSun);
    void view.search(goldenSun);
    view.openRow(advanceWars);
    scraper.searches[0]?.answer(goldenSunHits);
    await flush();

    // What a stale **Use** under B would have sent.
    await view.use(advanceWars, { gameId: 1001, name: 'Golden Sun' });

    expect(scraper.applies).toEqual([]);
  });

  it('writes a pick offered for the row', async () => {
    view.openRow(advanceWars);
    const searched = view.search(advanceWars);
    scraper.searches[0]?.answer(advanceWarsHits);
    await searched;

    await view.use(advanceWars, { gameId: 2002, name: 'Advance Wars' });

    expect(scraper.applies).toEqual([{ game: advanceWars, gameId: 2002 }]);
    expect(view.activeKey()).toBeUndefined();
  });

  it('lets Enter start no second search while one is in flight', async () => {
    view.openRow(goldenSun);
    void view.search(goldenSun);
    // Enter in the field: the button is disabled while searching, the field is not.
    void view.search(goldenSun);

    expect(scraper.searches).toHaveLength(1);
  });

  it('searches only the open row', async () => {
    view.openRow(goldenSun);
    await view.search(advanceWars);

    expect(scraper.searches).toEqual([]);
  });

  it('forgets an unanswered search when the dialog closes', async () => {
    view.openRow(goldenSun);
    void view.search(goldenSun);
    view.onVisible(false);
    view.show();
    view.openRow(goldenSun);

    scraper.searches[0]?.answer(goldenSunHits);
    await flush();

    expect(view.candidates()).toEqual([]);
  });
});
