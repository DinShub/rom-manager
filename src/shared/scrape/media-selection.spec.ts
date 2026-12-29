import { mediaTargetExtension, selectMedia } from './media-selection';
import { regionChain } from './region';
import type { ScrapedGame, ScrapedMedia } from './screenscraper';

function media(
  partial: Partial<ScrapedMedia> & Pick<ScrapedMedia, 'ssType' | 'type'>,
): ScrapedMedia {
  return {
    format: 'png',
    url: `https://x/${partial.ssType}-${partial.region ?? 'x'}.png`,
    ...partial,
  };
}

const GAME: ScrapedGame = {
  gameId: '1',
  names: [],
  synopsis: [],
  releaseDates: [],
  genres: [],
  media: [
    media({ ssType: 'box-2D', type: 'covers', region: 'jp' }),
    media({ ssType: 'box-2D', type: 'covers', region: 'us' }),
    media({ ssType: 'box-2D', type: 'covers', region: 'eu' }),
    media({ ssType: 'marquee', type: 'marquees', region: 'wor' }),
    media({ ssType: 'wheel-hd', type: 'marquees', region: 'wor' }),
    media({ ssType: 'ss', type: 'screenshots', region: 'ss' }),
  ],
};

describe('selectMedia (§7.4, task 7.12)', () => {
  it('picks the region the filename prefers', () => {
    const usa = selectMedia(GAME, { regionChain: regionChain('Game (USA).gba') });
    expect(usa.chosen.covers?.region).toBe('us');

    const jp = selectMedia(GAME, { regionChain: regionChain('Game (Japan).gba') });
    expect(jp.chosen.covers?.region).toBe('jp');
  });

  it('breaks a same-region tie by the API source preference', () => {
    // wheel-hd outranks marquee for the marquees slot.
    const selection = selectMedia(GAME, { regionChain: regionChain('Game (USA).gba') });
    expect(selection.chosen.marquees?.ssType).toBe('wheel-hd');
  });

  it('lists every slot the game offers, and can be restricted to a subset', () => {
    const all = selectMedia(GAME, { regionChain: regionChain('Game.gba') });
    expect(new Set(all.offered)).toEqual(new Set(['covers', 'marquees', 'screenshots']));

    const covers = selectMedia(GAME, { regionChain: regionChain('Game.gba'), types: ['covers'] });
    expect(Object.keys(covers.chosen)).toEqual(['covers']);
  });
});

describe('mediaTargetExtension (task 7.13)', () => {
  it('keeps an accepted format', () => {
    expect(mediaTargetExtension({ type: 'covers', format: 'jpg' })).toBe('.jpg');
    expect(mediaTargetExtension({ type: 'videos', format: 'mp4' })).toBe('.mp4');
  });

  it('falls back to the slot default for an unusable format', () => {
    expect(mediaTargetExtension({ type: 'covers', format: 'xyz' })).toBe('.png');
    expect(mediaTargetExtension({ type: 'manuals', format: '' })).toBe('.pdf');
  });
});
