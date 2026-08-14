import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import type { Logger } from '../logger';

/**
 * Downloading a file with progress and cancellation (§11.2, task 13.3).
 *
 * Streamed to disk, never buffered whole — a RetroArch build is ~100 MB — and
 * written to a `.partial` that is renamed only on success, so a cancelled or
 * failed download leaves no half-written file behind (the same discipline the zip
 * export uses, §9.7). The transport is injected (`net.fetch` in the app) so this
 * is the one seam a smoke test swaps for a local file server.
 */

/** The `fetch`-shaped transport for a binary download — satisfied by Electron `net.fetch`. */
export type DownloadFetch = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: WebReadableStream<Uint8Array> | ReadableStream<Uint8Array> | null;
  /**
   * The URL the response actually came from, after redirects. `net.fetch` sets
   * it; the type is optional because a stub transport need not.
   */
  readonly url?: string;
}>;

/**
 * Whether a URL may be downloaded from.
 *
 * HTTPS everywhere, with one exception: loopback, so the Phase 13 smoke can
 * serve a fixture over `http://127.0.0.1` without the app having to trust plain
 * HTTP in general. Nothing else is accepted — the buildbot URLs are constructed
 * in code and are all HTTPS, so this only ever refuses something that has gone
 * wrong or been tampered with.
 */
export function isDownloadableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  return (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
  );
}

export interface DownloadOptions {
  readonly url: string;
  readonly destPath: string;
  readonly fetch: DownloadFetch;
  readonly signal?: AbortSignal;
  /** Called as bytes arrive; `total` is the Content-Length when the server sent one. */
  readonly onProgress?: (received: number, total?: number) => void;
  readonly logger?: Logger;
}

/** Streams `url` to `destPath`, returning the byte count written. */
export async function downloadToFile(options: DownloadOptions): Promise<{ bytes: number }> {
  const { url, destPath, fetch, signal } = options;
  // What arrives here is extracted and then *executed* — a RetroArch build and
  // its cores. libretro publishes no per-file hashes, so the archive's contents
  // cannot be verified against anything; what can be checked is that the bytes
  // came from where they were supposed to and that all of them arrived.
  if (!isDownloadableUrl(url)) {
    throw new Error(`Refused to download over an untrusted scheme: ${url}`);
  }
  await mkdir(path.dirname(destPath), { recursive: true });
  const partial = `${destPath}.partial`;

  const response = await fetch(url, signal === undefined ? {} : { signal });
  if (!response.ok) {
    throw new Error(`Download failed (HTTP ${response.status}) for ${url}`);
  }
  if (response.body === null) {
    throw new Error(`The server returned no body for ${url}`);
  }
  // A redirect to another host is how a download of `RetroArch.7z` becomes a
  // download of something else entirely. `net.fetch` follows redirects itself
  // and reports where it ended up, so the only check available is the final
  // one — which is the one that matters.
  //
  // Loopback is exempt, for the same reason `isDownloadableUrl` accepts it: it
  // is where a local proxy lives, and it is where the Phase 13 and 21 smokes
  // put their fixture server. Those inject their own transport, so a guard
  // inside this function is in no position to second-guess it anyway.
  if (
    response.url !== undefined &&
    response.url !== '' &&
    !isLoopback(response.url) &&
    !sameHost(url, response.url)
  ) {
    throw new Error(`Refused a redirect from ${hostOf(url)} to ${hostOf(response.url)}`);
  }

  const total = contentLength(response.headers.get('content-length'));
  let received = 0;
  const counter = new Transform({
    transform: (chunk: Buffer, _encoding, done) => {
      received += chunk.length;
      options.onProgress?.(received, total);
      done(null, chunk);
    },
  });

  const source = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  const out = createWriteStream(partial);
  try {
    await pipeline(source, counter, out, signal === undefined ? {} : { signal });
    // A connection dropped part-way through leaves a valid-looking archive that
    // is simply short. Without this it was renamed into place and handed to the
    // extractor, whose failure is much harder to read than "the download was
    // cut off". Only checked when the server said how long it would be.
    if (total !== undefined && received !== total) {
      throw new Error(
        `The download was cut off: ${received} of ${total} bytes arrived from ${hostOf(url)}.`,
      );
    }
    await rename(partial, destPath);
    options.logger?.info('Downloaded file', { url, destPath, bytes: received });
    return { bytes: received };
  } catch (cause) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw cause;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function sameHost(a: string, b: string): boolean {
  return hostOf(a).toLowerCase() === hostOf(b).toLowerCase();
}

function isLoopback(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

function contentLength(header: string | null): number | undefined {
  if (header === null) {
    return undefined;
  }
  const value = Number(header);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
