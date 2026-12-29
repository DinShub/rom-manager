import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';

import { extensionOf } from '../../src/shared/library/paths';
import type { HashResult } from '../../src/shared/scrape/hash';
import { looksLikeZip, readInnerRomCrc } from '../../src/shared/scrape/zip-crc';
import type { ByteReader } from '../../src/shared/scrape/zip-crc';
import { CRC32_INITIAL, crc32Final, crc32Update } from '../../src/shared/zip/crc32';

/**
 * Hashing a ROM for the scraper (§7.2, tasks 7.7/7.8).
 *
 * A bare ROM is CRC-32'd by streaming it a megabyte at a time — never buffering
 * a whole ISO — with progress reported and the read abortable, so a slow hash of
 * a large disc image is cancellable and does not freeze anything (§10
 * Responsiveness). A `.zip` is not decompressed at all: its inner ROM's CRC is
 * read straight from the central directory (task 7.8), which is what makes
 * hashing a compressed set almost free.
 */

export interface HashOptions {
  readonly signal?: AbortSignal;
  /** Called as bytes are folded in — for a first-scan-style progress bar (7.7). */
  readonly onProgress?: (bytesRead: number, totalBytes: number) => void;
}

/**
 * The CRC-32 (and the size it was taken over) for a ROM. For a `.zip` this is
 * the inner file's CRC and uncompressed size; for anything else, the file's own.
 */
export async function hashRom(filePath: string, options: HashOptions = {}): Promise<HashResult> {
  const info = await stat(filePath);
  options.signal?.throwIfAborted();

  if (extensionOf(filePath) === '.zip' && looksLikeZip(info.size)) {
    const inner = await readZipInnerCrc(filePath, info.size).catch(() => undefined);
    if (inner !== undefined) {
      return inner;
    }
    // Not a readable ZIP after all — fall back to hashing the bytes as they are.
  }
  return hashFileBytes(filePath, info.size, options);
}

/** Reads the inner ROM's CRC from a zip's central directory (no inflate, 7.8). */
async function readZipInnerCrc(filePath: string, size: number): Promise<HashResult | undefined> {
  const handle = await open(filePath, 'r');
  try {
    const reader: ByteReader = {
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
    const inner = await readInnerRomCrc(reader);
    return inner === undefined ? undefined : { crc32: inner.crc32, size: inner.size };
  } finally {
    await handle.close();
  }
}

/** Streams the whole file through the incremental CRC (task 7.7). */
function hashFileBytes(
  filePath: string,
  totalBytes: number,
  options: HashOptions,
): Promise<HashResult> {
  return new Promise<HashResult>((resolve, reject) => {
    let crc = CRC32_INITIAL;
    let bytesRead = 0;
    const stream = createReadStream(filePath, {
      highWaterMark: 1 << 20, // 1 MiB chunks — steady throughput without a huge buffer
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    stream.on('data', (chunk: string | Buffer) => {
      // No encoding was set, so every chunk is a Buffer; coerce for the types.
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      crc = crc32Update(crc, bytes);
      bytesRead += bytes.length;
      options.onProgress?.(bytesRead, totalBytes);
    });
    stream.on('error', reject); // includes the AbortError when the signal fires
    stream.on('end', () => {
      resolve({ crc32: (crc32Final(crc) >>> 0).toString(16).padStart(8, '0'), size: bytesRead });
    });
  });
}
