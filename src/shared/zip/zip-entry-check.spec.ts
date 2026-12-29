import { crc32Hex } from './crc32';
import { ZipEntryCheck, zipEntryDataOffset, zipEntryRefusal } from './zip-entry-check';
import { ZIP_METHOD_DEFLATE, ZIP_METHOD_STORE, dosDateTime, localFileHeader } from './zip-format';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('checking a zip entry while it is extracted (review 2026-12, H7)', () => {
  const rom = bytes('THE WHOLE ROM, EVERY BYTE OF IT');
  const expected = { name: 'Game.iso', crc32: crc32Hex(rom), uncompressedSize: rom.length };

  describe('ZipEntryCheck', () => {
    it('accepts the exact bytes the directory recorded, however they are chunked', () => {
      const check = new ZipEntryCheck(expected);
      check.update(rom.subarray(0, 5));
      check.update(rom.subarray(5, 6));
      check.update(rom.subarray(6));
      expect(() => check.finish()).not.toThrow();
      expect(check.written).toBe(rom.length);
    });

    it('stops at the first byte past the recorded size — the zip-bomb guard', () => {
      const check = new ZipEntryCheck({ ...expected, uncompressedSize: 10 });
      check.update(rom.subarray(0, 10));
      // Exactly at the limit is fine; one more byte is refused *before* it is
      // counted, so the caller never writes it.
      expect(() => check.update(rom.subarray(10, 11))).toThrow(/inflates past the 10 bytes/);
      expect(check.written).toBe(10);
    });

    it('refuses an entry that ends short of its recorded size', () => {
      const check = new ZipEntryCheck(expected);
      check.update(rom.subarray(0, rom.length - 1));
      expect(() => check.finish()).toThrow(/is \d+ bytes, but its directory records/);
    });

    it('refuses bytes whose CRC does not match the directory', () => {
      const corrupt = rom.slice();
      corrupt[3] = corrupt[3]! ^ 0x01; // one flipped bit, same length
      const check = new ZipEntryCheck(expected);
      check.update(corrupt);
      expect(() => check.finish()).toThrow(/failed its CRC check/);
    });

    it('accepts an empty entry whose CRC is zero', () => {
      const check = new ZipEntryCheck({
        name: 'empty.txt',
        crc32: '00000000',
        uncompressedSize: 0,
      });
      expect(() => check.finish()).not.toThrow();
    });

    it('compares the CRC case-insensitively', () => {
      const check = new ZipEntryCheck({ ...expected, crc32: expected.crc32.toUpperCase() });
      check.update(rom);
      expect(() => check.finish()).not.toThrow();
    });
  });

  describe('zipEntryDataOffset', () => {
    it('starts the data after the local header’s own name and extra', () => {
      const header = localFileHeader({
        name: 'Disc 1.bin',
        dos: dosDateTime(0),
        uncompressedSize: 5_000_000_000, // ZIP64 → a 20-byte extra in the local header
        method: ZIP_METHOD_DEFLATE,
      });
      // 30 fixed + 10 name + 20 extra, from wherever the header sits.
      expect(zipEntryDataOffset(1000, header, 'Disc 1.bin')).toBe(1000 + 30 + 10 + 20);
    });

    it('refuses a header without the local-file signature', () => {
      expect(() => zipEntryDataOffset(0, new Uint8Array(30), 'x.bin')).toThrow(/bad local header/);
    });

    it('refuses a header cut off before its fixed 30 bytes', () => {
      expect(() => zipEntryDataOffset(0, new Uint8Array(12), 'x.bin')).toThrow(/cut off/);
    });
  });

  describe('zipEntryRefusal', () => {
    it('lets STORE and DEFLATE through', () => {
      expect(
        zipEntryRefusal({ name: 'a', method: ZIP_METHOD_STORE, encrypted: false }),
      ).toBeUndefined();
      expect(
        zipEntryRefusal({ name: 'a', method: ZIP_METHOD_DEFLATE, encrypted: false }),
      ).toBeUndefined();
    });

    it('refuses a password-protected entry rather than writing ciphertext', () => {
      expect(
        zipEntryRefusal({ name: 'a.iso', method: ZIP_METHOD_DEFLATE, encrypted: true }),
      ).toMatch(/password-protected/);
    });

    it('refuses a method it cannot read', () => {
      expect(zipEntryRefusal({ name: 'a.iso', method: 14, encrypted: false })).toMatch(/method 14/);
    });
  });
});
