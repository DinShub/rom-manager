import { net, protocol } from 'electron';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { isInsideScope, mediaScopeFor } from '../../src/shared/app/library-root';
import { contentRange, parseRangeHeader } from '../../src/shared/media/byte-range';
import { MEDIA_SCHEME, parseMediaUrl } from '../../src/shared/media/media-url';
import type { Logger } from '../logger';
import type { ThumbnailCache } from './thumbnails';

/**
 * Serves library artwork to the renderer (tasks 5.5–5.6, 5.12–5.13).
 *
 * The renderer runs sandboxed with no filesystem access, and in development it
 * is served over HTTP, where a `file://` image is blocked outright. So media
 * comes over a scheme of our own — which is also the seam where the thumbnail
 * cache slots in, invisibly to the `<img>` that asked.
 *
 * The handler is deliberately narrow. It will read *only* files inside the
 * library the user opened: a renderer that has been talked into requesting
 * `C:\Users\…\id_rsa` gets a 403, not a file. That the renderer is our own code
 * is not a reason to give it a general-purpose file reader.
 */

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.pdf': 'application/pdf',
};

/** Default tile size, used when a URL asks for a thumbnail without saying how big. */
const DEFAULT_THUMBNAIL_SIZE = 320;

/** The folders media may come from — empty until a library is opened. */
let allowedScope: readonly string[] = [];

/**
 * Limits the handler to one library at a time. Called whenever a root is
 * opened; until then nothing at all is served.
 *
 * The boundary is `mediaScopeFor`'s, not the root itself (M32): a drive-root
 * library (`E:\` holding `E:\Roms`) is served from its own `Roms`, `Data` and
 * `BIOS` folders rather than the whole disk; an ordinary library keeps the whole
 * folder, as before.
 */
export function setMediaRoot(rootPath: string | undefined): void {
  allowedScope = rootPath === undefined ? [] : mediaScopeFor(path.resolve(rootPath));
}

/** True when `filePath` is inside the open library — the whole access rule. */
export function isInsideMediaRoot(filePath: string): boolean {
  // Resolved first, so `..` and relative segments are gone before the pure
  // check folds case and separators (and it refuses any `..` that is left).
  return isInsideScope(allowedScope, path.resolve(filePath));
}

/**
 * True when `filePath` is inside the open library **and** the file it really
 * names is one of the media types above.
 *
 * The first half is about the path; a link inside the library can still lead
 * anywhere. Junctioned system folders are supported — `Roms/ps2` on another
 * drive is common — so leaving the library that way is allowed, but only to a
 * picture, a video or a manual. A link to a program or a document is refused,
 * which is what keeps "open the manual" from becoming "run this".
 */
export async function isServableMedia(filePath: string): Promise<boolean> {
  if (!isInsideMediaRoot(filePath)) {
    return false;
  }
  let real: string;
  try {
    real = await realpath(filePath);
  } catch {
    real = filePath; // missing, or a drive that cannot say: reading it decides
  }
  return isMediaFile(filePath) && isMediaFile(real);
}

function isMediaFile(filePath: string): boolean {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] !== undefined;
}

/**
 * Declares the scheme before `app.whenReady()` — Electron requires privileged
 * schemes to be registered that early, and an `<img>` in a page served over
 * HTTP will not load from an unprivileged one.
 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        // Without this, a `fetch()` from the renderer to this scheme is blocked
        // before the handler runs, no matter what CORS headers it would return.
        // `<img>` (a no-cors load) works regardless; `fetch()` needs it.
        corsEnabled: true,
        stream: true,
        bypassCSP: false,
      },
    },
  ]);
}

export interface MediaProtocolDependencies {
  readonly logger: Logger;
  readonly thumbnails: ThumbnailCache;
}

/** Installs the handler. Must run after the app is ready. */
export function serveMedia({ logger, thumbnails }: MediaProtocolDependencies): void {
  const log = logger.child('media');

  protocol.handle(MEDIA_SCHEME, async (request) => {
    const media = parseMediaUrl(request.url);
    if (media === undefined) {
      return plain('Bad media request', 400);
    }
    if (!(await isServableMedia(media.path))) {
      log.warn('Refused a request for something other than library media', { path: media.path });
      return plain('Forbidden', 403);
    }

    const versioned = media.version !== undefined;

    if (media.kind === 'thumb') {
      const thumbnail = await thumbnails.get(media.path, media.size ?? DEFAULT_THUMBNAIL_SIZE);
      if (thumbnail !== undefined) {
        return new Response(new Uint8Array(thumbnail.bytes), {
          headers: mediaHeaders(thumbnail.contentType, versioned),
        });
      }
      // Nothing to shrink, or nothing that could be shrunk. The original is
      // always a correct answer to "show me this picture".
    }

    try {
      // A `<video>` seeks with `Range`, and it used to be ignored — every seek
      // got the whole file from byte 0. Answered here rather than forwarded:
      // `net.fetch` on a `file:` URL does honour the header, but replies `200`
      // with no `Content-Range`, which a media element reads as the file
      // starting at the requested byte (checked in the running app).
      const rangeHeader = request.headers.get('range');
      if (rangeHeader !== null) {
        const ranged = await serveRange(media.path, rangeHeader, versioned);
        if (ranged !== undefined) {
          return ranged;
        }
      }

      // `net.fetch` streams, so a 40 MB video preview never lands in a Buffer.
      const response = await net.fetch(pathToFileURL(media.path).toString());
      if (!response.ok) {
        return plain('Not found', 404);
      }
      const headers = mediaHeaders(contentTypeOf(media.path), versioned);
      // Preserve the length header, and say ranges are welcome so a `<video>`
      // knows it may seek.
      const length = response.headers.get('content-length');
      if (length !== null) {
        headers.set('content-length', length);
      }
      headers.set('accept-ranges', 'bytes');
      return new Response(response.body, { status: response.status, headers });
    } catch (cause) {
      log.debug('Could not read a media file', { path: media.path, cause: String(cause) });
      return plain('Not found', 404);
    }
  });
}

/**
 * A `206` for the one range `header` asks for, a `416` for one that misses the
 * file, or `undefined` to serve the whole file — `parseRangeHeader` decides.
 * Streamed from disk, so a seek into a large video reads only what it shows.
 */
async function serveRange(
  filePath: string,
  header: string,
  versioned: boolean,
): Promise<Response | undefined> {
  const stats = await stat(filePath);
  if (!stats.isFile()) {
    return undefined;
  }
  const size = stats.size;
  const verdict = parseRangeHeader(header, size);
  if (verdict.kind === 'none') {
    return undefined;
  }
  const headers = mediaHeaders(contentTypeOf(filePath), versioned);
  headers.set('accept-ranges', 'bytes');
  if (verdict.kind === 'unsatisfiable') {
    headers.set('content-range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = verdict;
  headers.set('content-range', contentRange(start, end, size));
  headers.set('content-length', String(end - start + 1));
  const body = Readable.toWeb(createReadStream(filePath, { start, end }));
  return new Response(body as unknown as ReadableStream<Uint8Array>, { status: 206, headers });
}

function contentTypeOf(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * `Access-Control-Allow-Origin: *` so the renderer can `fetch()` media, not
 * only load it into an `<img>`. It does not weaken anything: the scheme serves
 * files inside the open library and nowhere else, and that path check — not the
 * origin — is the boundary. CORS would never stop a page that could not reach
 * the scheme in the first place.
 *
 * Caching turns on `versioned`, and the two halves of that decision were
 * cancelling each other out. Media URLs carry `?v=<mtime>` precisely so that
 * replacing a cover changes its URL (§6.5) — which makes every versioned URL
 * immutable by construction — and then `no-cache` told the browser to
 * revalidate all of them anyway, so a grid re-fetched and re-decoded artwork on
 * every scroll that could not possibly have changed. A URL without `v=` gets
 * the old behaviour, because for that one the path really is all there is.
 */
function mediaHeaders(contentType: string, versioned = false): Headers {
  return new Headers({
    'content-type': contentType,
    'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
    'access-control-allow-origin': '*',
  });
}

function plain(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' },
  });
}
