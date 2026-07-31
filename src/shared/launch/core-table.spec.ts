import {
  CORE_TABLE,
  coreRecommendationFor,
  coresForSystem,
  resolveCore,
  systemHasManagedCore,
  systemNeedsBios,
} from './core-table';

describe('core table (§11.3, task 13.2)', () => {
  it('is keyed by unique, lower-case system keys', () => {
    const keys = CORE_TABLE.map((entry) => entry.system);
    expect(new Set(keys.map((key) => key.toLowerCase())).size).toBe(keys.length);
    for (const key of keys) {
      expect(key).toBe(key.toLowerCase());
    }
  });

  it('either recommends a core or is standalone-preferred, never both blank', () => {
    for (const entry of CORE_TABLE) {
      const hasCore = entry.core !== undefined && entry.core !== '';
      const standalone = entry.standalonePreferred === true;
      // Exactly one of the two: a managed core, or steered to a standalone emulator.
      expect(hasCore || standalone).toBe(true);
      if (standalone) {
        expect(hasCore).toBe(false);
      }
    }
  });

  it('never lists its default core among its own alternates', () => {
    for (const entry of CORE_TABLE) {
      expect(entry.alternates ?? []).not.toContain(entry.core);
    }
  });

  it('resolves the reference library systems to their §11.3 cores', () => {
    expect(coreRecommendationFor('gba')?.core).toBe('mgba');
    expect(coreRecommendationFor('snes')?.core).toBe('snes9x');
    expect(coreRecommendationFor('psx')?.core).toBe('swanstation');
    expect(coreRecommendationFor('dreamcast')?.core).toBe('flycast');
    expect(coreRecommendationFor('genesis')?.core).toBe('genesis_plus_gx');
  });

  it('is case- and whitespace-insensitive on lookup', () => {
    expect(coreRecommendationFor('  GBA ')?.system).toBe('gba');
    expect(coreRecommendationFor('unknown-system')).toBeUndefined();
  });

  it('marks the BIOS-dependent systems as needing a gate (§11.4)', () => {
    for (const system of ['psx', 'dreamcast', 'segacd', 'saturn', 'ps2']) {
      expect(systemNeedsBios(system)).toBe(true);
    }
    // A cartridge system with optional-only BIOS is not gated.
    expect(systemNeedsBios('gba')).toBe(false);
    expect(systemNeedsBios('nes')).toBe(false);
  });

  it('treats standalone-preferred systems as having no managed core (§11.3)', () => {
    for (const system of ['ps2', 'gc', 'wii', 'n3ds', 'switch']) {
      expect(systemHasManagedCore(system)).toBe(false);
      expect(coreRecommendationFor(system)?.core).toBeUndefined();
      expect(coresForSystem(system)).toEqual([]);
    }
    expect(systemHasManagedCore('gba')).toBe(true);
  });

  it('resolveCore recommends when nothing was chosen', () => {
    expect(resolveCore('psx')).toBe('swanstation');
    expect(resolveCore('psx', '')).toBe('swanstation');
    expect(resolveCore('psx', '   ')).toBe('swanstation');
    expect(resolveCore('ps2')).toBeUndefined(); // no managed core at all
  });

  it('honours an explicit override, listed or not — the table is not an allow-list (§21.5)', () => {
    expect(resolveCore('psx', 'pcsx_rearmed')).toBe('pcsx_rearmed'); // a listed alternate
    expect(resolveCore('psx', 'swanstation')).toBe('swanstation'); // the default itself
    // The defect this fixes: a core the user's own install actually has, which
    // the table has never heard of, used to be silently replaced by `swanstation`
    // — so the launch ran a core the user did not pick, or none at all.
    expect(resolveCore('nes', 'quicknes')).toBe('quicknes');
    expect(resolveCore('psx', 'duckstation_stable')).toBe('duckstation_stable');
    // Even a standalone-preferred system runs what it was explicitly given; the
    // "is it installed" guard is the launch path's, not the table's.
    expect(resolveCore('ps2', 'play')).toBe('play');
  });

  it('lists a system download set as the default plus alternates', () => {
    expect(coresForSystem('psx')).toEqual(['swanstation', 'mednafen_psx_hw', 'pcsx_rearmed']);
    expect(coresForSystem('dreamcast')).toEqual(['flycast']);
  });
});
