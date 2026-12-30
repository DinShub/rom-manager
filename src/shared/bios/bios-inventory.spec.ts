import {
  biosFileNeedsHash,
  duplicateBiosFiles,
  identifyBiosFile,
  identifyInventory,
  parseBiosInventory,
  pickImpersonated,
  stateForNameMismatch,
} from './bios-inventory';
import type { BiosFile, BiosInventory } from './bios-inventory';
import { deriveBiosCoverage } from './bios-coverage';
import { BIOS_TABLE } from './bios-table';
import type { BiosRequirement } from './bios-table';

/** The reference PlayStation (US) BIOS — verified on disk (§10.3). */
const PSX_MD5 = '490f666e1afb15b7362b406ed1cea246';
const PSX_SIZE = 524288;

function file(name: string, size: number, md5?: string): BiosFile {
  return {
    path: `D:\\Emulators Stuff\\BIOS\\${name}`,
    size,
    mtimeMs: 1_700_000_000_000,
    ...(md5 === undefined ? {} : { md5 }),
  };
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
    const identified = identifyBiosFile(
      file('scph5501.bin', PSX_SIZE, 'ffffffffffffffffffffffffffffffff'),
    );
    expect(identified.state).toBe('bad');
    // It is attributed to the BIOS it was standing in for.
    expect(identified.requirement?.filename).toBe('scph5501.bin');
  });

  it('bad even when the wrong content is also the wrong size', () => {
    expect(
      identifyBiosFile(file('scph5501.bin', 4, 'ffffffffffffffffffffffffffffffff')).state,
    ).toBe('bad');
  });

  it('unknown: hashed, but its content and name match nothing', () => {
    const identified = identifyBiosFile(
      file('mystery.bin', PSX_SIZE, 'abcabcabcabcabcabcabcabcabcabcab'),
    );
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
    expect(identifyInventory(inventory).map((entry) => entry.state)).toEqual([
      'present',
      'unknown',
    ]);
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
    for (const junk of [
      undefined,
      null,
      42,
      {},
      { biosPath: 'x' },
      { biosPath: 'x', scannedAt: 'y', files: 'no' },
    ]) {
      expect(parseBiosInventory(junk)).toBeUndefined();
    }
  });
});

describe('provenance — what a mismatch is allowed to mean (§22.5, task 24.1)', () => {
  const requirement = (
    provenance: 'verified' | 'listed',
    extra: Partial<BiosRequirement> = {},
  ): BiosRequirement => ({
    system: 'psx',
    filename: 'scph1001.bin',
    md5: '0'.repeat(32),
    size: 524_288,
    provenance,
    ...extra,
  });

  it('every shipped row is verified — the table has not been broadened yet', () => {
    // 24.1 lands the safeguard *before* the data that needs it, so today this
    // is the whole table. When 24.2 generates `listed` rows, this changes and
    // the rule below is what keeps them safe.
    expect(BIOS_TABLE.every((entry) => entry.provenance === 'verified')).toBe(true);
    expect(BIOS_TABLE.length).toBeGreaterThan(10);
  });

  it('a mismatch against a verified row is bad — today’s behaviour, unchanged', () => {
    expect(stateForNameMismatch([requirement('verified')])).toBe('bad');
  });

  it('a mismatch against a listed row is unknown, never bad', () => {
    // The whole point: an unverified MD5 must never tell someone their good
    // BIOS is wrong. What is unproven there is the table, not the file.
    expect(stateForNameMismatch([requirement('listed')])).toBe('unknown');
  });

  it('one verified row among listed ones still licenses bad', () => {
    expect(stateForNameMismatch([requirement('listed'), requirement('verified')])).toBe('bad');
    expect(stateForNameMismatch([])).toBe('unknown');
  });

  it('attributes a wrong file to the row it was most likely standing in for', () => {
    const sized = requirement('listed', { size: 512, filename: 'a.bin' });
    const verified = requirement('verified', { size: 1024, filename: 'b.bin' });
    // Size is the stronger signal for *which* row; provenance breaks a tie.
    expect(pickImpersonated([verified, sized], 512)).toBe(sized);
    expect(pickImpersonated([sized, verified], 1024)).toBe(verified);
    expect(
      pickImpersonated([requirement('listed'), requirement('verified')], 999)?.provenance,
    ).toBe('verified');
    expect(pickImpersonated([], 512)).toBeUndefined();
  });

  it('leaves the real verified path exactly as it was (§10.4)', () => {
    // A regression guard for the 11 real files: a wrong scph5501.bin is still bad.
    const wrong = identifyBiosFile(file('scph5501.bin', PSX_SIZE, 'f'.repeat(32)));
    expect(wrong.state).toBe('bad');
    expect(wrong.requirement?.provenance).toBe('verified');
  });
});

describe('per-system subfolders (§22.6, task 24.3)', () => {
  const flat = 'D:\\Emulators Stuff\\BIOS\\scph5501.bin';
  const nested = 'D:\\Emulators Stuff\\BIOS\\psx\\scph5501.bin';
  const at = (path: string, md5?: string): BiosFile => ({
    path,
    size: PSX_SIZE,
    mtimeMs: 1_700_000_000_000,
    ...(md5 === undefined ? {} : { md5 }),
  });

  it('identifies the same image the same way wherever it sits', () => {
    // Identity is the content hash (§10.3), so a folder cannot change what a
    // file *is* — only where it happens to be.
    const inFolder = identifyBiosFile(at(nested, PSX_MD5));
    expect(inFolder.state).toBe('present');
    expect(inFolder.requirement?.filename).toBe('scph5501.bin');
    expect(inFolder.name).toBe('scph5501.bin');
    expect(identifyBiosFile(at(flat, PSX_MD5)).state).toBe('present');
  });

  it('still calls a subfoldered file misnamed by its own name, not its folder', () => {
    const odd = identifyBiosFile(at('D:\\Emulators Stuff\\BIOS\\psx\\bios.bin', PSX_MD5));
    expect(odd.state).toBe('misnamed');
    expect(odd.name).toBe('bios.bin');
  });

  it('reports the same BIOS in both layouts as a duplicate', () => {
    const duplicates = duplicateBiosFiles(
      identifyInventory({
        biosPath: 'D:\\Emulators Stuff\\BIOS',
        scannedAt: '2026-07-31T00:00:00.000Z',
        files: [at(flat, PSX_MD5), at(nested, PSX_MD5)],
      }),
    );
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.paths).toEqual([flat, nested]);
    expect(duplicates[0]?.requirement?.filename).toBe('scph5501.bin');
  });

  it('reports nothing when each image is held once', () => {
    expect(
      duplicateBiosFiles(
        identifyInventory({
          biosPath: 'D:\\Emulators Stuff\\BIOS',
          scannedAt: '2026-07-31T00:00:00.000Z',
          files: [at(flat, PSX_MD5), at('D:\\Emulators Stuff\\BIOS\\other.bin', 'a'.repeat(32))],
        }),
      ),
    ).toEqual([]);
  });

  it('never calls two unhashed files a duplicate', () => {
    // Without hashes there is no evidence of anything — a shared name across two
    // folders is not it.
    expect(
      duplicateBiosFiles(
        identifyInventory({
          biosPath: 'D:\\Emulators Stuff\\BIOS',
          scannedAt: '2026-07-31T00:00:00.000Z',
          files: [at(flat), at(nested)],
        }),
      ),
    ).toEqual([]);
  });

  it('counts a subfoldered BIOS toward its system’s coverage (§10.4)', () => {
    const coverage = deriveBiosCoverage({
      biosPath: 'D:\\Emulators Stuff\\BIOS',
      scannedAt: '2026-07-31T00:00:00.000Z',
      files: [at(nested, PSX_MD5)],
    });
    const psx = coverage.find((entry) => entry.system === 'psx');
    expect(psx?.satisfied).toBe(true);
  });
});
