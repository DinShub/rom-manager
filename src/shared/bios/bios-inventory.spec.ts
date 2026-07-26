import {
  biosFileNeedsHash,
  identifyBiosFile,
  identifyInventory,
  parseBiosInventory,
} from './bios-inventory';
import type { BiosFile, BiosInventory } from './bios-inventory';

/** The reference PlayStation (US) BIOS — verified on disk (§10.3). */
const PSX_MD5 = '490f666e1afb15b7362b406ed1cea246';
const PSX_SIZE = 524288;

function file(name: string, size: number, md5?: string): BiosFile {
  return { path: `D:\\Emulators Stuff\\BIOS\\${name}`, size, mtimeMs: 1_700_000_000_000, ...(md5 === undefined ? {} : { md5 }) };
}

describe('identifyBiosFile (§10.4 — the four states)', () => {
  it('present: right name and right hash', () => {
    const identified = identifyBiosFile(file('scph5501.bin', PSX_SIZE, PSX_MD5));
    expect(identified.state).toBe('present');
    expect(identified.requirement?.filename).toBe('scph5501.bin');
    expect(identified.name).toBe('scph5501.bin');
  });

  it('present under an accepted alternate name', () => {
    expect(identifyBiosFile(file('scph7003.bin', PSX_SIZE, PSX_MD5)).state).toBe('present');
  });

  it('misnamed: right hash under a name the emulator would not look for', () => {
    const identified = identifyBiosFile(file('playstation.bin', PSX_SIZE, PSX_MD5));
    expect(identified.state).toBe('misnamed');
    // Recognised as the PlayStation BIOS despite the name.
    expect(identified.requirement?.filename).toBe('scph5501.bin');
  });

  it('bad: a requirement’s name but the wrong content', () => {
    const identified = identifyBiosFile(file('scph5501.bin', PSX_SIZE, 'ffffffffffffffffffffffffffffffff'));
    expect(identified.state).toBe('bad');
    // It is attributed to the BIOS it was standing in for.
    expect(identified.requirement?.filename).toBe('scph5501.bin');
  });

  it('bad even when the wrong content is also the wrong size', () => {
    expect(identifyBiosFile(file('scph5501.bin', 4, 'ffffffffffffffffffffffffffffffff')).state).toBe(
      'bad',
    );
  });

  it('unknown: hashed, but its content and name match nothing', () => {
    const identified = identifyBiosFile(file('mystery.bin', PSX_SIZE, 'abcabcabcabcabcabcabcabcabcabcab'));
    expect(identified.state).toBe('unknown');
    expect(identified.requirement).toBeUndefined();
  });

  it('unknown when it was never hashed (nothing pointed at it)', () => {
    expect(identifyBiosFile(file('notes.txt', 123)).state).toBe('unknown');
  });
});

describe('biosFileNeedsHash (the size/name pre-filter)', () => {
  it('hashes a file whose size a requirement expects', () => {
    expect(biosFileNeedsHash('anything.bin', PSX_SIZE)).toBe(true);
  });

  it('hashes a file whose name a requirement expects, whatever its size', () => {
    expect(biosFileNeedsHash('scph5501.bin', 4)).toBe(true);
  });

  it('skips a file that matches on neither', () => {
    expect(biosFileNeedsHash('readme.txt', 999)).toBe(false);
  });
});

describe('identifyInventory', () => {
  it('identifies every file, in order, and tolerates an absent inventory', () => {
    const inventory: BiosInventory = {
      biosPath: 'D:\\Emulators Stuff\\BIOS',
      scannedAt: '2026-07-26T00:00:00.000Z',
      files: [file('scph5501.bin', PSX_SIZE, PSX_MD5), file('junk.dat', 10)],
    };
    expect(identifyInventory(inventory).map((entry) => entry.state)).toEqual(['present', 'unknown']);
    expect(identifyInventory(undefined)).toEqual([]);
  });
});

describe('parseBiosInventory', () => {
  it('round-trips a valid inventory', () => {
    const inventory: BiosInventory = {
      biosPath: 'D:\\BIOS',
      scannedAt: '2026-07-26T00:00:00.000Z',
      files: [file('scph5501.bin', PSX_SIZE, PSX_MD5)],
    };
    expect(parseBiosInventory(JSON.parse(JSON.stringify(inventory)))).toEqual(inventory);
  });

  it('drops an empty md5 rather than storing it', () => {
    const parsed = parseBiosInventory({
      biosPath: 'D:\\BIOS',
      scannedAt: 'now',
      files: [{ path: 'D:\\BIOS\\x.bin', size: 1, mtimeMs: 2, md5: '' }],
    });
    expect(parsed?.files[0]?.md5).toBeUndefined();
  });

  it('rejects anything that is not a valid inventory', () => {
    for (const junk of [undefined, null, 42, {}, { biosPath: 'x' }, { biosPath: 'x', scannedAt: 'y', files: 'no' }]) {
      expect(parseBiosInventory(junk)).toBeUndefined();
    }
  });
});
