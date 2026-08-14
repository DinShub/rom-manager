/**
 * Deciding whether downloaded bytes are the artwork they claim to be (§7.4).
 *
 * ScreenScraper answers with **HTTP 200 and an HTML body** for several ordinary
 * conditions — a quota notice, a maintenance page, an account problem. The
 * downloader checked the status, found 200, and wrote the body into the user's
 * library as `Golden Sun.png`. The result is a media slot that is *occupied*,
 * so the fill-gaps policy considers that artwork done and never fetches it
 * again, holding a few hundred bytes of markup in place of a cover.
 *
 * Kept pure and here rather than in the downloader so the shapes can be tested
 * without a network: what a PNG looks like is not a fact about Electron.
 */

/** Media containers this app expects to receive, by their leading bytes. */
export type MediaByteKind = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'ico' | 'mp4' | 'pdf';

/**
 * A body that is markup or prose rather than a file — the case this exists for.
 * Reported separately from "unrecognised" because it is a *known* failure with
 * a known cause, and the user can be told something useful about it.
 */
export type SniffResult = MediaByteKind | 'text' | 'unknown';

/** Larger than any cover, smaller than a runaway response. Videos get their own cap. */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 512 * 1024 * 1024;

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) {
    return false;
  }
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** What these bytes actually are, from their signature alone. */
export function sniffMediaBytes(bytes: Uint8Array): SniffResult {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'png';
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return 'jpeg';
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return 'gif';
  }
  // RIFF....WEBP
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return 'webp';
  }
  if (startsWith(bytes, [0x42, 0x4d])) {
    return 'bmp';
  }
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) {
    return 'ico';
  }
  // ....ftyp — an ISO base media file (mp4 and friends).
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    return 'mp4';
  }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) {
    return 'pdf';
  }
  return looksLikeText(bytes) ? 'text' : 'unknown';
}

/**
 * Whether a body is markup or prose.
 *
 * Deliberately generous about *what* text: ScreenScraper's error bodies have
 * appeared as HTML, as XML, and as a bare sentence, and none of them is a
 * picture. A leading byte-order mark or whitespace is skipped, because a real
 * error page often starts with either.
 */
export function looksLikeText(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 512);
  let start = 0;
  // UTF-8 BOM, then any leading whitespace. Only *actual* whitespace: treating
  // every byte under 0x20 as skippable walks straight past the low bytes that
  // begin plenty of binary formats and calls them prose.
  if (startsWith(head, [0xef, 0xbb, 0xbf])) {
    start = 3;
  }
  const WHITESPACE = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);
  while (start < head.length && WHITESPACE.has(head[start] as number)) {
    start++;
  }
  if (start >= head.length) {
    return false;
  }
  const first = head[start] as number;
  // `<` opens HTML and XML; a letter or a digit opens a plain sentence. No
  // image format in the list above begins with a printable ASCII character
  // after whitespace, which is what makes this safe to apply generally.
  const printable = first === 0x3c || (first >= 0x20 && first <= 0x7e);
  if (!printable) {
    return false;
  }
  // Confirm by looking for a NUL in the head: binary formats have them, text
  // does not. Absence is what turns "starts with a letter" into "is text".
  return !head.subarray(start).includes(0x00);
}

export interface MediaBytesVerdict {
  readonly ok: boolean;
  /** Present when refused — a sentence for the scrape's per-item failure. */
  readonly reason?: string;
  readonly kind: SniffResult;
}

/**
 * Whether these bytes may be written into the library as media.
 *
 * `unknown` is accepted deliberately. The point is not to be an image format
 * registry — it is to catch the body that is *obviously* not a file, which is
 * the one ScreenScraper actually sends. Refusing every signature this does not
 * recognise would turn a new format on their side into a scrape that fails for
 * reasons the user cannot act on.
 */
export function checkMediaBytes(bytes: Uint8Array, contentType?: string): MediaBytesVerdict {
  const kind = sniffMediaBytes(bytes);

  if (bytes.length === 0) {
    return { ok: false, kind, reason: 'ScreenScraper returned an empty file.' };
  }
  if (bytes.length > MAX_MEDIA_BYTES) {
    return {
      ok: false,
      kind,
      reason: `That file is ${Math.round(bytes.length / 1024 / 1024)} MB, which is too large to be artwork.`,
    };
  }
  if (kind === 'text') {
    return {
      ok: false,
      kind,
      reason:
        'ScreenScraper sent a web page instead of the file — usually a quota notice or a ' +
        'temporary outage. Nothing was written.',
    };
  }
  // The header is corroboration, not the decision: a server that mislabels a
  // real PNG should not cost the user their artwork, but one claiming `text/html`
  // over bytes we could not identify has told us twice.
  if (kind === 'unknown' && contentType !== undefined && /^text\/|json/i.test(contentType)) {
    return {
      ok: false,
      kind,
      reason: `ScreenScraper sent ${contentType} instead of a file. Nothing was written.`,
    };
  }
  return { ok: true, kind };
}
