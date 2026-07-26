import {
  BIOS_TABLE,
  biosNameMatches,
  biosRequirementByHash,
  biosRequirementsForName,
  biosRequirementsForSystem,
  biosSystemsWithRequirements,
  isKnownBiosSize,
} from './bios-table';

describe('BIOS table integrity', () => {
  it('carries only well-formed entries', () => {
    for (const entry of BIOS_TABLE) {
      expect(entry.md5).toMatch(/^[0-9a-f]{32}$/);
      expect(entry.size).toBeGreaterThan(0);
      expect(entry.filename).not.toBe('');
      expect(entry.filename).toBe(entry.filename.trim());
    }
  });

  it('has no duplicate MD5s — each identity is one entry', () => {
    const seen = new Set(BIOS_TABLE.map((entry) => entry.md5.toLowerCase()));
    expect(seen.size).toBe(BIOS_TABLE.length);
  });

  it('gives every grouped requirement a system, and never mixes systems in a group', () => {
    const systemsByGroup = new Map<string, Set<string>>();
    for (const entry of BIOS_TABLE) {
      if (entry.group !== undefined) {
        const systems = systemsByGroup.get(entry.group) ?? new Set<string>();
        systems.add(entry.system.toLowerCase());
        systemsByGroup.set(entry.group, systems);
      }
    }
    for (const systems of systemsByGroup.values()) {
      expect(systems.size).toBe(1);
    }
  });
});

describe('biosRequirementByHash (§10.3 — content is the identity)', () => {
  it('resolves the reference PlayStation BIOS by its verified MD5', () => {
    const entry = biosRequirementByHash('490f666e1afb15b7362b406ed1cea246', 524288);
    expect(entry?.system).toBe('psx');
    expect(entry?.filename).toBe('scph5501.bin');
  });

  it('is case-insensitive on the hash', () => {
    expect(biosRequirementByHash('490F666E1AFB15B7362B406ED1CEA246')?.filename).toBe(
      'scph5501.bin',
    );
  });

  it('rejects a known hash under a mismatched size — a defence against a mangled table', () => {
    expect(biosRequirementByHash('490f666e1afb15b7362b406ed1cea246', 999)).toBeUndefined();
  });

  it('returns nothing for an unknown hash', () => {
    expect(biosRequirementByHash('00000000000000000000000000000000')).toBeUndefined();
  });
});

describe('biosRequirementsForName (§10.4 — the name emulators key on)', () => {
  it('finds an entry by its canonical name', () => {
    expect(biosRequirementsForName('scph5501.bin').map((entry) => entry.system)).toEqual(['psx']);
  });

  it('accepts an alternate name', () => {
    expect(biosRequirementsForName('scph7003.bin')[0]?.filename).toBe('scph5501.bin');
    expect(biosRequirementsForName('dmg_boot.bin')[0]?.filename).toBe('gb_bios.bin');
  });

  it('takes just the file name from a full path', () => {
    expect(biosRequirementsForName('D:\\Emulators Stuff\\BIOS\\scph5501.bin')[0]?.system).toBe(
      'psx',
    );
  });

  it('is empty for a name no requirement expects', () => {
    expect(biosRequirementsForName('whatever.bin')).toEqual([]);
  });
});

describe('biosNameMatches', () => {
  it('accepts the canonical and alternate names, case-insensitively', () => {
    const entry = biosRequirementByHash('490f666e1afb15b7362b406ed1cea246')!;
    expect(biosNameMatches('SCPH5501.BIN', entry)).toBe(true);
    expect(biosNameMatches('scph7003.bin', entry)).toBe(true);
    expect(biosNameMatches('ps1.bin', entry)).toBe(false);
  });
});

describe('isKnownBiosSize (§10.3 — the cheap pre-filter)', () => {
  it('knows the reference sizes and rejects the rest', () => {
    expect(isKnownBiosSize(524288)).toBe(true);
    expect(isKnownBiosSize(256)).toBe(true);
    expect(isKnownBiosSize(12345)).toBe(false);
  });
});

describe('biosSystemsWithRequirements', () => {
  it('lists each covered system once', () => {
    const systems = biosSystemsWithRequirements();
    expect(new Set(systems).size).toBe(systems.length);
    expect(systems).toEqual(expect.arrayContaining(['psx', 'ps2', 'dreamcast', 'segacd', 'gba']));
  });
});

describe('biosRequirementsForSystem', () => {
  it('returns the Dreamcast pair', () => {
    expect(biosRequirementsForSystem('dreamcast').map((entry) => entry.filename)).toEqual([
      'dc_boot.bin',
      'dc_flash.bin',
    ]);
  });

  it('is case-insensitive on the system key', () => {
    expect(biosRequirementsForSystem('PSX').length).toBeGreaterThan(0);
  });
});
