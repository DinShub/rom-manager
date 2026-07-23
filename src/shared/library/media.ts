/**
 * The media side of the on-disk contract (§2): eleven folders under
 * `Data/<system>/`, each holding files named after a ROM's basename.
 */

export const MEDIA_TYPES = [
  '3dboxes',
  'backcovers',
  'covers',
  'fanart',
  'manuals',
  'marquees',
  'miximages',
  'physicalmedia',
  'screenshots',
  'titlescreens',
  'videos',
] as const;

export type MediaType = (typeof MEDIA_TYPES)[number];

/** §2.2 — the media extension is not fixed, so every known one is accepted. */
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'] as const;
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mkv'] as const;
const DOCUMENT_EXTENSIONS = ['.pdf'] as const;

/**
 * Accepted extensions per media type, **in preference order**: when one
 * basename has more than one file in the same folder, the earliest wins.
 */
export const MEDIA_EXTENSIONS: Readonly<Record<MediaType, readonly string[]>> = {
  '3dboxes': IMAGE_EXTENSIONS,
  backcovers: IMAGE_EXTENSIONS,
  covers: IMAGE_EXTENSIONS,
  fanart: IMAGE_EXTENSIONS,
  manuals: DOCUMENT_EXTENSIONS,
  marquees: IMAGE_EXTENSIONS,
  miximages: IMAGE_EXTENSIONS,
  physicalmedia: IMAGE_EXTENSIONS,
  screenshots: IMAGE_EXTENSIONS,
  titlescreens: IMAGE_EXTENSIONS,
  videos: VIDEO_EXTENSIONS,
};

/** Media types that read well as a grid tile — drives the art selector (§4.2). */
export const TILE_MEDIA_TYPES = [
  'covers',
  '3dboxes',
  'miximages',
  'screenshots',
  'titlescreens',
  'marquees',
] as const satisfies readonly MediaType[];

export type TileMediaType = (typeof TILE_MEDIA_TYPES)[number];

export const DEFAULT_TILE_MEDIA_TYPE: TileMediaType = 'covers';

export function isMediaType(value: unknown): value is MediaType {
  return typeof value === 'string' && (MEDIA_TYPES as readonly string[]).includes(value);
}

/**
 * True when `extension` is one this media type accepts (§2.2). The gate on
 * importing a local file as artwork (task 6.5): a `.gba` is not a cover, and a
 * `.png` is not a video, however the file was picked.
 */
export function acceptsMediaExtension(type: MediaType, extension: string): boolean {
  return MEDIA_EXTENSIONS[type].includes(extension.toLowerCase());
}
