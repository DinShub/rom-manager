import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { readZipCentralDirectory } from '../../src/shared/scrape/zip-crc';
import type { ByteReader, ZipEntry } from '../../src/shared/scrape/zip-crc';
import { writeFileAtomic } from '../fs-atomic';

/**
 * In-process `.zip` extraction (§8.5.2, task 13.4).
 *
 * Cores are small `.zip` archives, so — unlike RetroArch's `.7z`, which needs a
 * real extractor — a core is unpacked here with no subprocess: read the central
 * directory (the same tolerant reader the scraper uses to read a ROM's CRC),
 * seek to each entry's compressed bytes and `inflateRaw` them. A zip-slip guard
 * refuses any entry whose name would escape the destination, and each file lands
 * atomically.
 *
 * This is the zlib fast path §8.5.2 describes; Phase 14 reuses it for plain `.zip`
 * ROM archives. The `.7z`/`.rar` formats go through the 7-Zip subprocess instead.
 */

const LOCAL_FILE_SIG = 0x04034b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

export interface ExtractedFile {
  /** POSIX-style name inside the archive. */
  readonly name: string;
  /** Where it was written on disk. */
  readonly path: string;
  readonly size: number;
}

/**
 * Extracts every file entry of a `.zip` into `destDir`, returning what was
 * written. Directories and any zip-slip entry are skipped/refused. Only STORE and
 * DEFLATE are supported — the only methods the buildbot's core zips use.
 */
export async function extractZip(archivePath: string, destDir: string): Promise<ExtractedFile[]> {
  const handle = await open(archivePath, 'r');
  try {
    const { size } = await handle.stat();
    const reader = fileByteReader(handle, size);
    const entries = await readZipCentralDirectory(reader);
    const resolvedDest = path.resolve(destDir);
    await mkdir(resolvedDest, { recursive: true });

    const written: ExtractedFile[] = [];
    for (const entry of entries) {
      if (entry.name.endsWith('/')) {
        continue; // a directory entry — nothing to write
      }
      const target = safeJoin(resolvedDest, entry.name);
      const bytes = await inflateEntry(reader, entry);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFileAtomic(target, bytes);
      written.push({ name: entry.name, path: target, size: bytes.length });
    }
    return written;
  } finally {
    await handle.close();
  }
}

/** Reads and inflates one entry's bytes, verifying the local header signature. */
async function inflateEntry(reader: ByteReader, entry: ZipEntry): Promise<Uint8Array> {
  // The local header's own name/extra lengths decide where the data begins — they
  // can differ from the central header's, so read them rather than assume.
  const header = await reader.read(entry.localHeaderOffset, 30);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (header.length < 30 || view.getUint32(0, true) !== LOCAL_FILE_SIG) {
    throw new Error(`Corrupt zip: bad local header for ${entry.name}.`);
  }
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);
  const dataStart = entry.localHeaderOffset + 30 + nameLength + extraLength;
  const compressed = await reader.read(dataStart, entry.compressedSize);

  if (entry.method === ZIP_METHOD_STORE) {
    return compressed;
  }
  if (entry.method === ZIP_METHOD_DEFLATE) {
    return inflateRawSync(Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  }
  throw new Error(`Unsupported zip compression method ${entry.method} for ${entry.name}.`);
}

/** Joins an archive name under the destination, refusing anything that escapes it (zip-slip). */
function safeJoin(destDir: string, name: string): string {
  const target = path.resolve(destDir, name);
  const relative = path.relative(destDir, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing to extract "${name}" outside the destination folder.`);
  }
  return target;
}

/** A random-access {@link ByteReader} over an open file handle (see `rom-hasher`). */
export function fileByteReader(handle: Awaited<ReturnType<typeof open>>, size: number): ByteReader {
  return {
    size,
    read: async (offset, length) => {
      const clamped = Math.max(0, Math.min(length, size - offset));
      if (clamped === 0) {
        return new Uint8Array(0);
      }
      const buffer = Buffer.allocUnsafe(clamped);
      const { bytesRead } = await handle.read(buffer, 0, clamped, offset);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
    },
  };
}
