import { net, protocol } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { pathKey } from '../../src/shared/library/paths';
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

let allowedRoot: string | undefined;

/**
 * Limits the handler to one library at a time. Called whenever a root is
 * opened; until then nothing at all is served.
 */
export function setMediaRoot(rootPath: string | undefined): void {
  allowedRoot = rootPath === undefined ? undefined : path.resolve(rootPath);
}

/** True when `filePath` is inside the open library — the whole access rule. */
export function isInsideMediaRoot(filePath: string): boolean {
  if (allowedRoot === undefined) {
    return false;
  }
  const resolved = path.resolve(filePath);
  const root = pathKey(allowedRoot);
  const candidate = pathKey(resolved);
  // The separator check is what stops `D:/Library Backup` passing as a child of
  // `D:/Library`; `pathKey` has already folded case and separators.
  return candidate === root || candidate.startsWith(`${root}/`);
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
    if (!isInsideMediaRoot(media.path)) {
      log.warn('Refused a media request from outside the library', { path: media.path });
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
      // `net.fetch` streams, so a 40 MB video preview never lands in a Buffer.
      const response = await net.fetch(pathToFileURL(media.path).toString());
      if (!response.ok) {
        return plain('Not found', 404);
      }
      const headers = mediaHeaders(contentTypeOf(media.path), versioned);
      // Preserve the byte-range and length headers a `<video>` needs to seek.
      for (const header of ['content-length', 'content-range', 'accept-ranges']) {
        const value = response.headers.get(header);
        if (value !== null) {
          headers.set(header, value);
        }
      }
      return new Response(response.body, { status: response.status, headers });
    } catch (cause) {
      log.debug('Could not read a media file', { path: media.path, cause: String(cause) });
      return plain('Not found', 404);
    }
  });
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
