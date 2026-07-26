import { open } from 'node:fs/promises';
import path from 'node:path';

import { parseSevenZipListing } from '../../src/shared/archive/archive-listing';
import type { ArchiveEntry, ArchiveListing } from '../../src/shared/archive/archive-listing';
import { readZipCentralDirectory } from '../../src/shared/scrape/zip-crc';
import type { Logger } from '../logger';
import { listWithSevenZip } from './seven-zip';
import { fileByteReader } from './zip-extract';

/**
 * The one door for peeking an archive (§8.5.2 phase 1, task 14.1).
 *
 * `.zip` is read straight from its central directory in-process — the same
 * tolerant reader the scraper uses (§7.8), no subprocess — while `.7z`/`.rar`
 * are listed by the bundled 7-Zip console (`7z l -slt`) and parsed. Both come
 * back as the format-independent {@link ArchiveListing} the pure import planner
 * classifies, so `import-plan.ts` never learns which extractor read the file.
 */
export async function listArchive(
  archivePath: string,
  options: { readonly signal?: AbortSignal; readonly logger?: Logger } = {},
): Promise<ArchiveListing> {
  return path.extname(archivePath).toLowerCase() === '.zip'
    ? listZip(archivePath)
    : parseSevenZipListing(await listWithSevenZip(archivePath, options));
}

/** Reads a `.zip`'s members from its central directory, no inflate. */
async function listZip(archivePath: string): Promise<ArchiveListing> {
  const handle = await open(archivePath, 'r');
  try {
    const { size } = await handle.stat();
    const entries = await readZipCentralDirectory(fileByteReader(handle, size));
    return {
      entries: entries.map(
        (entry): ArchiveEntry => ({
          name: entry.name.replace(/\\/g, '/'),
          size: entry.uncompressedSize,
          crc32: entry.crc32,
          isDirectory: entry.name.endsWith('/'),
          encrypted: entry.encrypted,
        }),
      ),
      encrypted: entries.some((entry) => entry.encrypted),
    };
  } finally {
    await handle.close();
  }
}
