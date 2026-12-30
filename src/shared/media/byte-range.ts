/**
 * The `Range` header a `<video>` sends to seek, as a decision (review 2026-12).
 *
 * The media protocol never looked at it, so every seek was answered with the
 * whole file from byte 0 and video seeking did not work. Forwarding the header
 * to `net.fetch` is not enough either — verified in the real app: Chromium's
 * file loader then returns the requested bytes, but as a `200` with no
 * `Content-Range`, which a media element reads as the file *starting* there.
 * So the handler answers ranges itself, `206` and all, and this decides what.
 *
 * One range only (`bytes=a-b`, `bytes=a-`, `bytes=-n`), which is all a media
 * element asks for. Anything else — several ranges, another unit, a malformed
 * value — is `none`, and the whole file is served: RFC 9110 lets a server ignore
 * a `Range` it does not want to honour, and a full answer is always correct.
 *
 * Pure and Node-free; `electron/media/protocol.ts` stats the file and streams.
 */

export type RangeVerdict =
  /** No usable range: serve the whole file, `200`. */
  | { readonly kind: 'none' }
  /** Serve bytes `start`…`end`, both inclusive, as a `206`. */
  | { readonly kind: 'range'; readonly start: number; readonly end: number }
  /** A well-formed range that misses the file entirely: `416`. */
  | { readonly kind: 'unsatisfiable' };

const SINGLE_RANGE = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i;

export function parseRangeHeader(header: string | null | undefined, size: number): RangeVerdict {
  if (typeof header !== 'string' || !Number.isSafeInteger(size) || size < 0) {
    return { kind: 'none' };
  }
  const match = SINGLE_RANGE.exec(header.trim());
  if (match === null) {
    return { kind: 'none' };
  }
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') {
    return { kind: 'none' };
  }

  if (first === '') {
    // `bytes=-n`: the last n bytes.
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix)) {
      return { kind: 'none' };
    }
    if (suffix === 0 || size === 0) {
      return { kind: 'unsatisfiable' };
    }
    return { kind: 'range', start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(first);
  const requestedEnd = last === '' ? Number.MAX_SAFE_INTEGER : Number(last);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd)) {
    return { kind: 'none' };
  }
  if (requestedEnd < start) {
    // Not a range at all (RFC 9110 §14.1.1) — ignored, not refused.
    return { kind: 'none' };
  }
  if (start >= size) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'range', start, end: Math.min(requestedEnd, size - 1) };
}

/** The `Content-Range` value for a served range. */
export function contentRange(start: number, end: number, size: number): string {
  return `bytes ${start}-${end}/${size}`;
}
