import type { IndexedGame } from '../../../shared/library/library-index';
import { MEDIA_TYPES } from '../../../shared/library/media';
import type { MediaType } from '../../../shared/library/media';
import { extensionOf } from '../../../shared/library/paths';

/**
 * The media a game actually has, ordered for the details pane's strip (§4.3,
 * task 5.12).
 *
 * The strip leads with the picture people most want to see and ends with the
 * things that are not pictures at all — a video plays rather than shows, a
 * manual opens in another program. Grouping them by kind here keeps that logic
 * out of the template.
 */

export type MediaKind = 'image' | 'video' | 'document';

export interface MediaSlot {
  readonly type: MediaType;
  readonly path: string;
  readonly kind: MediaKind;
  readonly label: string;
}

/** Presentation order: the hero shots first, utility art last (§4.3). */
const SLOT_ORDER: readonly MediaType[] = [
  'covers',
  '3dboxes',
  'miximages',
  'screenshots',
  'titlescreens',
  'marquees',
  'fanart',
  'backcovers',
  'physicalmedia',
  'videos',
  'manuals',
];

const LABELS: Readonly<Record<MediaType, string>> = {
  '3dboxes': '3D box',
  backcovers: 'Back cover',
  covers: 'Cover',
  fanart: 'Fan art',
  manuals: 'Manual',
  marquees: 'Marquee',
  miximages: 'Mix image',
  physicalmedia: 'Physical media',
  screenshots: 'Screenshot',
  titlescreens: 'Title screen',
  videos: 'Video',
};

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv']);
const DOCUMENT_EXTENSIONS = new Set(['.pdf']);

export function mediaKindOf(type: MediaType, path: string): MediaKind {
  const extension = extensionOf(path);
  if (type === 'videos' || VIDEO_EXTENSIONS.has(extension)) {
    return 'video';
  }
  if (type === 'manuals' || DOCUMENT_EXTENSIONS.has(extension)) {
    return 'document';
  }
  return 'image';
}

export function mediaLabel(type: MediaType): string {
  return LABELS[type];
}

/** Every media file the game has, in strip order. */
export function mediaSlots(game: IndexedGame): MediaSlot[] {
  const known = new Set<MediaType>();
  const slots: MediaSlot[] = [];

  const push = (type: MediaType): void => {
    const path = game.media[type];
    if (path !== undefined && !known.has(type)) {
      known.add(type);
      slots.push({ type, path, kind: mediaKindOf(type, path), label: LABELS[type] });
    }
  };

  SLOT_ORDER.forEach(push);
  // Anything the order forgot still shows up, so a new media type is never
  // silently dropped from the strip.
  MEDIA_TYPES.forEach(push);
  return slots;
}

/** The slot to show first: the best available picture, or the first of anything. */
export function primarySlot(slots: readonly MediaSlot[]): MediaSlot | undefined {
  return slots.find((slot) => slot.kind === 'image') ?? slots[0];
}
