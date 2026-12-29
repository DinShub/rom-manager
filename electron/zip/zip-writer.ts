import type { Readable, Writable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createDeflateRaw } from 'node:zlib';

import { CRC32_INITIAL, crc32Final, crc32Update } from '../../src/shared/zip/crc32';
import {
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  centralDirectoryHeader,
  dataDescriptor,
  dosDateTime,
  endOfCentralDirectory,
  entryNeedsZip64,
  localFileHeader,
} from '../../src/shared/zip/zip-format';
import type { CentralEntry } from '../../src/shared/zip/zip-format';

/**
 * A streaming ZIP writer (§9.5, task 9.5).
 *
 * The renderer needs a zip target for a whole library, which can be tens of
 * gigabytes — so nothing is ever buffered whole. Each entry's bytes flow
 * source → CRC tap → deflate → the output stream, with the CRC folded in as they
 * pass and the compressed size counted on the way out. Because a deflate stream's
 * size and CRC are not known until it ends, each entry is closed with a data
 * descriptor and the central directory — the authoritative copy — is written last.
 *
 * The record encoding, including every ZIP64 promotion rule, lives in the pure
 * `src/shared/zip/zip-format` module where it is unit-tested byte for byte; this
 * file is only the plumbing that streams the data and tracks the running offset.
 */
export class ZipWriter {
  readonly #out: Writable;
  readonly #entries: CentralEntry[] = [];
  #offset = 0;
  /** The output's first error, recorded whenever it happened (M25). */
  #failure: Error | undefined;

  constructor(out: Writable) {
    this.#out = out;
    // Permanent, and attached before the first write. A card pulled or a disk
    // filling *between* two awaited writes emits `error` with nobody listening
    // — an uncaught exception in the main process — and the `drain` the next
    // write waits for never comes, so the task hangs past any Cancel. Recording
    // it here turns both into the next write rejecting (review 2026-12, M25).
    // The caller still sees it: `finished(out)` reports a stream's error too.
    out.on('error', (cause: Error) => {
      this.#failure ??= cause;
    });
  }

  get entryCount(): number {
    return this.#entries.length;
  }

  /**
   * Streams one file into the archive under `name` (a POSIX path). `size` and
   * `mtimeMs` come from a `stat` the caller already did; an empty file is stored
   * rather than deflated, since deflate would only add overhead.
   */
  async addFile(
    name: string,
    source: Readable,
    size: number,
    mtimeMs: number,
    options: { signal: AbortSignal },
  ): Promise<void> {
    const zip64 = entryNeedsZip64(size);
    const method = size === 0 ? ZIP_METHOD_STORE : ZIP_METHOD_DEFLATE;
    const dos = dosDateTime(mtimeMs);
    const localHeaderOffset = this.#offset;

    await this.#push(localFileHeader({ name, dos, uncompressedSize: size, method }));

    let crc = CRC32_INITIAL;
    let uncompressedSize = 0;
    let compressedSize = 0;

    const tap = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        crc = crc32Update(crc, chunk);
        uncompressedSize += chunk.length;
        done(null, chunk);
      },
    });

    // The sink writes the compressed bytes out with backpressure and counts them;
    // `pipeline` carries an abort all the way through, so a huge file cancels
    // mid-stream rather than only between files.
    const sink = async (compressed: AsyncIterable<Buffer>): Promise<void> => {
      for await (const chunk of compressed) {
        compressedSize += chunk.length;
        await this.#push(chunk, options.signal);
      }
    };

    // Split rather than spread a conditional chain: `pipeline`'s overloads want
    // its stages spelled out. STORE (empty files only) skips the deflate stage.
    if (method === ZIP_METHOD_STORE) {
      await pipeline(source, tap, sink, { signal: options.signal });
    } else {
      await pipeline(source, tap, createDeflateRaw(), sink, { signal: options.signal });
    }

    const crc32 = crc32Final(crc);
    await this.#push(dataDescriptor({ crc32, compressedSize, uncompressedSize, zip64 }));

    this.#entries.push({
      name,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dos,
      method,
    });
  }

  /** Writes the central directory and the end record. The caller closes the stream. */
  async finish(): Promise<{ entries: number; bytes: number }> {
    const centralDirectoryOffset = this.#offset;
    for (const entry of this.#entries) {
      await this.#push(centralDirectoryHeader(entry));
    }
    const centralDirectorySize = this.#offset - centralDirectoryOffset;
    await this.#push(
      endOfCentralDirectory({
        entryCount: this.#entries.length,
        centralDirectorySize,
        centralDirectoryOffset,
      }),
    );
    return { entries: this.#entries.length, bytes: this.#offset };
  }

  /**
   * Writes bytes to the output, honouring backpressure and tracking the offset.
   * Rejects — never waits — once the output has errored or been destroyed.
   */
  async #push(data: Uint8Array, signal?: AbortSignal): Promise<void> {
    this.#throwIfBroken();
    this.#offset += data.length;
    const buffer = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (this.#out.write(buffer)) {
      return;
    }
    // The output stream is not part of the `pipeline`, so a failure here (a full
    // disk mid-export) would never fire `drain`; race it against `error` and
    // `close` so the write rejects and the caller can clean up rather than hang
    // forever.
    await new Promise<void>((resolve, reject) => {
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onError = (cause: Error): void => {
        cleanup();
        reject(cause);
      };
      const onClose = (): void => {
        cleanup();
        reject(this.#failure ?? closedEarly());
      };
      // A stalled card may never drain, and Cancel is how the user gets out of that.
      const onAbort = (): void => {
        cleanup();
        reject(signal?.reason as Error);
      };
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        this.#out.off('drain', onDrain);
        this.#out.off('error', onError);
        this.#out.off('close', onClose);
      };
      this.#out.once('drain', onDrain);
      this.#out.once('error', onError);
      this.#out.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      // The error may already have fired — before this write, or synchronously
      // inside it — and an event that has fired will not fire again.
      if (this.#failure !== undefined || this.#out.destroyed) {
        onClose();
      } else if (signal?.aborted === true) {
        onAbort();
      }
    });
  }

  #throwIfBroken(): void {
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
    if (this.#out.destroyed || this.#out.writableEnded) {
      throw closedEarly();
    }
  }
}

function closedEarly(): Error {
  return new Error('The zip output closed before the archive was finished.');
}
