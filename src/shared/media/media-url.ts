/**
 * The `rom-media://` URL scheme (§4.2–§4.3, tasks 5.5–5.6, 5.12–5.13).
 *
 * The renderer is sandboxed and has no filesystem access, so artwork cannot be
 * an ordinary `file://` URL — and in development the renderer is served over
 * HTTP, where it would not be allowed to load one at all. The main process
 * serves media over a custom scheme instead, and this file is the single
 * description of what such a URL looks like: both sides import it, so the
 * builder in the renderer and the parser in the main process cannot drift.
 *
 * The path is base64url-encoded rather than percent-escaped. A Windows path is
 * full of characters a URL treats as structure — backslashes, `#`, `%`, `&` —
 * and one round of escaping that a browser normalises differently from
 * `new URL()` would turn "Pokémon Red & Blue" into a broken tile.
 */

export const MEDIA_SCHEME = 'rom-media';

/**
 * Host segment of every media URL. It carries no information: a standard
 * scheme's host is lower-cased by the URL parser, which would destroy the
 * base64url payload, so the payload lives in the path where case survives.
 */
export const MEDIA_HOST = 'local';

export type MediaRequestKind = 'file' | 'thumb';

const MEDIA_KINDS: readonly MediaRequestKind[] = ['file', 'thumb'];

/** Bounds for a thumbnail's longest edge — below is useless, above is the original. */
export const MIN_THUMBNAIL_SIZE = 16;
export const MAX_THUMBNAIL_SIZE = 2048;

export interface MediaRequest {
  readonly kind: MediaRequestKind;
  /** Absolute path of the file on disk, exactly as the index recorded it. */
  readonly path: string;
  /** Longest edge in pixels; only meaningful for `thumb`. */
  readonly size?: number;
  /**
   * The `v=` cache-buster, when the URL carried one.
   *
   * Nothing routes on it — the same bytes are served either way. What it tells
   * the handler is that *this URL is immutable*: the version is the media
   * file's mtime, so a different file is a different URL by construction, and
   * the response can be cached forever instead of revalidated on every scroll.
   */
  readonly version?: number;
}

/**
 * The file itself, unmodified — large artwork, video, and PDF manuals.
 *
 * `version` is an opaque cache-buster, the media file's mtime: replacing a cover
 * with another `.png` leaves the path — and so the URL — unchanged, and the
 * browser would keep showing the old bytes from its own cache. A changing
 * version makes the URL change with the file, so a replace shows at once (6.5).
 * The protocol handler ignores it; only the browser cache reads it.
 */
export function mediaFileUrl(filePath: string, version?: number): string {
  return `${MEDIA_SCHEME}://${MEDIA_HOST}/file/${encodePath(filePath)}${versionQuery('?', version)}`;
}

/**
 * A cached, downscaled copy for a grid tile (task 5.6). `size` is the longest
 * edge: a cover and a marquee have wildly different aspect ratios, and fitting
 * both into the same box is what keeps a row of tiles aligned. `version` busts
 * the browser cache on a replace, exactly as it does for the full file.
 */
export function mediaThumbnailUrl(filePath: string, size: number, version?: number): string {
  return `${MEDIA_SCHEME}://${MEDIA_HOST}/thumb/${encodePath(filePath)}?s=${clampSize(size)}${versionQuery('&', version)}`;
}

/** `?v=…` / `&v=…`, or nothing. It never selects bytes — it only versions them. */
function versionQuery(separator: '?' | '&', version: number | undefined): string {
  return version === undefined || !Number.isFinite(version)
    ? ''
    : `${separator}v=${Math.round(version)}`;
}

/**
 * Reads a URL the protocol handler was given. Returns `undefined` for anything
 * that is not a well-formed media URL — the handler answers those with a 400
 * rather than guessing at a path.
 */
export function parseMediaUrl(url: string): MediaRequest | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== `${MEDIA_SCHEME}:`) {
    return undefined;
  }

  // A standard scheme parses as `scheme://host/segments`; a non-standard one
  // leaves everything in `pathname`. Accepting both means the handler works
  // whether or not the scheme was registered as privileged.
  const segments = `${parsed.host}/${parsed.pathname}`.split('/').filter((part) => part !== '');
  const kind = segments.at(-2);
  const encoded = segments.at(-1);
  if (encoded === undefined || !isMediaKind(kind)) {
    return undefined;
  }

  const filePath = decodePath(encoded);
  if (filePath === undefined || filePath === '') {
    return undefined;
  }

  const size = Number.parseInt(parsed.searchParams.get('s') ?? '', 10);
  const version = Number.parseInt(parsed.searchParams.get('v') ?? '', 10);
  return {
    kind,
    path: filePath,
    ...(kind === 'thumb' && Number.isFinite(size) ? { size: clampSize(size) } : {}),
    ...(Number.isFinite(version) ? { version } : {}),
  };
}

export function clampSize(size: number): number {
  return Math.min(MAX_THUMBNAIL_SIZE, Math.max(MIN_THUMBNAIL_SIZE, Math.round(size)));
}

function isMediaKind(value: unknown): value is MediaRequestKind {
  return typeof value === 'string' && (MEDIA_KINDS as readonly string[]).includes(value);
}

/**
 * UTF-8 → base64url. `btoa` only speaks Latin-1, and ROM file names are full of
 * characters that are not — accented titles, Japanese releases, `™`.
 */
function encodePath(filePath: string): string {
  const bytes = new TextEncoder().encode(filePath);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodePath(encoded: string): string | undefined {
  try {
    const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let position = 0; position < binary.length; position++) {
      bytes[position] = binary.charCodeAt(position);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}
