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

/** The longest edge each artwork kind is worth keeping, in pixels. */
export const MUOS_ARTWORK_TARGETS: Readonly<Record<MuosArtwork, number>> = {
  // Box art is browsed as a grid of thumbnails and opened at panel height.
  box: 480,
  // A preview fills more of the screen, so it keeps a little more.
  preview: 640,
  // A splash is drawn full-screen on a 720p panel at most.
  splash: 720,
  // Grid tiles are small by definition.
  grid: 320,
  // Video is never re-encoded here; the entry exists so the record is total.
  video: 0,
};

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
