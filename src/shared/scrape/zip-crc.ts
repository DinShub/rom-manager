/**
 * Reading a ROM's CRC-32 out of a ZIP without decompressing it (task 7.8, §7.2).
 *
 * ScreenScraper matches a `.zip` by the CRC of the ROM inside it, and that CRC
 * is already recorded — authoritatively — in the archive's central directory.
 * So there is no need to inflate anything: read the End Of Central Directory
 * record at the tail, seek to the central directory, and read each entry's CRC
 * straight out of it. This is what ES-DE and Skraper do, and it turns hashing a
 * multi-hundred-megabyte compressed ISO into reading a few kilobytes.
 *
 * Pure over a small random-access {@link ByteReader} port, so it is tested
 * against archives built by the project's own ZIP writer (`src/shared/zip`) — a
 * true round trip — and only the file-backed reader needs the Electron side.
 */

/** Just enough of a file to read its ZIP structure without loading the whole thing. */
export interface ByteReader {
  readonly size: number;
  /** Bytes `[offset, offset+length)`; may return fewer at end-of-file. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface ZipEntry {
  readonly name: string;
  /** CRC-32 as eight lower-case hex chars — the key ScreenScraper matches (§7.2). */
  readonly crc32: string;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly method: number;
  /** True when the general-purpose bit flag marks the entry password-protected (task 14.1). */
  readonly encrypted: boolean;
  /**
   * Byte offset of this entry's local file header (task 13.4's in-process zip
   * extraction reads the compressed bytes from just after it). An offset past
   * 4 GiB is resolved from the ZIP64 extra, so an entry deep inside a large ROM
   * archive is read from where it really is.
   */
  readonly localHeaderOffset: number;
}

const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_END_OF_CENTRAL_DIR_SIG = 0x06064b50;
const CENTRAL_FILE_SIG = 0x02014b50;
const ZIP64_EXTRA_ID = 0x0001;
const MAX_UINT32 = 0xffffffff;
const MAX_UINT16 = 0xffff;
const EOCD_MIN_SIZE = 22;
/** The comment after the EOCD is a u16 length, so the record is within this window. */
const EOCD_SEARCH_WINDOW = EOCD_MIN_SIZE + MAX_UINT16;
/**
 * The most central directory this will read into memory: about half a million
 * entries, far past any ROM archive, and far short of the gigabytes a crafted
 * record can claim.
 */
const MAX_CENTRAL_DIR_SIZE = 64 * 1024 * 1024;

/** A file that is too small to hold even an empty archive is not a ZIP. */
export function looksLikeZip(size: number): boolean {
  return size >= EOCD_MIN_SIZE;
}

/**
 * Every entry in the archive's central directory (task 7.8). Throws only if the
 * bytes are not a ZIP at all — a caller hashing a `.zip` treats that as "fall
 * back to hashing the file itself".
 */
export async function readZipCentralDirectory(reader: ByteReader): Promise<ZipEntry[]> {
  const directory = await locateCentralDirectory(reader);
  const bytes = await reader.read(directory.offset, directory.size);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();

  const entries: ZipEntry[] = [];
  let cursor = 0;
  while (cursor + 46 <= bytes.length && view.getUint32(cursor, true) === CENTRAL_FILE_SIG) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const crc = view.getUint32(cursor + 16, true) >>> 0;
    let compressedSize = view.getUint32(cursor + 20, true) >>> 0;
    let uncompressedSize = view.getUint32(cursor + 24, true) >>> 0;
    const method = view.getUint16(cursor + 10, true);
    const flags = view.getUint16(cursor + 8, true);
    let localHeaderOffset = view.getUint32(cursor + 42, true) >>> 0;
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));

    // Values over 4 GiB live in a ZIP64 extra. Its fields are **conditional**
    // (APPNOTE 4.5.3): only those whose header field holds the 0xffffffff
    // sentinel are present, always in the order uncompressed size, compressed
    // size, local-header offset — so where each one sits depends on which of
    // the earlier ones were promoted. An entry past the 4 GiB mark of a big
    // archive promotes only its offset, which is then the extra's first field.
    const promoted = {
      uncompressed: uncompressedSize === MAX_UINT32,
      compressed: compressedSize === MAX_UINT32,
      offset: localHeaderOffset === MAX_UINT32,
    };
    if (promoted.uncompressed || promoted.compressed || promoted.offset) {
      const extra = readZip64Extra(view, cursor + 46 + nameLength, extraLength, promoted);
      uncompressedSize = extra.uncompressedSize ?? uncompressedSize;
      compressedSize = extra.compressedSize ?? compressedSize;
      localHeaderOffset = extra.localHeaderOffset ?? localHeaderOffset;
    }

    entries.push({
      name,
      crc32: crc.toString(16).padStart(8, '0'),
      compressedSize,
      uncompressedSize,
      method,
      encrypted: (flags & 0x0001) !== 0,
      localHeaderOffset,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * The CRC of the ROM inside a `.zip` (§7.2): the single contained file, or —
 * when several are present — the largest, which for a ROM archive is the game.
 * `undefined` when the archive holds no file entry.
 */
export async function readInnerRomCrc(
  reader: ByteReader,
): Promise<{ name: string; crc32: string; size: number } | undefined> {
  const files = (await readZipCentralDirectory(reader)).filter(
    (entry) => !entry.name.endsWith('/'),
  );
  if (files.length === 0) {
    return undefined;
  }
  const rom = files.reduce((largest, entry) =>
    entry.uncompressedSize > largest.uncompressedSize ? entry : largest,
  );
  return { name: rom.name, crc32: rom.crc32, size: rom.uncompressedSize };
}

interface CentralDirectoryLocation {
  readonly offset: number;
  readonly size: number;
}

/** Reads the EOCD (and a ZIP64 EOCD when present) to find the central directory. */
async function locateCentralDirectory(reader: ByteReader): Promise<CentralDirectoryLocation> {
  if (!looksLikeZip(reader.size)) {
    throw new Error('File is too small to be a ZIP archive.');
  }
  const tailLength = Math.min(reader.size, EOCD_SEARCH_WINDOW);
  const tail = await reader.read(reader.size - tailLength, tailLength);
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  const eocd = findEocd(tail, tailView);
  if (eocd === undefined) {
    throw new Error('No end-of-central-directory record found; not a ZIP archive.');
  }

  const entries = tailView.getUint16(eocd + 10, true);
  let size = tailView.getUint32(eocd + 12, true) >>> 0;
  let offset = tailView.getUint32(eocd + 16, true) >>> 0;

  // A sentinel in any of these means the real value is in the ZIP64 EOCD, which
  // the 20-byte locator immediately before the EOCD points at.
  if (entries === MAX_UINT16 || size === MAX_UINT32 || offset === MAX_UINT32) {
    const zip64 = await readZip64Eocd(reader, tailView, eocd);
    if (zip64 !== undefined) {
      size = zip64.size;
      offset = zip64.offset;
    }
  }

  if (offset + size > reader.size) {
    throw new Error('Corrupt zip: its central directory runs past the end of the file.');
  }
  if (size > MAX_CENTRAL_DIR_SIZE) {
    throw new Error(`The zip's central directory is ${size} bytes, which is more than is read.`);
  }
  return { offset, size };
}

/** Scans the tail for the EOCD signature whose comment length is self-consistent. */
function findEocd(tail: Uint8Array, view: DataView): number | undefined {
  for (let position = tail.length - EOCD_MIN_SIZE; position >= 0; position--) {
    if (view.getUint32(position, true) !== END_OF_CENTRAL_DIR_SIG) {
      continue;
    }
    const commentLength = view.getUint16(position + 20, true);
    if (position + EOCD_MIN_SIZE + commentLength === tail.length) {
      return position;
    }
  }
  return undefined;
}

interface Zip64Directory {
  readonly size: number;
  readonly offset: number;
}

/** Follows the ZIP64 locator to the ZIP64 EOCD and reads the real totals. */
async function readZip64Eocd(
  reader: ByteReader,
  tailView: DataView,
  eocd: number,
): Promise<Zip64Directory | undefined> {
  const locator = eocd - 20;
  if (locator < 0 || tailView.getUint32(locator, true) !== ZIP64_LOCATOR_SIG) {
    return undefined;
  }
  const zip64Offset = Number(tailView.getBigUint64(locator + 8, true));
  const record = await reader.read(zip64Offset, 56);
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  if (record.length < 56 || view.getUint32(0, true) !== ZIP64_END_OF_CENTRAL_DIR_SIG) {
    return undefined;
  }
  return {
    size: Number(view.getBigUint64(40, true)),
    offset: Number(view.getBigUint64(48, true)),
  };
}

interface Zip64Values {
  uncompressedSize?: number;
  compressedSize?: number;
  localHeaderOffset?: number;
}

/**
 * Reads the promoted values from a central header's ZIP64 extra. Only the
 * fields `promoted` names are present, in the spec's fixed order, so each is
 * read from wherever the previous ones left the cursor — never a fixed offset.
 */
function readZip64Extra(
  view: DataView,
  start: number,
  length: number,
  promoted: {
    readonly uncompressed: boolean;
    readonly compressed: boolean;
    readonly offset: boolean;
  },
): Zip64Values {
  let cursor = start;
  const end = Math.min(start + length, view.byteLength);
  while (cursor + 4 <= end) {
    const id = view.getUint16(cursor, true);
    const size = view.getUint16(cursor + 2, true);
    if (id === ZIP64_EXTRA_ID) {
      const result: Zip64Values = {};
      let field = cursor + 4;
      const fieldEnd = Math.min(field + size, end);
      const next = (): number | undefined => {
        if (field + 8 > fieldEnd) {
          return undefined;
        }
        const value = Number(view.getBigUint64(field, true));
        field += 8;
        return value;
      };
      if (promoted.uncompressed) {
        result.uncompressedSize = next();
      }
      if (promoted.compressed) {
        result.compressedSize = next();
      }
      if (promoted.offset) {
        result.localHeaderOffset = next();
      }
      return result;
    }
    cursor += 4 + size;
  }
  return {};
}
