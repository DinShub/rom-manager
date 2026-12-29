import {
  deriveBiosCoverage,
  launchCoverageForSystem,
  unsatisfiedBiosSystemCount,
} from './bios-coverage';
import type { BiosCoverage } from './bios-coverage';
import type { BiosFile, BiosInventory } from './bios-inventory';

/** The eleven reference files, sizes + MD5s verified on disk (§10.3). */
const REFERENCE: ReadonlyArray<readonly [string, number, string]> = [
  ['scph5501.bin', 524288, '490f666e1afb15b7362b406ed1cea246'],
  ['ps2-0230e-20080220.bin', 4194304, 'dc69f0643a3030aaa4797501b483d6c4'],
  ['dc_boot.bin', 2097152, 'e10c53c2f8b90bab96ead2d368858623'],
  ['bios_CD_U.bin', 131072, '2efd74e3232ff260e371b99f84024f7f'],
  ['bios_CD_E.bin', 131072, 'e66fa1dc5820d254611fdcdba0662372'],
  ['bios_CD_J.bin', 131072, '278a9397d192149e84e820ac621a8edd'],
  ['mpr-17933.bin', 524288, '3240872c70984b6cbfda1586cab68dbe'],
  ['sega_101.bin', 524288, '85ec9ca47d8f6807718151cbcca8b964'],
  ['gba_bios.bin', 16384, 'a860e8c0b6d573d191e4ec7db1b1e4f6'],
  ['gbc_bios.bin', 2304, 'dbfce9db9deaa2567f6a84fde55f9680'],
  ['gb_bios.bin', 256, '32fbbd84168d3482956eb3c5051637f5'],
];

function file(name: string, size: number, md5?: string): BiosFile {
  return {
    path: `D:\\Emulators Stuff\\BIOS\\${name}`,
    size,
    mtimeMs: 1,
    ...(md5 === undefined ? {} : { md5 }),
  };
}

function inventoryOf(...files: BiosFile[]): BiosInventory {
  return { biosPath: 'D:\\Emulators Stuff\\BIOS', scannedAt: '2026-07-26T00:00:00.000Z', files };
}

function bySystem(coverages: readonly BiosCoverage[], system: string): BiosCoverage {
  const found = coverages.find((coverage) => coverage.system === system);
  if (found === undefined) {
    throw new Error(`no coverage for ${system}`);
  }
  return found;
}

describe('deriveBiosCoverage against the real reference folder (§10.4, task 12.9)', () => {
  const coverages = deriveBiosCoverage(inventoryOf(...REFERENCE.map((entry) => file(...entry))));

  it('reports PlayStation satisfied — one region BIOS is enough (a group)', () => {
    expect(bySystem(coverages, 'psx').satisfied).toBe(true);
  });

  it('reports Sega CD satisfied by its region set', () => {
    expect(bySystem(coverages, 'segacd').satisfied).toBe(true);
  });

  it('reports Dreamcast partially satisfied — dc_flash.bin is missing (§10.4)', () => {
    const dreamcast = bySystem(coverages, 'dreamcast');
    expect(dreamcast.satisfied).toBe(false);
    expect(dreamcast.missingRequired.map((entry) => entry.filename)).toEqual(['dc_flash.bin']);
    // dc_boot.bin is nonetheless present.
    expect(
      dreamcast.entries.find((entry) => entry.requirement.filename === 'dc_boot.bin')?.status,
    ).toBe('present');
  });

  it('treats a missing GB/GBC/GBA BIOS as optional, never a gap', () => {
    for (const system of ['gb', 'gbc', 'gba']) {
      expect(bySystem(coverages, system).satisfied).toBe(true);
    }
  });

  it('counts exactly one unsatisfied system — Dreamcast', () => {
    expect(unsatisfiedBiosSystemCount(coverages)).toBe(1);
  });
});

describe('group satisfaction (§10.4)', () => {
  it('is met by any one Sega CD member', () => {
    const coverages = deriveBiosCoverage(
      inventoryOf(file('bios_CD_E.bin', 131072, 'e66fa1dc5820d254611fdcdba0662372')),
    );
    expect(bySystem(coverages, 'segacd').satisfied).toBe(true);
  });

  it('is unmet when the group has no present member', () => {
    const coverages = deriveBiosCoverage(
      inventoryOf(file('unrelated.bin', 4, 'abcabcabcabcabcabcabcabcabcabcab')),
    );
    expect(bySystem(coverages, 'segacd').satisfied).toBe(false);
  });
});

describe('the Dreamcast pair — both required, no shared group (§10.4)', () => {
  it('is satisfied only with both halves', () => {
    const both = deriveBiosCoverage(
      inventoryOf(
        file('dc_boot.bin', 2097152, 'e10c53c2f8b90bab96ead2d368858623'),
        file('dc_flash.bin', 131072, '0a93f7940c455905bea6e392dfde92a4'),
      ),
    );
    expect(bySystem(both, 'dreamcast').satisfied).toBe(true);
    expect(bySystem(both, 'dreamcast').missingRequired).toEqual([]);
  });
});

describe('name/hash divergence in the coverage view (§10.4)', () => {
  it('counts a misnamed image as present — the bytes are there (with a nudge to rename)', () => {
    const coverages = deriveBiosCoverage(
      inventoryOf(file('playstation.bin', 524288, '490f666e1afb15b7362b406ed1cea246')),
    );
    const psx = bySystem(coverages, 'psx');
    expect(psx.satisfied).toBe(true);
    const entry = psx.entries.find(
      (candidate) => candidate.requirement.filename === 'scph5501.bin',
    );
    expect(entry?.status).toBe('misnamed');
    expect(entry?.presentAs).toBe('playstation.bin');
  });

  it('does not let a bad image satisfy a requirement', () => {
    const coverages = deriveBiosCoverage(
      inventoryOf(file('scph5501.bin', 524288, 'ffffffffffffffffffffffffffffffff')),
    );
    const psx = bySystem(coverages, 'psx');
    expect(psx.satisfied).toBe(false);
    expect(psx.entries.find((entry) => entry.requirement.filename === 'scph5501.bin')?.status).toBe(
      'bad',
    );
  });
});

describe('launchCoverageForSystem — what a core can load (review 2026-12, M26)', () => {
  it('does not let a misnamed image satisfy the launch, though the collection view counts it', () => {
    const misnamed = inventoryOf(
      file('playstation.bin', 524288, '490f666e1afb15b7362b406ed1cea246'),
    );
    expect(bySystem(deriveBiosCoverage(misnamed), 'psx').satisfied).toBe(true);

    const launch = launchCoverageForSystem('psx', misnamed);
    expect(launch.satisfied).toBe(false);
    expect(launch.misnamed.map((entry) => entry.presentAs)).toEqual(['playstation.bin']);
    expect(launch.missingRequired.map((entry) => entry.system)).toEqual(['psx']);
  });

  it('prefers a top-level copy over a subfolder one for the same requirement', () => {
    const launch = launchCoverageForSystem(
      'psx',
      inventoryOf(
        {
          ...file('scph5501.bin', 524288, '490f666e1afb15b7362b406ed1cea246'),
          path: 'D:\\Emulators Stuff\\BIOS\\psx\\scph5501.bin',
        },
        file('scph5501.bin', 524288, '490f666e1afb15b7362b406ed1cea246'),
      ),
    );
    const entry = launch.entries.find(
      (candidate) => candidate.requirement.filename === 'scph5501.bin',
    );
    expect(entry?.path).toBe('D:\\Emulators Stuff\\BIOS\\scph5501.bin');
    expect(launch.unverifiedLocation).toEqual([]);
  });

  it('never lets a bad image through', () => {
    const launch = launchCoverageForSystem(
      'psx',
      inventoryOf(file('scph5501.bin', 524288, 'ffffffffffffffffffffffffffffffff')),
    );
    expect(launch.satisfied).toBe(false);
    expect(launch.misnamed).toEqual([]);
  });
});

describe('an empty or absent folder', () => {
  it('leaves every required system unsatisfied and optional ones satisfied', () => {
    const coverages = deriveBiosCoverage(undefined);
    expect(bySystem(coverages, 'psx').satisfied).toBe(false);
    expect(bySystem(coverages, 'gba').satisfied).toBe(true);
  });
});
