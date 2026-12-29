import type { ScrapeSearchResult } from '../../../shared/scrape/scrape-flow';
import { ManualSearch } from './manual-search';

/**
 * Manual search answers land under the game they were asked for, or nowhere
 * (review 2026-12, H4).
 *
 * The race: search for game A, move to game B before A's answer arrives. A's
 * candidates used to appear under B — and **Use** on one of them wrote A's
 * ScreenScraper id, with its metadata and media, onto B.
 */

const A = 'gba/Golden Sun (USA, Europe).gba';
const B = 'gba/Advance Wars (USA).gba';

const goldenSun: ScrapeSearchResult = { candidates: [{ gameId: 1001, name: 'Golden Sun' }] };
const advanceWars: ScrapeSearchResult = { candidates: [{ gameId: 2002, name: 'Advance Wars' }] };

/** A search whose answer the test hands over when it chooses. */
function held(): {
  search: () => Promise<ScrapeSearchResult | undefined>;
  answer: (result: ScrapeSearchResult | undefined) => Promise<void>;
} {
  let resolve!: (result: ScrapeSearchResult | undefined) => void;
  const pending = new Promise<ScrapeSearchResult | undefined>((done) => (resolve = done));
  return {
    search: () => pending,
    answer: async (result) => {
      resolve(result);
      await pending;
      await Promise.resolve();
    },
  };
}

describe('ManualSearch', () => {
  let search: ManualSearch;

  beforeEach(() => {
    search = new ManualSearch();
  });

  it('shows an answer under the game it was asked for', async () => {
    const result = await search.run(A, async () => goldenSun);

    expect(result).toBe(goldenSun);
    expect(search.candidatesFor(A)).toEqual(goldenSun.candidates);
    expect(search.offers(A, 1001)).toBe(true);
  });

  it('never shows one game’s answer under another', async () => {
    await search.run(A, async () => goldenSun);

    expect(search.candidatesFor(B)).toEqual([]);
    // The write guard: A's id is not on offer for B.
    expect(search.offers(B, 1001)).toBe(false);
  });

  it('drops an answer that arrives after the user moved on', async () => {
    const slow = held();
    const first = search.run(A, slow.search);

    // The user opens row B: the dialog resets the search.
    search.reset();
    await slow.answer(goldenSun);

    expect(await first).toBeUndefined();
    expect(search.candidatesFor(A)).toEqual([]);
    expect(search.offers(A, 1001)).toBe(false);
  });

  it('keeps the newer answer when an older one lands after it', async () => {
    const slow = held();
    void search.run(A, slow.search);
    search.reset();
    await search.run(B, async () => advanceWars);

    await slow.answer(goldenSun);

    expect(search.candidatesFor(B)).toEqual(advanceWars.candidates);
    expect(search.searching()).toBe(false);
  });

  it('refuses a second search while one is in flight — Enter bypasses the disabled button', async () => {
    const slow = held();
    void search.run(A, slow.search);
    let asked = false;

    const second = await search.run(A, async () => {
      asked = true;
      return goldenSun;
    });

    expect(second).toBeUndefined();
    expect(asked).toBe(false);
    expect(search.searching()).toBe(true);
    await slow.answer(goldenSun);
    expect(search.searching()).toBe(false);
  });

  it('lets a search start straight away once the old one is reset', async () => {
    void search.run(A, held().search);
    search.reset();

    expect(search.searching()).toBe(false);
    expect(await search.run(B, async () => advanceWars)).toBe(advanceWars);
  });

  it('treats a failed search as no candidates, and is ready for the next', async () => {
    await search.run(A, async () => goldenSun);
    await search.run(A, async () => undefined);

    expect(search.candidatesFor(A)).toEqual([]);
    expect(search.searching()).toBe(false);
  });
});
