import type { IndexedGame } from '../../../shared/library/library-index';
import type { MediaType } from '../../../shared/library/media';
import { mediaKindOf, mediaSlots, primarySlot } from './media-slots';

function game(media: Partial<Record<MediaType, string>>): IndexedGame {
  return {
    system: 'gba',
    basename: 'game',
    romPath: 'D:\\Roms\\gba\\game.gba',
    extension: '.gba',
    romSize: 1,
    romMtimeMs: 1,
    media,
    mediaMtimeMs: {},
    metadata: {},
    scrapeState: 'scraped',
  };
}

describe('mediaKindOf', () => {
  it('classifies by media type first', () => {
    expect(mediaKindOf('videos', 'x.mp4')).toBe('video');
    expect(mediaKindOf('manuals', 'x.pdf')).toBe('document');
    expect(mediaKindOf('covers', 'x.png')).toBe('image');
  });

  it('falls back to the extension for an unusual pairing', () => {
    expect(mediaKindOf('screenshots', 'clip.webm')).toBe('video');
  });
});

describe('mediaSlots', () => {
  it('orders the hero art before the utility art', () => {
    const slots = mediaSlots(
      game({ marquees: 'm.png', covers: 'c.png', videos: 'v.mp4', manuals: 'man.pdf' }),
    );
    expect(slots.map((slot) => slot.type)).toEqual(['covers', 'marquees', 'videos', 'manuals']);
  });

  it('carries a human label and the right kind on each slot', () => {
    const [cover] = mediaSlots(game({ covers: 'c.png' }));
    expect(cover).toEqual({ type: 'covers', path: 'c.png', kind: 'image', label: 'Cover' });
  });

  it('is empty for a game with no media', () => {
    expect(mediaSlots(game({}))).toEqual([]);
  });
});

describe('primarySlot', () => {
  it('is the first image even when a video sorts nowhere near first', () => {
    const slots = mediaSlots(game({ videos: 'v.mp4', screenshots: 's.png' }));
    expect(primarySlot(slots)?.type).toBe('screenshots');
  });

  it('falls back to the first of anything when there is no image', () => {
    const slots = mediaSlots(game({ manuals: 'm.pdf' }));
    expect(primarySlot(slots)?.type).toBe('manuals');
  });
});
