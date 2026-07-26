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
}>;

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
  await mkdir(path.dirname(destPath), { recursive: true });
  const partial = `${destPath}.partial`;

  const response = await fetch(url, signal === undefined ? {} : { signal });
  if (!response.ok) {
    throw new Error(`Download failed (HTTP ${response.status}) for ${url}`);
  }
  if (response.body === null) {
    throw new Error(`The server returned no body for ${url}`);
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
    await rename(partial, destPath);
    options.logger?.info('Downloaded file', { url, destPath, bytes: received });
    return { bytes: received };
  } catch (cause) {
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
