/**
 * CRC-32 (IEEE 802.3, the polynomial ZIP and gzip use).
 *
 * Pure and Node-free so it can be unit-tested here and reused by the streaming
 * ZIP writer (`electron/zip`) — the one number every ZIP entry needs and the
 * one thing a from-scratch archive writer must get exactly right. It is also the
 * hash §7.2 matches ROMs by, so Phase 7's hashing can build on the same table.
 *
 * The API is incremental (`crc32Update` over a running value) precisely because
 * the writer never has the whole file in memory: it folds each streamed chunk in
 * as it goes. `crc32(bytes)` is the one-shot convenience for a whole buffer.
 */

/** The standard reflected CRC-32 table, built once from polynomial 0xEDB88320. */
const TABLE = buildTable();

function buildTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      // `>>> 1` keeps the shift unsigned; the mask picks the polynomial per bit.
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

/** The seed for a fresh CRC — the running value before any bytes are folded in. */
export const CRC32_INITIAL = 0xffffffff;

/**
 * Folds `chunk` into a running CRC. `crc` is the value so far (start from
 * {@link CRC32_INITIAL}); the result is still inverted — call {@link crc32Final}
 * once, at the end, to get the number that goes into the archive.
 */
export function crc32Update(crc: number, chunk: Uint8Array): number {
  let value = crc >>> 0;
  for (let index = 0; index < chunk.length; index++) {
    value = TABLE[((value ^ chunk[index]!) & 0xff)!]! ^ (value >>> 8);
  }
  return value >>> 0;
}

/** Turns a running CRC into the final 32-bit unsigned value (`~crc`). */
export function crc32Final(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

/** CRC-32 of a whole buffer, as an unsigned 32-bit number. */
export function crc32(bytes: Uint8Array): number {
  return crc32Final(crc32Update(CRC32_INITIAL, bytes));
}

/** CRC-32 as the eight-character lower-case hex string §7.2 matches ROMs by. */
export function crc32Hex(bytes: Uint8Array): string {
  return crc32(bytes).toString(16).padStart(8, '0');
}
