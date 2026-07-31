import { extname } from 'node:path';

import { planImageResize } from '../../src/shared/muos/artwork-scale';
import { writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';

/**
 * Downscaling one artwork file on its way to a card (§22.9, task 26.1).
 *
 * Thin, and deliberately dependency-free: **Electron's own `nativeImage`**
 * decodes, resizes and re-encodes, so §18's zero-image-dependency rule holds.
 * The size is decided by the pure `planImageResize`; this only carries pixels.
 *
 * Every failure — an unreadable image, a format `nativeImage` will not encode, a
 * re-encode that somehow grew — returns `undefined`, and the caller falls back
 * to the byte-for-byte copy §18.3 has always done. A resize is an optimisation;
 * it may never be the reason a file fails to arrive.
 *
 * `electron` is imported **lazily**, inside the one function that needs it: the
 * exporter is driven by plain-node smoke scripts too (§9's, §18's), and a
 * top-level import would make the whole engine unloadable outside Electron for
 * the sake of a feature those runs never ask for.
 */

export interface ResizeOutcome {
  /** Bytes actually written at the destination. */
  readonly bytes: number;
  /** Bytes the untouched source would have cost — for the saving report. */
  readonly sourceBytes: number;
}

/**
 * Re-encodes `sourcePath` at or under `maxEdge` and writes it to `destination`.
 * `undefined` means "not resized" — the caller copies instead, for any reason at
 * all, including the image already being small enough.
 */
export async function resizeImage(
  sourcePath: string,
  destination: string,
  maxEdge: number,
  sourceBytes: number,
  logger?: Logger,
): Promise<ResizeOutcome | undefined> {
  const encoder = encoderFor(sourcePath);
  if (encoder === undefined || maxEdge <= 0) {
    return undefined; // a format nativeImage cannot re-encode: copy it as-is
  }
  try {
    const { nativeImage } = await import('electron');
    const image = nativeImage.createFromPath(sourcePath);
    if (image.isEmpty()) {
      return undefined;
    }
    const { width, height } = image.getSize();
    const target = planImageResize(width, height, maxEdge);
    if (target === undefined) {
      return undefined; // already smaller — never upscale (§22.9)
    }
    const resized = image.resize({ ...target, quality: 'better' });
    const bytes = encoder(resized);
    // A re-encode that came out bigger has cost quality for nothing.
    if (bytes.length === 0 || bytes.length >= sourceBytes) {
      return undefined;
    }
    await writeFileAtomic(destination, bytes);
    return { bytes: bytes.length, sourceBytes };
  } catch (cause) {
    logger?.debug('Could not downscale an image; copying it instead', {
      sourcePath,
      cause: String(cause),
    });
    return undefined;
  }
}

/** How each format is written back; the same format in, the same format out. */
function encoderFor(
  sourcePath: string,
): ((image: { toPNG: () => Buffer; toJPEG: (quality: number) => Buffer }) => Buffer) | undefined {
  switch (extname(sourcePath).toLowerCase()) {
    case '.png':
      return (image) => image.toPNG();
    case '.jpg':
    case '.jpeg':
      // 82 keeps box art clean at handheld sizes without doubling the file.
      return (image) => image.toJPEG(82);
    default:
      // .webp, .mp4, anything else: nativeImage cannot encode it, so it is
      // copied untouched rather than converted into a format muOS may not read.
      return undefined;
  }
}
