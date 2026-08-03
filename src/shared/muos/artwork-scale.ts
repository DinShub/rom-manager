import type { MuosArtwork } from './muos-plan';

/**
 * Downscaling artwork for a handheld (§22.9, task 26.1).
 *
 * A muOS panel is 640×480 to 720p; a 1200px box scan costs card space and
 * browsing speed for detail the screen cannot show. This decides *what* size an
 * image should be; `electron/library/exporter.ts` does the decoding and
 * re-encoding with **Electron's own `nativeImage`**, so the app still has no
 * image dependency (§18.3).
 *
 * The rule that matters is the negative one: an image already at or under its
 * target is **left alone**. Upscaling a small scan produces a bigger file that
 * looks worse, and §18.3's promise is a byte-for-byte copy — this is allowed to
 * shrink an image, never to invent pixels.
 */

/**
 * Which panel the artwork is being fitted to.
 *
 * The targets below are only defensible against a screen size, and muOS runs on
 * everything from a 640×480 RG35XX to a 720p panel — so the size is the user's
 * to state, not the app's to assume. `sd` is the default because too small is a
 * thumbnail and too large is artwork that overflows the screen.
 */
export type MuosPanel = 'sd' | 'hd';

export const MUOS_PANELS: readonly { readonly key: MuosPanel; readonly label: string }[] = [
  { key: 'sd', label: '640×480 — most muOS handhelds' },
  { key: 'hd', label: '1280×720 — 720p handhelds' },
];

/**
 * The longest edge each artwork kind is worth keeping, in pixels, per panel.
 *
 * The rule behind every number: **no image is worth more pixels than the screen
 * that shows it**. A theme that draws catalogue art at its native size makes an
 * oversized scan overflow the panel, so each target is capped by the screen's
 * own longest edge and cut further for the kinds drawn small.
 */
export const MUOS_PANEL_TARGETS: Readonly<Record<MuosPanel, Readonly<Record<MuosArtwork, number>>>> =
  {
    sd: {
      // Box art is drawn in a panel beside the list, never full-screen.
      box: 320,
      // A preview fills more of the screen, so it keeps a little more.
      preview: 480,
      // A splash is drawn full-screen — the panel's own longest edge.
      splash: 640,
      // Grid tiles are small by definition.
      grid: 240,
      // Video is never re-encoded here; the entry exists so the record is total.
      video: 0,
    },
    hd: {
      box: 480,
      preview: 720,
      splash: 1280,
      grid: 360,
      video: 0,
    },
  };

/** The per-kind targets for a panel, defaulting to the smaller one. */
export function artworkTargetsFor(panel: MuosPanel = 'sd'): Readonly<Record<MuosArtwork, number>> {
  return MUOS_PANEL_TARGETS[panel] ?? MUOS_PANEL_TARGETS.sd;
}

/** The default panel's targets — kept as a name because most callers want them. */
export const MUOS_ARTWORK_TARGETS: Readonly<Record<MuosArtwork, number>> = MUOS_PANEL_TARGETS.sd;

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The size an image should be re-encoded at, or `undefined` when it should be
 * copied untouched — which covers **already small enough**, a target of zero
 * (video), and any dimensions that cannot be read (a corrupt header decodes to
 * 0×0, and guessing at that would be worse than copying the bytes across).
 *
 * Aspect ratio is preserved by scaling the longest edge; the other edge is
 * rounded and never allowed to reach zero, so a 2000×3 banner stays 1px tall
 * rather than disappearing.
 */
export function planImageResize(
  width: number,
  height: number,
  target: number,
): ImageSize | undefined {
  if (!isPositive(width) || !isPositive(height) || !isPositive(target)) {
    return undefined;
  }
  const longest = Math.max(width, height);
  if (longest <= target) {
    return undefined; // already smaller — never upscale
  }
  const scale = target / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** The resize an artwork kind wants for an image of this size, if any. */
export function planArtworkResize(
  kind: MuosArtwork,
  size: ImageSize,
  targets: Readonly<Record<MuosArtwork, number>> = MUOS_ARTWORK_TARGETS,
): ImageSize | undefined {
  return planImageResize(size.width, size.height, targets[kind] ?? 0);
}

/** Formats the saving for the export summary — `4.2 MB smaller across 318 images`. */
export function describeArtworkSaving(images: number, bytesSaved: number): string | undefined {
  if (images <= 0 || bytesSaved <= 0) {
    return undefined;
  }
  const megabytes = bytesSaved / (1024 * 1024);
  const size = megabytes >= 1 ? `${megabytes.toFixed(1)} MB` : `${Math.round(bytesSaved / 1024)} KB`;
  return `${size} smaller across ${images} ${images === 1 ? 'image' : 'images'}`;
}

function isPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}
