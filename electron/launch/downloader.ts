import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import {
  hostOf,
  isDownloadableUrl,
  redirectRefusal,
} from '../../src/shared/launch/download-policy';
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

// The policy is pure and lives in src/shared; re-exported for existing callers.
export { isDownloadableUrl };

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
  // A response that will not be read still holds its connection open.
  const discard = (): Promise<void> | undefined => response.body?.cancel().catch(() => undefined);
  if (!response.ok) {
    await discard();
    throw new Error(`Download failed (HTTP ${response.status}) for ${url}`);
  }
  if (response.body === null) {
    throw new Error(`The server returned no body for ${url}`);
  }
  // A redirect to another host — or down to plain HTTP — is how a download of
  // `RetroArch.7z` becomes a download of something else entirely. `net.fetch`
  // follows redirects itself and reports where it ended up, so the only check
  // available is the final one, and it is the full one (`redirectRefusal`).
  const refusal = redirectRefusal(url, response.url);
  if (refusal !== undefined) {
    await discard();
    throw new Error(refusal);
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
    // Windows will not delete a file whose handle is still closing.
    if (!out.closed) {
      await new Promise<void>((resolve) => {
        out.once('close', () => resolve());
        out.destroy();
      });
    }
    await rm(partial, { force: true }).catch(() => undefined);
    throw cause;
  }
}

function contentLength(header: string | null): number | undefined {
  if (header === null) {
    return undefined;
  }
  const value = Number(header);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
