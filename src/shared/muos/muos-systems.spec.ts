import {
  MUOS_SOURCE_COMMIT,
  MUOS_SOURCE_REPO,
  MUOS_SYSTEMS,
  normaliseMuosFolderKey,
  resolveMuosSystem,
} from './muos-systems';

/**
 * The generated muOS system index (tasks 16.1–16.2). These assertions pin the
 * behaviour muOS's own auto-assign relies on — normalisation, the alias lookup,
 * the merge pairs — against the real definitions, so a regeneration that changed
 * any of them would fail loudly rather than silently ship a folder that resolves
 * to no core on the device.
 */
describe('normaliseMuosFolderKey (§18.2)', () => {
  it('lowercases and strips spaces, dashes, underscores and plus signs', () => {
    expect(normaliseMuosFolderKey('Nintendo - Game Boy Advance')).toBe('nintendogameboyadvance');
    expect(normaliseMuosFolderKey('GBA')).toBe('gba');
    expect(normaliseMuosFolderKey('atari_800+')).toBe('atari800');
    expect(normaliseMuosFolderKey('  Mixed-Case_Name ')).toBe('mixedcasename');
  });
});

describe('resolveMuosSystem (§18.2, step 1)', () => {
  it('resolves the common short keys to their system, catalogue and core', () => {
    expect(resolveMuosSystem('gba')?.system).toBe('Nintendo Game Boy Advance');
    expect(resolveMuosSystem('gba')?.catalogue).toBe('Nintendo Game Boy Advance');
    expect(resolveMuosSystem('gba')?.defaultCore).toBe('mu-mgba');
    expect(resolveMuosSystem('snes')?.system).toBe('Nintendo SNES - SFC');
    expect(resolveMuosSystem('psx')?.system).toBe('Sony PlayStation');
    expect(resolveMuosSystem('n64')?.system).toBe('Nintendo N64');
    expect(resolveMuosSystem('dreamcast')?.system).toBe('Sega Dreamcast');
  });

  it('resolves the same system through separators and case (the No-Intro form)', () => {
    const canonical = resolveMuosSystem('gba')?.system;
    expect(resolveMuosSystem('GBA')?.system).toBe(canonical);
    expect(resolveMuosSystem('Nintendo - Game Boy Advance')?.system).toBe(canonical);
    expect(resolveMuosSystem('nintendogameboyadvance')?.system).toBe(canonical);
  });

  it('merges the ES-DE pairs onto one muOS system (§18.2)', () => {
    expect(resolveMuosSystem('megadrive')?.system).toBe(resolveMuosSystem('genesis')?.system);
    expect(resolveMuosSystem('tg16')?.system).toBe(resolveMuosSystem('pcengine')?.system);
    expect(resolveMuosSystem('ngp')?.system).toBe(resolveMuosSystem('ngpc')?.system);
    expect(resolveMuosSystem('wonderswan')?.system).toBe(
      resolveMuosSystem('wonderswancolor')?.system,
    );
  });

  it('knows muOS systems the app has no ES-DE key for (§18.14)', () => {
    // These have no §2.1 key but ship in the index, so a user folder resolves.
    expect(resolveMuosSystem('x68000')?.system).toBe('Sharp X68000');
    expect(resolveMuosSystem('pcfx')?.system).toBe('NEC PC-FX');
  });

  it('returns undefined for the keys muOS spells differently — the step-2 overrides', () => {
    // muOS knows `zxs`, `arcade`, `amiga` — not these ES-DE spellings, which the
    // override map (task 16.3) renames before this lookup ever sees them.
    expect(resolveMuosSystem('zxspectrum')).toBeUndefined();
    expect(resolveMuosSystem('mame')).toBeUndefined();
    expect(resolveMuosSystem('fbneo')).toBeUndefined();
    expect(resolveMuosSystem('amiga600')).toBeUndefined();
  });

  it('returns undefined for a folder muOS does not know at all', () => {
    expect(resolveMuosSystem('totally-made-up-system')).toBeUndefined();
    expect(resolveMuosSystem('')).toBeUndefined();
  });
});

describe('MUOS_SYSTEMS table (task 16.1)', () => {
  it('carries the full bundled index with a provenance record', () => {
    expect(Object.keys(MUOS_SYSTEMS).length).toBeGreaterThanOrEqual(90);
    expect(MUOS_SOURCE_REPO).toBe('MustardOS/extra');
    expect(MUOS_SOURCE_COMMIT).toMatch(/^[0-9a-f]{40}$/);
  });

  it('keys every entry by its own system name and carries a core', () => {
    for (const [key, system] of Object.entries(MUOS_SYSTEMS)) {
      expect(system.system).toBe(key);
      expect(system.defaultCore).not.toBe('');
      expect(Array.isArray(system.bios)).toBe(true);
    }
  });

  it('carries the BIOS filenames and MD5s muOS records (§18.6)', () => {
    const gba = resolveMuosSystem('gba');
    expect(gba?.bios).toEqual([{ file: 'gba_bios.bin', md5: 'a860e8c0b6d573d191e4ec7db1b1e4f6' }]);
  });
});
