import { crc32, crc32Hex } from '../zip/crc32';
import {
  centralDirectoryHeader,
  dataDescriptor,
  dosDateTime,
  endOfCentralDirectory,
  localFileHeader,
  ZIP_METHOD_STORE,
} from '../zip/zip-format';
import { gamesNeedingHash, needsHash } from './hash';
import { looksLikeZip, readInnerRomCrc, readZipCentralDirectory } from './zip-crc';
import type { ByteReader } from './zip-crc';

const encoder = new TextEncoder();
const dos = dosDateTime(Date.UTC(2001, 0, 1));

/** Builds a real STORE-method ZIP with the project's own writer encoders. */
function buildZip(files: readonly { name: string; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const size = file.data.length;
    const crc = crc32(file.data);
    const local = localFileHeader({
      name: file.name,
      dos,
      uncompressedSize: size,
      method: ZIP_METHOD_STORE,
    });
    const descriptor = dataDescriptor({
      crc32: crc,
      compressedSize: size,
      uncompressedSize: size,
      zip64: false,
    });
    parts.push(local, file.data, descriptor);
    central.push(
      centralDirectoryHeader({
        name: file.name,
        crc32: crc,
        compressedSize: size,
        uncompressedSize: size,
        localHeaderOffset: offset,
        dos,
        method: ZIP_METHOD_STORE,
      }),
    );
    offset += local.length + size + descriptor.length;
  }

  const centralBytes = concat(central);
  const eocd = endOfCentralDirectory({
    entryCount: files.length,
    centralDirectorySize: centralBytes.length,
    centralDirectoryOffset: offset,
  });
  return concat([...parts, centralBytes, eocd]);
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function reader(bytes: Uint8Array): ByteReader {
  return {
    size: bytes.length,
    read: async (o, l) => bytes.subarray(o, Math.min(bytes.length, o + l)),
  };
}

describe('readZipCentralDirectory / readInnerRomCrc (task 7.8)', () => {
  it("reads a single ROM's CRC from the central directory without inflating", async () => {
    const rom = encoder.encode('GOLDEN SUN ROM CONTENTS');
    const zip = buildZip([{ name: 'Golden Sun.sfc', data: rom }]);

    const result = await readInnerRomCrc(reader(zip));
    expect(result).toEqual({ name: 'Golden Sun.sfc', crc32: crc32Hex(rom), size: rom.length });
  });

  it('picks the largest file when an archive holds several', async () => {
    const small = encoder.encode('readme');
    const big = encoder.encode('THE ACTUAL ROM, which is much larger than the readme file');
    const zip = buildZip([
      { name: 'readme.txt', data: small },
      { name: 'game.md', data: big },
    ]);

    const result = await readInnerRomCrc(reader(zip));
    expect(result?.name).toBe('game.md');
    expect(result?.crc32).toBe(crc32Hex(big));
  });

  it('enumerates every entry with its recorded crc', async () => {
    const a = encoder.encode('aaaa');
    const b = encoder.encode('bbbbbb');
    const entries = await readZipCentralDirectory(
      reader(
        buildZip([
          { name: 'a.bin', data: a },
          { name: 'b.bin', data: b },
        ]),
      ),
    );
    expect(entries.map((e) => e.name)).toEqual(['a.bin', 'b.bin']);
    expect(entries[0]?.crc32).toBe(crc32Hex(a));
    expect(entries[1]?.uncompressedSize).toBe(b.length);
  });

  describe('ZIP64 extra fields are conditional, in order (APPNOTE 4.5.3)', () => {
    /** A one-entry central directory + EOCD — the reader never needs the data. */
    function centralOnly(entry: {
      compressedSize: number;
      uncompressedSize: number;
      localHeaderOffset: number;
    }): Uint8Array {
      const header = centralDirectoryHeader({
        name: 'Big Disc.iso',
        crc32: 0x12345678,
        dos,
        method: ZIP_METHOD_STORE,
        ...entry,
      });
      const eocd = endOfCentralDirectory({
        entryCount: 1,
        centralDirectorySize: header.length,
        centralDirectoryOffset: 0,
      });
      return concat([header, eocd]);
    }

    it('resolves a local-header offset past 4 GiB when it is the only promoted field', async () => {
      const [entry] = await readZipCentralDirectory(
        reader(
          centralOnly({
            compressedSize: 1000,
            uncompressedSize: 2000,
            localHeaderOffset: 5_000_000_000,
          }),
        ),
      );
      expect(entry?.localHeaderOffset).toBe(5_000_000_000);
      expect(entry?.uncompressedSize).toBe(2000);
      expect(entry?.compressedSize).toBe(1000);
    });

    it('reads a promoted compressed size from the first slot when the uncompressed one was not promoted', async () => {
      const [entry] = await readZipCentralDirectory(
        reader(
          centralOnly({
            compressedSize: 4_300_000_000,
            uncompressedSize: 100,
            localHeaderOffset: 64,
          }),
        ),
      );
      expect(entry?.compressedSize).toBe(4_300_000_000);
      expect(entry?.uncompressedSize).toBe(100);
      expect(entry?.localHeaderOffset).toBe(64);
    });

    it('reads all three when all three are promoted', async () => {
      const [entry] = await readZipCentralDirectory(
        reader(
          centralOnly({
            compressedSize: 4_400_000_000,
            uncompressedSize: 4_500_000_000,
            localHeaderOffset: 6_000_000_000,
          }),
        ),
      );
      expect(entry?.uncompressedSize).toBe(4_500_000_000);
      expect(entry?.compressedSize).toBe(4_400_000_000);
      expect(entry?.localHeaderOffset).toBe(6_000_000_000);
    });
  });

  it('rejects a directory that claims more bytes than the file has, before reading it', async () => {
    const bytes = buildZip([{ name: 'Game.gba', data: encoder.encode('rom') }]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(bytes.length - 22 + 12, 0x7fffffff, true);
    const lengths: number[] = [];
    const inner = reader(bytes);

    await expect(
      readZipCentralDirectory({
        size: inner.size,
        read: (offset, length) => {
          lengths.push(length);
          return inner.read(offset, length);
        },
      }),
    ).rejects.toThrow('past the end');
    expect(Math.max(...lengths)).toBeLessThanOrEqual(bytes.length);
  });

  it('rejects bytes that are not a ZIP', async () => {
    expect(looksLikeZip(4)).toBe(false);
    await expect(readInnerRomCrc(reader(encoder.encode('not a zip at all')))).rejects.toThrow();
  });
});

describe('needsHash / gamesNeedingHash (task 7.9)', () => {
  it('needs a hash only until one is present', () => {
    expect(needsHash({})).toBe(true);
    expect(needsHash({ hashes: { crc32: '' } })).toBe(true);
    expect(needsHash({ hashes: { crc32: 'a1b2c3d4' } })).toBe(false);
  });

  it('narrows a scope to the unhashed games', () => {
    const games = [
      { id: 1, hashes: { crc32: 'deadbeef' } },
      { id: 2 },
      { id: 3, hashes: { crc32: '' } },
    ];
    expect(gamesNeedingHash(games).map((g) => g.id)).toEqual([2, 3]);
  });
});
