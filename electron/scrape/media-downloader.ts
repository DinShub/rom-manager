import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { acceptsMediaExtension } from '../../src/shared/library/media';
import type { MediaType } from '../../src/shared/library/media';
import { extensionOf, pathKey, stemOf } from '../../src/shared/library/paths';
import { writeFileAtomic } from '../fs-atomic';
import { noteSelfWrite } from '../library/self-writes';

/**
 * Placing scraped media (§7.4, task 7.13).
 *
 * The fetch half — turning an HTTP outcome, a stall or a cut-off body into the
 * typed error the queue acts on — is pure and lives in
 * `src/shared/scrape/media-fetch.ts`. This is the install half, the media-file
 * counterpart of `MediaFileStore`: the bytes land at
 * `Data/<system>/<type>/<basename>.<ext>` atomically, and any differently-cased
 * or differently-extensioned file under the same basename is cleared so exactly
 * one file claims the slot (§2.2).
 */

export { fetchMediaBytes } from '../../src/shared/scrape/media-fetch';
export type { BinaryFetch } from '../../src/shared/scrape/media-fetch';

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
