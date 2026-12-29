import { CRC32_INITIAL, crc32Final, crc32Update } from './crc32';
import { ZIP_METHOD_DEFLATE, ZIP_METHOD_STORE } from './zip-format';

/**
 * Checking a ZIP entry while it is extracted (§8.5.2, review 2026-12 H7).
 *
 * The in-process extractor (`electron/archive/zip-extract.ts`) streams each
 * entry — a ranged read of its compressed bytes, through `inflateRaw`, to a temp
 * file — so a 1.5 GB ISO never sits in the main process's memory. The streaming
 * is plumbing; what it must *refuse* is decided here, where it can be tested:
 *
 * - **Never more than the recorded size.** The central directory says how big
 *   the entry is. Output past that is not a ROM, it is a zip bomb (or a corrupt
 *   archive), and it is stopped at the first byte over — not after it has
 *   filled the disk.
 * - **Exactly the recorded size and CRC at the end.** The old path trusted
 *   whatever `inflateRawSync` returned. A truncated or bit-flipped entry then
 *   imported as a "good" ROM with the archive's CRC stored against it, so the
 *   scraper would match a game whose bytes were wrong.
 *
 * Pure and Node-free, built on the project's own CRC-32 (`crc32.ts`).
 */

/** The fixed part of a local file header (APPNOTE 4.3.7). */
export const ZIP_LOCAL_HEADER_SIZE = 30;

const LOCAL_FILE_SIG = 0x04034b50;

/** What the central directory promised about one entry. */
export interface ZipEntryExpectation {
  readonly name: string;
  /** Eight lower-case hex chars, as `readZipCentralDirectory` reports it. */
  readonly crc32: string;
  readonly uncompressedSize: number;
}

/**
 * Why an entry cannot be extracted at all, or `undefined` when it can. Checked
 * before a byte is read, so a password-protected or exotic entry is a clear
 * refusal rather than garbage written to disk.
 */
export function zipEntryRefusal(entry: {
  readonly name: string;
  readonly method: number;
  readonly encrypted: boolean;
}): string | undefined {
  if (entry.encrypted) {
    return `${entry.name} is password-protected, so it cannot be extracted.`;
  }
  if (entry.method !== ZIP_METHOD_STORE && entry.method !== ZIP_METHOD_DEFLATE) {
    return `Unsupported zip compression method ${entry.method} for ${entry.name}.`;
  }
  return undefined;
}

/**
 * Where an entry's compressed bytes begin. The local header's own name and
 * extra lengths decide it — they can differ from the central header's — so the
 * 30 fixed bytes are read and parsed rather than assumed.
 */
export function zipEntryDataOffset(
  localHeaderOffset: number,
  header: Uint8Array,
  name: string,
): number {
  if (header.length < ZIP_LOCAL_HEADER_SIZE) {
    throw new Error(`Corrupt zip: the local header for ${name} is cut off.`);
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint32(0, true) !== LOCAL_FILE_SIG) {
    throw new Error(`Corrupt zip: bad local header for ${name}.`);
  }
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);
  return localHeaderOffset + ZIP_LOCAL_HEADER_SIZE + nameLength + extraLength;
}

/**
 * The running check over one entry's **uncompressed** output: fold each chunk
 * in with {@link update} as it streams past, then {@link finish} once the
 * stream has ended. Both throw; the caller deletes its temp file and rethrows.
 */
export class ZipEntryCheck {
  readonly #expected: ZipEntryExpectation;
  #crc = CRC32_INITIAL;
  #written = 0;

  constructor(expected: ZipEntryExpectation) {
    this.#expected = expected;
  }

  /** Bytes seen so far. */
  get written(): number {
    return this.#written;
  }

  /** Folds a chunk in, refusing the first byte past the recorded size. */
  update(chunk: Uint8Array): void {
    const next = this.#written + chunk.length;
    if (next > this.#expected.uncompressedSize) {
      throw new Error(
        `Corrupt zip: ${this.#expected.name} inflates past the ${this.#expected.uncompressedSize} bytes its directory records — refusing to write more.`,
      );
    }
    this.#crc = crc32Update(this.#crc, chunk);
    this.#written = next;
  }

  /** Verifies the finished entry: the whole recorded size, and its CRC. */
  finish(): void {
    const { name, uncompressedSize, crc32 } = this.#expected;
    if (this.#written !== uncompressedSize) {
      throw new Error(
        `Corrupt zip: ${name} is ${this.#written} bytes, but its directory records ${uncompressedSize}.`,
      );
    }
    const actual = crc32Final(this.#crc).toString(16).padStart(8, '0');
    if (actual !== crc32.toLowerCase()) {
      throw new Error(
        `Corrupt zip: ${name} failed its CRC check (expected ${crc32}, got ${actual}).`,
      );
    }
  }
}
