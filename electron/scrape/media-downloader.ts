import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { acceptsMediaExtension } from '../../src/shared/library/media';
import type { MediaType } from '../../src/shared/library/media';
import { extensionOf, pathKey, stemOf } from '../../src/shared/library/paths';
import { checkMediaBytes } from '../../src/shared/scrape/media-bytes';
import { classifyHttpStatus } from '../../src/shared/scrape/screenscraper-parse';
import type { ScraperError } from '../../src/shared/scrape/screenscraper';
import { writeFileAtomic } from '../fs-atomic';
import { noteSelfWrite } from '../library/self-writes';

/**
 * Downloading and placing scraped media (§7.4, task 7.13).
 *
 * The fetch half turns an HTTP outcome into the same typed error the data calls
 * use, so a media download that is throttled or refused flows through the queue's
 * backoff just like a `jeuInfos` call. The install half is the media-file
 * counterpart of `MediaFileStore`: the bytes land at
 * `Data/<system>/<type>/<basename>.<ext>` atomically, and any differently-cased
 * or differently-extensioned file under the same basename is cleared so exactly
 * one file claims the slot (§2.2).
 */

/** The `fetch`-shaped transport for binary downloads (Electron `net.fetch`/`fetch`). */
export type BinaryFetch = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Corroborates the sniffed bytes; optional so a stub need not provide it. */
  headers?: { get(name: string): string | null };
}>;

/** Fetches a media file's bytes, or the typed error the queue reasons about. */
export async function fetchMediaBytes(
  url: string,
  fetch: BinaryFetch,
  signal?: AbortSignal,
): Promise<{ bytes?: Uint8Array; error?: ScraperError }> {
  let response: Awaited<ReturnType<BinaryFetch>>;
  try {
    response = await fetch(url, signal === undefined ? {} : { signal });
  } catch (cause) {
    if (signal?.aborted === true) {
      throw cause;
    }
    return {
      error: { kind: 'network', message: 'Could not download the media file.', retryable: true },
    };
  }
  const httpError = classifyHttpStatus(response.status);
  if (httpError !== undefined) {
    return { error: httpError };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // A 200 is not a promise that the body is a file. ScreenScraper answers with
  // HTML for a quota notice, an outage or an account problem, and those bytes
  // were being written into the library as `<basename>.png` — which *occupies*
  // the media slot, so the fill-gaps policy then considered that artwork done
  // and never fetched the real cover again.
  const verdict = checkMediaBytes(bytes, response.headers?.get('content-type') ?? undefined);
  if (!verdict.ok) {
    return {
      error: {
        kind: 'bad-response',
        message: verdict.reason ?? 'ScreenScraper returned something that is not a media file.',
        // Retryable: a quota notice and an outage both clear on their own, and
        // the queue's backoff is the right place to wait them out.
        retryable: true,
      },
    };
  }
  return { bytes };
}

export interface InstalledMedia {
  readonly path: string;
  readonly mtimeMs: number;
}

/**
 * Writes downloaded bytes into a media slot atomically, clearing any file that
 * would shadow it (§2.2). Returns the resting path and its mtime for the index.
 */
export async function installMediaBytes(params: {
  readonly mediaPath: string;
  readonly type: MediaType;
  readonly basename: string;
  readonly extension: string;
  readonly bytes: Uint8Array;
}): Promise<InstalledMedia> {
  const folder = path.join(params.mediaPath, params.type);
  const destination = path.join(folder, `${params.basename}${params.extension}`);

  const shadows = await shadowingSiblings(folder, params.basename, params.type, destination);
  await writeFileAtomic(destination, params.bytes);
  for (const sibling of shadows) {
    noteSelfWrite(sibling); // ours, so the watcher does not ask for a rescan
    await rm(sibling, { force: true }).catch(() => undefined);
  }

  const info = await stat(destination).catch(() => undefined);
  return { path: destination, mtimeMs: info?.mtimeMs ?? Date.now() };
}

/** Files under the same basename this write must clear so the new one wins (§2.2). */
async function shadowingSiblings(
  folder: string,
  basename: string,
  type: MediaType,
  destination: string,
): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const wanted = basename.toLowerCase();
  const keep = pathKey(destination);
  const siblings: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || stemOf(entry.name).toLowerCase() !== wanted) {
      continue;
    }
    if (!acceptsMediaExtension(type, extensionOf(entry.name))) {
      continue;
    }
    const full = path.join(folder, entry.name);
    if (pathKey(full) !== keep) {
      siblings.push(full);
    }
  }
  return siblings;
}
