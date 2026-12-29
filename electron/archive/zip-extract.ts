import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

import { readZipCentralDirectory } from '../../src/shared/scrape/zip-crc';
import type { ByteReader, ZipEntry } from '../../src/shared/scrape/zip-crc';
import {
  ZIP_LOCAL_HEADER_SIZE,
  ZipEntryCheck,
  zipEntryDataOffset,
  zipEntryRefusal,
} from '../../src/shared/zip/zip-entry-check';
import { ZIP_METHOD_STORE } from '../../src/shared/zip/zip-format';
import { noteSelfWrite } from '../library/self-writes';

/**
 * In-process `.zip` extraction (§8.5.2, task 13.4).
 *
 * Cores are small `.zip` archives, so — unlike RetroArch's `.7z`, which needs a
 * real extractor — a core is unpacked here with no subprocess: read the central
 * directory (the same tolerant reader the scraper uses to read a ROM's CRC),
 * then **stream** each entry: a ranged read of its compressed bytes, through
 * `inflateRaw` (or straight through for STORE), past a CRC/size check, into a
 * temp file that is renamed into place only once it verifies. A zip-slip guard
 * refuses any entry whose name would escape the destination.
 *
 * This is the zlib fast path §8.5.2 describes; Phase 14 reuses it for plain `.zip`
 * ROM archives — which is why it streams (review 2026-12, H7). Reading a whole
 * entry and `inflateRawSync`ing it froze the main process for a 1.5 GB ISO, held
 * ~3 GB of memory, failed outright at 2 GiB, verified nothing, and could not be
 * cancelled. The `.7z`/`.rar` formats go through the 7-Zip subprocess instead.
 */

export interface ExtractedFile {
  /** POSIX-style name inside the archive. */
  readonly name: string;
  /** Where it was written on disk. */
  readonly path: string;
  readonly size: number;
}

export interface ExtractZipOptions {
  /** Cancels between entries and mid-entry; the half-written temp file is removed. */
  readonly signal?: AbortSignal;
}

let counter = 0;

/**
 * Extracts every file entry of a `.zip` into `destDir`, returning what was
 * written. Directories are skipped; a zip-slip entry, an encrypted entry or an
 * unsupported method is refused. Each entry is verified against the central
 * directory's size and CRC before it is published — a corrupt one throws and
 * leaves nothing behind under its name.
 */
export async function extractZip(
  archivePath: string,
  destDir: string,
  options: ExtractZipOptions = {},
): Promise<ExtractedFile[]> {
  const { signal } = options;
  signal?.throwIfAborted();
  const handle = await open(archivePath, 'r');
  try {
    const { size } = await handle.stat();
    const reader = fileByteReader(handle, size);
    const entries = await readZipCentralDirectory(reader);
    const resolvedDest = path.resolve(destDir);
    await mkdir(resolvedDest, { recursive: true });

    const written: ExtractedFile[] = [];
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (/[\\/]$/.test(entry.name)) {
        continue; // a directory entry — nothing to write
      }
      const target = safeJoin(resolvedDest, entry.name);
      const refusal = zipEntryRefusal(entry);
      if (refusal !== undefined) {
        throw new Error(refusal);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await extractEntry(archivePath, reader, entry, target, signal);
      written.push({ name: entry.name, path: target, size: entry.uncompressedSize });
    }
    return written;
  } finally {
    await handle.close();
  }
}

/**
 * Streams one entry to `target` through a sibling temp file: ranged read →
 * (inflate) → size/CRC check → temp → fsync → rename. Any failure — a short or
 * oversized entry, a CRC mismatch, a cancel, a full disk — removes the temp
 * file and rethrows, so `target` is either the verified bytes or untouched.
 */
async function extractEntry(
  archivePath: string,
  reader: ByteReader,
  entry: ZipEntry,
  target: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const header = await reader.read(entry.localHeaderOffset, ZIP_LOCAL_HEADER_SIZE);
  const dataStart = zipEntryDataOffset(entry.localHeaderOffset, header, entry.name);
  const check = new ZipEntryCheck(entry);

  // `end` is inclusive; an empty entry has no range to read at all.
  const source =
    entry.compressedSize === 0
      ? Readable.from([])
      : createReadStream(archivePath, {
          start: dataStart,
          end: dataStart + entry.compressedSize - 1,
        });
  const tap = new Transform({
    transform: (chunk: Buffer, _encoding, done) => {
      try {
        check.update(chunk);
      } catch (cause) {
        done(cause as Error);
        return;
      }
      done(null, chunk);
    },
  });

  const temporaryPath = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}-${counter++}.partial`,
  );
  // `flush` fsyncs before the close `pipeline` waits for, so the rename below
  // never publishes a name whose contents are not yet on disk (see fs-atomic).
  const sink = createWriteStream(temporaryPath, { flush: true });
  try {
    const options = signal === undefined ? {} : { signal };
    if (entry.method === ZIP_METHOD_STORE) {
      await pipeline(source, tap, sink, options);
    } else {
      await pipeline(source, createInflateRaw(), tap, sink, options);
    }
    check.finish();
    noteSelfWrite(target);
    await rename(temporaryPath, target);
  } catch (cause) {
    // `pipeline` destroys the sink on failure; wait for its handle to close, or
    // Windows refuses to delete the file it still holds open.
    if (!sink.closed) {
      await once(sink, 'close').catch(() => undefined);
    }
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

/** Joins an archive name under the destination, refusing anything that escapes it (zip-slip). */
function safeJoin(destDir: string, name: string): string {
  const target = path.resolve(destDir, name);
  const relative = path.relative(destDir, target);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Refusing to extract "${name}" outside the destination folder.`);
  }
  if (process.platform === 'win32' && relative.split(path.sep).some(isWindowsSpecialName)) {
    throw new Error(`Windows cannot hold a file named "${name}".`);
  }
  return target;
}

/** A name Windows reads as a device (`NUL.bin`) or as a hidden stream (`a:b`), not a file. */
function isWindowsSpecialName(segment: string): boolean {
  return segment.includes(':') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment);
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
