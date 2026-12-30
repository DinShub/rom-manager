import {
  MAX_UINT32,
  ZIP_METHOD_DEFLATE,
  centralDirectoryHeader,
  dataDescriptor,
  dosDateTime,
  endOfCentralDirectory,
  entryNeedsZip64,
  localFileHeader,
} from './zip-format';

const view = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

describe('dosDateTime', () => {
  it('packs a real timestamp into DOS date and time fields (UTC)', () => {
    // 2021-08-01T13:30:20Z
    const { time, date } = dosDateTime(Date.UTC(2021, 7, 1, 13, 30, 20));
    expect((date >>> 9) + 1980).toBe(2021);
    expect((date >>> 5) & 0x0f).toBe(8);
    expect(date & 0x1f).toBe(1);
    expect(time >>> 11).toBe(13);
    expect((time >>> 5) & 0x3f).toBe(30);
    expect((time & 0x1f) * 2).toBe(20);
  });

  it('clamps anything before 1980 to the format floor', () => {
    expect(dosDateTime(0)).toEqual({ time: 0, date: (1 << 5) | 1 });
    expect(dosDateTime(Number.NaN)).toEqual({ time: 0, date: (1 << 5) | 1 });
  });
});

describe('localFileHeader', () => {
  it('writes the signature, the data-descriptor flag, and zeroed sizes', () => {
    const header = localFileHeader({
      name: 'Roms/gba/Game.gba',
      dos: dosDateTime(Date.UTC(2021, 0, 1)),
      uncompressedSize: 2048,
      method: ZIP_METHOD_DEFLATE,
    });
    const dv = view(header);

    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    expect(dv.getUint16(4, true)).toBe(20); // baseline version, not ZIP64
    expect(dv.getUint16(6, true) & 0x0008).toBe(0x0008); // data descriptor flag
    expect(dv.getUint16(6, true) & 0x0800).toBe(0x0800); // UTF-8 name flag
    expect(dv.getUint16(8, true)).toBe(ZIP_METHOD_DEFLATE);
    expect(dv.getUint32(14, true)).toBe(0); // crc — deferred
    expect(dv.getUint32(18, true)).toBe(0); // compressed size — deferred
    expect(dv.getUint32(22, true)).toBe(0); // uncompressed size — deferred

    const nameLength = dv.getUint16(26, true);
    const extraLength = dv.getUint16(28, true);
    expect(extraLength).toBe(0);
    expect(new TextDecoder().decode(header.subarray(30, 30 + nameLength))).toBe(
      'Roms/gba/Game.gba',
    );
  });

  it('promotes an over-4-GiB entry to a ZIP64 local header', () => {
    const header = localFileHeader({
      name: 'Roms/ps3/Big.iso',
      dos: dosDateTime(Date.UTC(2021, 0, 1)),
      uncompressedSize: 5_000_000_000,
      method: ZIP_METHOD_DEFLATE,
    });
    const dv = view(header);

    expect(dv.getUint16(4, true)).toBe(45); // ZIP64 version needed
    expect(dv.getUint32(18, true)).toBe(MAX_UINT32); // sentinel — see extra
    expect(dv.getUint32(22, true)).toBe(MAX_UINT32);

    const nameLength = dv.getUint16(26, true);
    const extraStart = 30 + nameLength;
    expect(dv.getUint16(extraStart, true)).toBe(0x0001); // ZIP64 extra id
    expect(dv.getUint16(extraStart + 2, true)).toBe(16);
    // The known uncompressed size rides along; the compressed size is still open.
    expect(Number(dv.getBigUint64(extraStart + 4, true))).toBe(5_000_000_000);
    expect(Number(dv.getBigUint64(extraStart + 12, true))).toBe(0);
  });

  it('flags entries that need ZIP64 by size', () => {
    expect(entryNeedsZip64(10)).toBe(false);
    expect(entryNeedsZip64(MAX_UINT32)).toBe(true);
    // Incompressible data grows a little, past the 32-bit field.
    expect(entryNeedsZip64(MAX_UINT32 - 1000)).toBe(true);
  });
});

describe('dataDescriptor', () => {
  it('writes crc and 32-bit sizes for a small entry', () => {
    const dd = dataDescriptor({
      crc32: 0xcbf43926,
      compressedSize: 500,
      uncompressedSize: 2048,
      zip64: false,
    });
    const dv = view(dd);
    expect(dv.getUint32(0, true)).toBe(0x08074b50);
    expect(dv.getUint32(4, true)).toBe(0xcbf43926);
    expect(dv.getUint32(8, true)).toBe(500);
    expect(dv.getUint32(12, true)).toBe(2048);
    expect(dd.length).toBe(16);
  });

  it('writes 64-bit sizes for a ZIP64 entry', () => {
    const dd = dataDescriptor({
      crc32: 1,
      compressedSize: 5_000_000_000,
      uncompressedSize: 5_000_000_100,
      zip64: true,
    });
    const dv = view(dd);
    expect(Number(dv.getBigUint64(8, true))).toBe(5_000_000_000);
    expect(Number(dv.getBigUint64(16, true))).toBe(5_000_000_100);
    expect(dd.length).toBe(24);
  });
});

describe('centralDirectoryHeader', () => {
  it('records the finished entry with real sizes and offset', () => {
    const header = centralDirectoryHeader({
      name: 'Roms/gba/Game.gba',
      crc32: 0xcbf43926,
      compressedSize: 500,
      uncompressedSize: 2048,
      localHeaderOffset: 0,
      dos: dosDateTime(Date.UTC(2021, 0, 1)),
      method: ZIP_METHOD_DEFLATE,
    });
    const dv = view(header);
    expect(dv.getUint32(0, true)).toBe(0x02014b50);
    expect(dv.getUint16(6, true)).toBe(20); // no ZIP64 needed
    expect(dv.getUint32(16, true)).toBe(0xcbf43926);
    expect(dv.getUint32(20, true)).toBe(500);
    expect(dv.getUint32(24, true)).toBe(2048);
    expect(dv.getUint32(42, true)).toBe(0); // local header offset
    expect(dv.getUint16(30, true)).toBe(0); // no extra field
  });

  it('promotes an over-4-GiB offset into a ZIP64 extra', () => {
    const header = centralDirectoryHeader({
      name: 'a',
      crc32: 1,
      compressedSize: 100,
      uncompressedSize: 100,
      localHeaderOffset: 5_000_000_000,
      dos: dosDateTime(Date.UTC(2021, 0, 1)),
      method: ZIP_METHOD_DEFLATE,
    });
    const dv = view(header);
    expect(dv.getUint16(6, true)).toBe(45); // ZIP64 version needed
    expect(dv.getUint32(42, true)).toBe(MAX_UINT32); // offset sentinel
    const nameLength = dv.getUint16(28, true);
    const extraStart = 46 + nameLength;
    expect(dv.getUint16(extraStart, true)).toBe(0x0001);
    // Only the offset overflowed, so the extra holds exactly one 8-byte field.
    expect(dv.getUint16(extraStart + 2, true)).toBe(8);
    expect(Number(dv.getBigUint64(extraStart + 4, true))).toBe(5_000_000_000);
  });
});

describe('endOfCentralDirectory', () => {
  it('writes the classic 22-byte record for a small archive', () => {
    const eocd = endOfCentralDirectory({
      entryCount: 3,
      centralDirectorySize: 200,
      centralDirectoryOffset: 1000,
    });
    expect(eocd.length).toBe(22);
    const dv = view(eocd);
    expect(dv.getUint32(0, true)).toBe(0x06054b50);
    expect(dv.getUint16(8, true)).toBe(3);
    expect(dv.getUint16(10, true)).toBe(3);
    expect(dv.getUint32(12, true)).toBe(200);
    expect(dv.getUint32(16, true)).toBe(1000);
  });

  it('prepends ZIP64 records when the offset overflows 32 bits', () => {
    const eocd = endOfCentralDirectory({
      entryCount: 2,
      centralDirectorySize: 200,
      centralDirectoryOffset: 5_000_000_000,
    });
    const dv = view(eocd);
    // ZIP64 EOCD (56) + locator (20) + classic EOCD (22).
    expect(eocd.length).toBe(56 + 20 + 22);
    expect(dv.getUint32(0, true)).toBe(0x06064b50);
    expect(Number(dv.getBigUint64(24, true))).toBe(2); // entries on this disk
    expect(Number(dv.getBigUint64(48, true))).toBe(5_000_000_000); // cd offset
    expect(dv.getUint32(56, true)).toBe(0x07064b50); // locator signature
    // The classic record at the tail carries the offset sentinel.
    const classic = eocd.subarray(56 + 20);
    expect(view(classic).getUint32(16, true)).toBe(MAX_UINT32);
  });

  it('prepends ZIP64 records when the entry count overflows 16 bits', () => {
    const eocd = endOfCentralDirectory({
      entryCount: 70_000,
      centralDirectorySize: 200,
      centralDirectoryOffset: 1000,
    });
    expect(view(eocd).getUint32(0, true)).toBe(0x06064b50);
    const classic = eocd.subarray(56 + 20);
    expect(view(classic).getUint16(10, true)).toBe(0xffff); // entry-count sentinel
  });
});
