import {
  interpretSevenZipList,
  isSevenZipPasswordError,
  parseSevenZipListing,
} from './archive-listing';

/** A realistic `7z l -slt` capture: an archive header block, then two entries. */
const SEVEN_ZIP_OUTPUT = `
7-Zip 24.09 (x64) : Copyright (c) 1999-2024 Igor Pavlov

Listing archive: game.7z

--
Path = game.7z
Type = 7z
Physical Size = 400500
Method = LZMA2

----------
Path = disc\\Super Mario World (USA).sfc
Size = 524288
Packed Size = 400000
Modified = 2020-01-01 00:00:00
Attributes = A
CRC = ABCD1234
Encrypted = -
Method = LZMA2
Block = 0

Path = readme.txt
Size = 42
Packed Size = 30
Attributes = A
CRC = 0000000A
Encrypted = -
Method = LZMA2
Block = 0
`;

describe('parseSevenZipListing (task 14.1)', () => {
  it('reads each member past the archive-header block', () => {
    const listing = parseSevenZipListing(SEVEN_ZIP_OUTPUT);
    // The `game.7z` header entry (before the dashes) is not a member.
    expect(listing.entries).toHaveLength(2);
    expect(listing.entries.map((entry) => entry.name)).toEqual([
      'disc/Super Mario World (USA).sfc',
      'readme.txt',
    ]);
  });

  it('normalises backslashes, sizes, and CRCs', () => {
    const [rom] = parseSevenZipListing(SEVEN_ZIP_OUTPUT).entries;
    expect(rom).toMatchObject({
      name: 'disc/Super Mario World (USA).sfc',
      size: 524288,
      crc32: 'abcd1234',
      isDirectory: false,
      encrypted: false,
    });
  });

  it('left-pads a short CRC to eight hex chars', () => {
    const readme = parseSevenZipListing(SEVEN_ZIP_OUTPUT).entries[1];
    expect(readme?.crc32).toBe('0000000a');
  });

  it('marks a directory entry by its Folder flag', () => {
    const listing = parseSevenZipListing(
      `----------\nPath = sub\nFolder = +\nSize = 0\n\nPath = sub/rom.nes\nSize = 40960\nCRC = 11223344\n`,
    );
    expect(listing.entries[0]).toMatchObject({ name: 'sub', isDirectory: true });
    expect(listing.entries[1]).toMatchObject({ name: 'sub/rom.nes', isDirectory: false });
  });

  it('marks a link, from its target or its Unix mode', () => {
    const { entries } = parseSevenZipListing(
      `----------\nPath = a.gba\nSize = 9\nAttributes = A_ lrwxrwxrwx\n\nPath = b.gba\nSize = 9\nSymbolic Link = C:/x\n\nPath = c.gba\nSize = 9\nAttributes = A_ -rw-r--r--\n`,
    );
    expect(entries.map((entry) => entry.isLink)).toEqual([true, true, undefined]);
  });

  it('flags an encrypted member and the whole listing', () => {
    const listing = parseSevenZipListing(
      `----------\nPath = secret.gba\nSize = 100\nCRC = DEADBEEF\nEncrypted = +\n`,
    );
    expect(listing.encrypted).toBe(true);
    expect(listing.entries[0]?.encrypted).toBe(true);
  });

  it('returns nothing for output without an entry section', () => {
    expect(parseSevenZipListing('not a listing at all').entries).toEqual([]);
    expect(parseSevenZipListing('').entries).toEqual([]);
  });
});

describe('interpretSevenZipList — a locked archive is encrypted, not an error (M24)', () => {
  // Captured from the bundled 7-Zip 26.02: `7z l -slt -p hdr.7z` on an archive
  // made with `-mhe=on`, so even its file names are encrypted. Exit code 2.
  const HEADER_ENCRYPTED_STDERR =
    'ERROR: hdr.7z : Cannot open encrypted archive. Wrong password?\r\n\r\nERRORS:\r\nHeaders Error';

  it('reports a header-encrypted archive as encrypted, with no members', () => {
    expect(interpretSevenZipList(2, '', HEADER_ENCRYPTED_STDERR)).toEqual({
      entries: [],
      encrypted: true,
    });
  });

  it('parses a clean listing as before', () => {
    const listing = interpretSevenZipList(0, SEVEN_ZIP_OUTPUT, '');
    expect(listing?.entries).toHaveLength(2);
    expect(listing?.encrypted).toBe(false);
  });

  it('leaves any other failure to the caller to raise', () => {
    expect(
      interpretSevenZipList(2, '', 'ERROR: x.7z : Can not open the file as archive'),
    ).toBeUndefined();
    expect(interpretSevenZipList(null, '', '')).toBeUndefined();
  });

  it('recognises both of 7-Zip’s password failures', () => {
    expect(isSevenZipPasswordError(HEADER_ENCRYPTED_STDERR)).toBe(true);
    expect(
      isSevenZipPasswordError('ERROR: Data Error in encrypted file. Wrong password? : game.bin'),
    ).toBe(true);
    expect(isSevenZipPasswordError('ERROR: There is not enough space on the disk')).toBe(false);
  });
});
