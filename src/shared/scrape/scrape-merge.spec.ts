import { languageChain, regionChain } from './region';
import { planScrape, scrapedMetadata, toIsoBasicDate } from './scrape-merge';
import type { ScrapedGame, ScrapedMedia } from './screenscraper';

const CHAINS = { regionChain: regionChain('Golden Sun (USA).gba'), languageChain: languageChain() };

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

function media(type: ScrapedMedia['type']): ScrapedMedia {
  return { ssType: type, type, format: 'png', url: `https://x/${type}.png` };
}

describe('toIsoBasicDate (§6)', () => {
  it('expands ScreenScraper dates to ES-DE ISO-basic', () => {
    expect(toIsoBasicDate('2001-11-11')).toBe('20011111T000000');
    expect(toIsoBasicDate('1990')).toBe('19900101T000000');
    expect(toIsoBasicDate('2001-1-5')).toBe('20010105T000000');
  });
});

describe('scrapedMetadata (§7.3)', () => {
  it('resolves names/dates by region and text by language, omitting blanks', () => {
    const metadata = scrapedMetadata(CANDIDATE, CHAINS);
    expect(metadata).toEqual({
      name: 'Golden Sun',
      desc: 'Isaac sets out.',
      developer: 'Camelot',
      publisher: 'Nintendo',
      players: '1',
      rating: 0.9,
      genre: 'Role playing game',
      releasedate: '20011111T000000',
    });
  });
});

describe('planScrape — fill gaps only (§7.5, task 7.14)', () => {
  const existing = {
    metadata: {
      name: 'Golden Sun',
      desc: 'A description the user already wrote.',
      genre: 'RPG',
      manualFields: ['genre'],
    },
    media: { covers: 'D:/lib/Data/gba/covers/Golden Sun.png' },
  };

  it('fills only empty, non-manual fields and never overwrites', () => {
    const plan = planScrape(
      existing,
      CANDIDATE,
      { covers: media('covers'), screenshots: media('screenshots') },
      CHAINS,
    );
    // developer/publisher/players/rating/releasedate were empty → filled.
    expect(plan.metadata.developer).toBe('Camelot');
    expect(plan.metadata.rating).toBe(0.9);
    expect(plan.metadata.releasedate).toBe('20011111T000000');
    // desc already had a value → kept; genre is manual → protected.
    expect(plan.metadata.desc).toBe('A description the user already wrote.');
    expect(plan.metadata.genre).toBe('RPG');
    expect(plan.filledFields).not.toContain('desc');
    expect(plan.filledFields).not.toContain('genre');
    expect(plan.metadataChanged).toBe(true);
  });

  it('downloads only the missing media, skipping slots already on disk', () => {
    const plan = planScrape(
      existing,
      CANDIDATE,
      { covers: media('covers'), screenshots: media('screenshots') },
      CHAINS,
    );
    expect(Object.keys(plan.mediaToDownload)).toEqual(['screenshots']);
    expect(plan.skippedMedia).toEqual(['covers']);
  });
});

describe('planScrape — explicit overrides (task 7.15)', () => {
  const existing = {
    metadata: { desc: 'old desc', genre: 'RPG', manualFields: ['genre'] },
    media: { covers: 'D:/lib/Data/gba/covers/Golden Sun.png' },
  };

  it('overwrite mode replaces present fields but still protects manual ones', () => {
    const plan = planScrape(existing, CANDIDATE, {}, { ...CHAINS, mode: 'overwrite' });
    expect(plan.metadata.desc).toBe('Isaac sets out.'); // overwritten
    expect(plan.metadata.genre).toBe('RPG'); // manual → still protected
  });

  it('overwrite mode re-downloads media already present', () => {
    const plan = planScrape(
      existing,
      CANDIDATE,
      { covers: media('covers') },
      { ...CHAINS, mode: 'overwrite' },
    );
    expect(Object.keys(plan.mediaToDownload)).toEqual(['covers']);
  });

  it('a per-slot replace re-downloads just that slot under fill-gaps', () => {
    const plan = planScrape(
      existing,
      CANDIDATE,
      { covers: media('covers') },
      { ...CHAINS, replaceMediaTypes: ['covers'] },
    );
    expect(Object.keys(plan.mediaToDownload)).toEqual(['covers']);
  });

  it('reports no change when there is nothing to fill', () => {
    const full = {
      metadata: {
        name: 'X',
        desc: 'x',
        developer: 'x',
        publisher: 'x',
        genre: 'x',
        players: '1',
        rating: 0.5,
        releasedate: '20000101T000000',
      },
      media: {},
    };
    const plan = planScrape(full, CANDIDATE, {}, CHAINS);
    expect(plan.metadataChanged).toBe(false);
    expect(plan.filledFields).toEqual([]);
  });
});
