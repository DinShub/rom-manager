import type { IndexedGame } from '../library/library-index';
import type { MediaType } from '../library/media';
import type { GameMetadata } from '../library/model';
import { languageChain, regionChain } from './region';
import { executeScrape, shouldMarkUnmatched } from './scrape-execute';
import type { ScrapeExecutionPorts } from './scrape-execute';
import type { ScrapeMergeOptions } from './scrape-merge';
import type { ScrapedGame, ScrapedMedia } from './screenscraper';

/**
 * A scrape against a game that changes while it runs (review M16).
 *
 * The scrape used to plan once, from the snapshot it took before hashing and
 * downloading, and then write that plan wholesale. Each spec here changes the
 * game *during* the downloads — the moment a real user is most likely to be
 * editing it — and checks that the change survives.
 */

const OPTIONS: ScrapeMergeOptions = {
  regionChain: regionChain('Golden Sun (USA).gba'),
  languageChain: languageChain(),
};

const CANDIDATE: ScrapedGame = {
  gameId: '1',
  names: [{ region: 'us', text: 'Golden Sun' }],
  synopsis: [{ lang: 'en', text: 'Isaac sets out.' }],
  developer: 'Camelot',
  publisher: 'Nintendo',
  players: '1',
  rating: 0.9,
  releaseDates: [{ region: 'us', text: '2001-11-11' }],
  genres: [{ lang: 'en', text: 'Role playing game' }],
  media: [],
};

function scraped(type: MediaType): ScrapedMedia {
  return { ssType: type, type, format: 'png', url: `https://x/${type}.png` };
}

function game(over: Partial<IndexedGame> = {}): IndexedGame {
  return {
    system: 'gba',
    basename: 'Golden Sun (USA)',
    romPath: 'D:/lib/Roms/gba/Golden Sun (USA).gba',
    romSize: 1,
    extension: '.gba',
    romMtimeMs: 1,
    metadata: {},
    media: {},
    mediaMtimeMs: {},
    scrapeState: 'unscraped',
    ...over,
  };
}

/** An index of one game, and a record of every effect the scrape asked for. */
function harness(
  initial: IndexedGame | undefined,
  duringFetch?: (current: IndexedGame) => IndexedGame | undefined,
  /** An edit or a removal queued ahead of the scrape's own write. */
  aroundWrite: {
    readonly before?: (current: IndexedGame) => IndexedGame;
    readonly after?: () => undefined;
  } = {},
) {
  let current = initial;
  const written: GameMetadata[] = [];
  const installed: MediaType[] = [];
  const ports: ScrapeExecutionPorts = {
    currentGame: async () => current,
    fetchMedia: async () => {
      // The user acts while the bytes are in flight.
      if (duringFetch !== undefined && current !== undefined) {
        current = duringFetch(current);
      }
      return { bytes: new Uint8Array([1]) };
    },
    installMedia: async (_game, type) => {
      installed.push(type);
      return { path: `D:/lib/Data/gba/${type}/Golden Sun (USA).png`, mtimeMs: 5 };
    },
    writeMetadata: async (target, plan) => {
      const live = aroundWrite.before?.(current ?? target) ?? current ?? target;
      const metadata = plan(live);
      written.push(metadata);
      current = aroundWrite.after === undefined ? { ...live, metadata } : aroundWrite.after();
    },
    updateGame: async (_target, update) => {
      if (current === undefined) {
        return false;
      }
      current = update(current);
      return true;
    },
  };
  return { ports, written, installed, current: () => current };
}

describe('executeScrape against a game that changes mid-scrape (M16)', () => {
  it('keeps a field the user typed while the media downloaded', async () => {
    const h = harness(game(), (now) => ({
      ...now,
      metadata: { ...now.metadata, desc: 'My own words.' },
    }));

    const result = await executeScrape(CANDIDATE, { covers: scraped('covers') }, OPTIONS, h.ports);

    expect(h.written).toHaveLength(1);
    expect(h.written[0]?.desc).toBe('My own words.');
    // The gaps it did not touch are still filled.
    expect(h.written[0]?.name).toBe('Golden Sun');
    expect(result.filledFields).not.toContain('desc');
  });

  it('honours a field marked manual during the scrape, even under overwrite', async () => {
    const h = harness(game({ metadata: { name: 'Old name' } }), (now) => ({
      ...now,
      metadata: { ...now.metadata, name: 'Typed by hand', manualFields: ['name'] },
    }));

    await executeScrape(
      CANDIDATE,
      { covers: scraped('covers') },
      { ...OPTIONS, mode: 'overwrite' },
      h.ports,
    );

    expect(h.written[0]?.name).toBe('Typed by hand');
    expect(h.written[0]?.manualFields).toEqual(['name']);
  });

  it('plans against the edit that was queued ahead of its own write', async () => {
    const h = harness(game(), undefined, {
      before: (now) => ({ ...now, metadata: { desc: 'Mine.', manualFields: ['desc'] } }),
    });

    const result = await executeScrape(CANDIDATE, { covers: scraped('covers') }, OPTIONS, h.ports);

    expect(h.written[0]).toMatchObject({ desc: 'Mine.', manualFields: ['desc'] });
    expect(h.written[0]?.name).toBe('Golden Sun');
    expect(result.filledFields).not.toContain('desc');
  });

  it('does not put back a game removed while its metadata was written', async () => {
    const h = harness(game(), undefined, { after: () => undefined });

    const result = await executeScrape(CANDIDATE, { covers: scraped('covers') }, OPTIONS, h.ports);

    expect(result.gone).toBe(true);
    expect(h.current()).toBeUndefined();
  });

  it('does not place — or clear away — a cover the user set during the download', async () => {
    const userCover = 'D:/lib/Data/gba/covers/Golden Sun (USA).jpg';
    const h = harness(game(), (now) => ({ ...now, media: { ...now.media, covers: userCover } }));

    const result = await executeScrape(
      CANDIDATE,
      { covers: scraped('covers'), screenshots: scraped('screenshots') },
      OPTIONS,
      h.ports,
    );

    // Installing would have run the shadow cleanup over the user's .jpg.
    expect(h.installed).toEqual(['screenshots']);
    expect(result.downloaded).toEqual(['screenshots']);
    expect(result.skippedMedia).toContain('covers');
    expect(h.current()?.media.covers).toBe(userCover);
  });

  it('still replaces a slot the user explicitly asked to replace', async () => {
    const h = harness(game({ media: { covers: 'D:/lib/Data/gba/covers/Golden Sun (USA).png' } }));

    const result = await executeScrape(
      CANDIDATE,
      { covers: scraped('covers') },
      { ...OPTIONS, replaceMediaTypes: ['covers'] },
      h.ports,
    );

    expect(h.installed).toEqual(['covers']);
    expect(result.downloaded).toEqual(['covers']);
  });

  it('writes nothing for a game that left the index while it was being scraped', async () => {
    const h = harness(game(), () => undefined);

    const result = await executeScrape(CANDIDATE, { covers: scraped('covers') }, OPTIONS, h.ports);

    expect(result.gone).toBe(true);
    expect(h.written).toEqual([]);
    expect(h.installed).toEqual([]);
  });

  it('records a failed download without stopping the rest', async () => {
    const h = harness(game());
    let calls = 0;
    const ports: ScrapeExecutionPorts = {
      ...h.ports,
      fetchMedia: async () =>
        calls++ === 0
          ? { error: { kind: 'network', message: 'reset', retryable: true } }
          : { bytes: new Uint8Array([1]) },
    };

    const result = await executeScrape(
      CANDIDATE,
      { covers: scraped('covers'), screenshots: scraped('screenshots') },
      OPTIONS,
      ports,
    );

    expect(result.failedMedia).toEqual(['covers']);
    expect(result.downloaded).toEqual(['screenshots']);
    expect(h.current()?.scrapeState).toBe('scraped');
  });
});

describe('shouldMarkUnmatched (M17)', () => {
  it('flags only a game with nothing, or only part, scraped', () => {
    expect(shouldMarkUnmatched({ scrapeState: 'unscraped' })).toBe(true);
    expect(shouldMarkUnmatched({ scrapeState: 'partial' })).toBe(true);
  });

  it('never downgrades a scraped game — the one a manual search fixed', () => {
    // The flag sticks once set (`deriveScrapeState` keeps a scraper verdict),
    // so a batch that re-flagged a hand-fixed game undid the fix for good.
    expect(shouldMarkUnmatched({ scrapeState: 'scraped' })).toBe(false);
    expect(shouldMarkUnmatched({ scrapeState: 'unmatched' })).toBe(false);
  });
});
