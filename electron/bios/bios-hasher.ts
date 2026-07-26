import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/**
 * MD5 hashing for BIOS identification (§10.5, task 12.3).
 *
 * The same streamed, cancellable approach the scraper's ROM hasher uses — a
 * megabyte at a time, never buffering a whole file, with progress reported and
 * the read abortable (§10 Responsiveness) — only the digest differs: BIOS
 * databases key on MD5 where the scraper keys on CRC-32. BIOS images are small,
 * but the streaming keeps a large or unusual file from blocking anything.
 */

export interface Md5Options {
  readonly signal?: AbortSignal;
  /** Called as bytes are folded in, for a progress bar on a large file. */
  readonly onProgress?: (bytesRead: number, totalBytes: number) => void;
}

/** The MD5 of a file as 32 lower-case hex characters, streamed (task 12.3). */
export function hashFileMd5(
  filePath: string,
  totalBytes: number,
  options: Md5Options = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('md5');
    let bytesRead = 0;
    const stream = createReadStream(filePath, {
      highWaterMark: 1 << 20, // 1 MiB chunks — steady throughput without a huge buffer
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    stream.on('data', (chunk: string | Buffer) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      hash.update(bytes);
      bytesRead += bytes.length;
      options.onProgress?.(bytesRead, totalBytes);
    });
    stream.on('error', reject); // includes the AbortError when the signal fires
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
