/**
 * The byte layout of a ZIP archive (PKWARE APPNOTE 4.3), as pure encoders.
 *
 * The streaming writer in `electron/zip` owns the plumbing — reading files,
 * deflating, driving the output stream — but every *record* it emits is built
 * here, where it can be unit-tested byte for byte rather than only observed
 * through a finished archive. That split matters most for the fiddly parts: the
 * ZIP64 promotion rules and the data-descriptor form, which are exactly the
 * things a from-scratch writer gets subtly wrong.
 *
 * Two design choices shape the records:
 *
 * - **Data descriptors.** The writer never has a whole file in memory and cannot
 *   know a deflate stream's compressed size or CRC before writing it, so each
 *   entry's sizes and CRC follow the data in a descriptor (general-purpose flag
 *   bit 3), and the local header carries zeroes. The central directory — written
 *   at the end, when everything is known — is the authoritative copy.
 * - **Conditional ZIP64.** A full console set easily exceeds 4 GiB, so offsets
 *   and sizes must be allowed past the 32-bit limit. Rather than always pay the
 *   ZIP64 overhead (which trips a few old extractors), a field is promoted to
 *   64-bit only when it overflows, exactly as the spec intends.
 */

const encoder = new TextEncoder();

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

/** 0xffffffff / 0xffff — the sentinels that mean "the real value is in a ZIP64 field". */
export const MAX_UINT32 = 0xffffffff;
export const MAX_UINT16 = 0xffff;

const LOCAL_FILE_SIG = 0x04034b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_FILE_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIR_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;

/** Data descriptor present (bit 3) + UTF-8 file names (bit 11). */
const FLAGS = 0x0008 | 0x0800;
const VERSION_BASELINE = 20;
const VERSION_ZIP64 = 45;
/** Version-made-by: host 0 (MS-DOS/FAT, the portable choice), needing ZIP64. */
const VERSION_MADE_BY = VERSION_ZIP64;

/** A growable little-endian byte builder — every field a ZIP record needs. */
class ByteBuilder {
  #bytes = new Uint8Array(64);
  #length = 0;

  #ensure(extra: number): void {
    if (this.#length + extra <= this.#bytes.length) {
      return;
    }
    let capacity = this.#bytes.length * 2;
    while (capacity < this.#length + extra) {
      capacity *= 2;
    }
    const grown = new Uint8Array(capacity);
    grown.set(this.#bytes.subarray(0, this.#length));
    this.#bytes = grown;
  }

  u16(value: number): this {
    this.#ensure(2);
    this.#bytes[this.#length++] = value & 0xff;
    this.#bytes[this.#length++] = (value >>> 8) & 0xff;
    return this;
  }

  u32(value: number): this {
    this.#ensure(4);
    // `>>> 0` first so a value above 2^31 is written as the unsigned bytes it is.
    const unsigned = value >>> 0;
    this.#bytes[this.#length++] = unsigned & 0xff;
    this.#bytes[this.#length++] = (unsigned >>> 8) & 0xff;
    this.#bytes[this.#length++] = (unsigned >>> 16) & 0xff;
    this.#bytes[this.#length++] = (unsigned >>> 24) & 0xff;
    return this;
  }

  /** 64-bit little-endian, via BigInt so values past 2^53 stay exact. */
  u64(value: number): this {
    this.#ensure(8);
    let remaining = BigInt(value);
    for (let byte = 0; byte < 8; byte++) {
      this.#bytes[this.#length++] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
    return this;
  }

  bytes(data: Uint8Array): this {
    this.#ensure(data.length);
    this.#bytes.set(data, this.#length);
    this.#length += data.length;
    return this;
  }

  build(): Uint8Array {
    return this.#bytes.slice(0, this.#length);
  }
}

/** DOS date/time components packed the way a ZIP header wants them. */
export interface DosDateTime {
  readonly time: number;
  readonly date: number;
}

/**
 * Converts an mtime to the DOS date/time a ZIP header stores (two-second
 * resolution, epoch 1980). UTC, so an export is byte-identical wherever it runs;
 * the timestamp is cosmetic, and determinism is worth more than the local hour.
 * Anything before 1980 or after 2107 — or an unparseable time — clamps to the
 * 1980-01-01 floor the format cannot represent below.
 */
export function dosDateTime(mtimeMs: number): DosDateTime {
  if (!Number.isFinite(mtimeMs)) {
    return { time: 0, date: (1 << 5) | 1 };
  }
  const at = new Date(mtimeMs);
  const year = at.getUTCFullYear();
  if (year < 1980) {
    return { time: 0, date: (1 << 5) | 1 };
  }
  if (year > 2107) {
    return { time: (23 << 11) | (59 << 5) | 29, date: (127 << 9) | (12 << 5) | 31 };
  }
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
  const date = ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  return { time, date };
}

/** What the local file header needs — known before the data is streamed. */
export interface LocalHeaderInput {
  readonly name: string;
  readonly dos: DosDateTime;
  /** The uncompressed size, known from a `stat`; decides ZIP64 for this entry. */
  readonly uncompressedSize: number;
  /** STORE for an empty file, DEFLATE otherwise. */
  readonly method: number;
}

/**
 * Room for what deflate adds to data it cannot shrink: a few bytes per block, so
 * just over a megabyte at 4 GiB. An entry this close to the limit could pass it
 * once compressed, and its size would be cut off.
 */
const DEFLATE_MARGIN = 16 * 1024 * 1024;

/** True when an entry's size, or what it may compress to, forces its records to 64-bit fields. */
export function entryNeedsZip64(uncompressedSize: number): boolean {
  return uncompressedSize >= MAX_UINT32 - DEFLATE_MARGIN;
}

/**
 * The local file header (§4.3.7). Sizes and CRC are left for the trailing data
 * descriptor, so they are zero here — or the ZIP64 sentinel, with the known
 * uncompressed size carried in a ZIP64 extra, when the entry is over 4 GiB.
 */
export function localFileHeader(input: LocalHeaderInput): Uint8Array {
  const name = encoder.encode(input.name);
  const zip64 = entryNeedsZip64(input.uncompressedSize);
  const extra = zip64 ? localZip64Extra(input.uncompressedSize) : new Uint8Array(0);

  return new ByteBuilder()
    .u32(LOCAL_FILE_SIG)
    .u16(zip64 ? VERSION_ZIP64 : VERSION_BASELINE)
    .u16(FLAGS)
    .u16(input.method)
    .u16(input.dos.time)
    .u16(input.dos.date)
    .u32(0) // crc32 — in the data descriptor
    .u32(zip64 ? MAX_UINT32 : 0) // compressed size — in the data descriptor
    .u32(zip64 ? MAX_UINT32 : 0) // uncompressed size — in the data descriptor
    .u16(name.length)
    .u16(extra.length)
    .bytes(name)
    .bytes(extra)
    .build();
}

/** The ZIP64 extra for a local header: the two size slots, sizes yet unknown. */
function localZip64Extra(uncompressedSize: number): Uint8Array {
  return new ByteBuilder()
    .u16(ZIP64_EXTRA_ID)
    .u16(16)
    .u64(uncompressedSize)
    .u64(0) // compressed size is not known until the deflate stream ends
    .build();
}

/** The sizes and CRC that follow an entry's data, once the stream has ended. */
export interface DataDescriptorInput {
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  /** Must match the local header's ZIP64 decision — 8-byte sizes when true. */
  readonly zip64: boolean;
}

/** The data descriptor (§4.3.9), with the signature extractors scan for. */
export function dataDescriptor(input: DataDescriptorInput): Uint8Array {
  const builder = new ByteBuilder().u32(DATA_DESCRIPTOR_SIG).u32(input.crc32);
  if (input.zip64) {
    builder.u64(input.compressedSize).u64(input.uncompressedSize);
  } else {
    builder.u32(input.compressedSize).u32(input.uncompressedSize);
  }
  return builder.build();
}

/** Everything the central directory records about a finished entry. */
export interface CentralEntry {
  readonly name: string;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly dos: DosDateTime;
  readonly method: number;
}

/**
 * A central directory file header (§4.3.12) — the authoritative record. Any of
 * the two sizes or the local-header offset that overflows 32 bits is promoted
 * into a ZIP64 extra, in the fixed order the spec mandates, with the base field
 * set to the 0xffffffff sentinel.
 */
export function centralDirectoryHeader(entry: CentralEntry): Uint8Array {
  const name = encoder.encode(entry.name);
  const promoteUncompressed = entry.uncompressedSize >= MAX_UINT32;
  const promoteCompressed = entry.compressedSize >= MAX_UINT32;
  const promoteOffset = entry.localHeaderOffset >= MAX_UINT32;
  const zip64 = promoteUncompressed || promoteCompressed || promoteOffset;

  const extraBody = new ByteBuilder();
  if (promoteUncompressed) {
    extraBody.u64(entry.uncompressedSize);
  }
  if (promoteCompressed) {
    extraBody.u64(entry.compressedSize);
  }
  if (promoteOffset) {
    extraBody.u64(entry.localHeaderOffset);
  }
  const promoted = extraBody.build();
  const extra = zip64
    ? new ByteBuilder().u16(ZIP64_EXTRA_ID).u16(promoted.length).bytes(promoted).build()
    : new Uint8Array(0);

  return new ByteBuilder()
    .u32(CENTRAL_FILE_SIG)
    .u16(VERSION_MADE_BY)
    .u16(zip64 ? VERSION_ZIP64 : VERSION_BASELINE)
    .u16(FLAGS)
    .u16(entry.method)
    .u16(entry.dos.time)
    .u16(entry.dos.date)
    .u32(entry.crc32)
    .u32(promoteCompressed ? MAX_UINT32 : entry.compressedSize)
    .u32(promoteUncompressed ? MAX_UINT32 : entry.uncompressedSize)
    .u16(name.length)
    .u16(extra.length)
    .u16(0) // comment length
    .u16(0) // disk number start
    .u16(0) // internal attributes
    .u32(0) // external attributes
    .u32(promoteOffset ? MAX_UINT32 : entry.localHeaderOffset)
    .bytes(name)
    .bytes(extra)
    .build();
}

/** The totals the end-of-directory records describe. */
export interface EndOfCentralDirectoryInput {
  readonly entryCount: number;
  readonly centralDirectorySize: number;
  readonly centralDirectoryOffset: number;
}

/**
 * The archive's closing records (§4.3.14–4.3.16). When the entry count, the
 * directory size, or its offset overflows the classic 22-byte record, a ZIP64
 * end-of-central-directory record and its locator are emitted first, and the
 * classic record carries the 0xffff/0xffffffff sentinels that point at them.
 */
export function endOfCentralDirectory(input: EndOfCentralDirectoryInput): Uint8Array {
  const { entryCount, centralDirectorySize, centralDirectoryOffset } = input;
  const needsZip64 =
    entryCount >= MAX_UINT16 ||
    centralDirectorySize >= MAX_UINT32 ||
    centralDirectoryOffset >= MAX_UINT32;

  const builder = new ByteBuilder();
  if (needsZip64) {
    // The ZIP64 EOCD sits right after the central directory; the locator points
    // at it, and the classic record below points at the locator's neighbourhood.
    const zip64Offset = centralDirectoryOffset + centralDirectorySize;
    builder
      .u32(ZIP64_END_OF_CENTRAL_DIR_SIG)
      .u64(44) // size of the remainder of this record
      .u16(VERSION_MADE_BY)
      .u16(VERSION_ZIP64)
      .u32(0) // this disk
      .u32(0) // disk with the central directory
      .u64(entryCount)
      .u64(entryCount)
      .u64(centralDirectorySize)
      .u64(centralDirectoryOffset)
      .u32(ZIP64_LOCATOR_SIG)
      .u32(0) // disk with the ZIP64 EOCD
      .u64(zip64Offset)
      .u32(1); // total number of disks
  }

  return builder
    .u32(END_OF_CENTRAL_DIR_SIG)
    .u16(0) // this disk
    .u16(0) // disk with the central directory
    .u16(Math.min(entryCount, MAX_UINT16))
    .u16(Math.min(entryCount, MAX_UINT16))
    .u32(Math.min(centralDirectorySize, MAX_UINT32))
    .u32(Math.min(centralDirectoryOffset, MAX_UINT32))
    .u16(0) // comment length
    .build();
}
