import {
  APPROX_CORE_DOWNLOAD_BYTES,
  auditCores,
  coreOptionsFor,
  pickerRows,
  plannedCoreDownloads,
  systemsForCore,
} from './core-inventory';
import type { InstalledCore } from './core-inventory';

const core = (name: string): InstalledCore => ({
  core: name,
  fileName: `${name}_libretro.dll`,
  sizeBytes: 4_000_000,
});

describe('the core → systems index (§21.3)', () => {
  it('is many-to-many: one core serves several systems', () => {
    const systems = systemsForCore('genesis_plus_gx');
    expect(systems).toEqual(
      expect.arrayContaining([
        'mastersystem',
        'gamegear',
        'sg-1000',
        'genesis',
        'megadrive',
        'segacd',
        'megacd',
      ]),
    );
    expect(systems.length).toBeGreaterThanOrEqual(7);
  });

  it('indexes alternates too, not only recommendations', () => {
    expect(systemsForCore('nestopia')).toEqual(['nes']);
    expect(systemsForCore('picodrive')).toEqual(expect.arrayContaining(['sega32x', 'genesis']));
  });

  it('knows nothing about a core the table does not list', () => {
    expect(systemsForCore('dolphin')).toEqual([]);
  });
});

describe('auditCores (§21.3)', () => {
  it('counts a system served by an alternate as covered, and offers no download', () => {
    // The whole point: an install with nestopia must not be handed mesen.
    const audit = auditCores([core('nestopia')], [{ system: 'nes', games: 12 }]);
    const [row] = audit.rows;
    expect(row?.coverage).toBe('covered');
    expect(row?.installed).toEqual(['nestopia']);
    expect(row?.recommended).toBe('mesen');
    expect(row?.download).toBeUndefined();
    expect(audit.covered).toBe(1);
    expect(audit.uncovered).toBe(0);
  });

  it('lists covering cores recommendation-first, so the UI can name one', () => {
    const audit = auditCores([core('nestopia'), core('mesen')], [{ system: 'nes' }]);
    expect(audit.rows[0]?.installed).toEqual(['mesen', 'nestopia']);
  });

  it('marks a system with none of its cores installed as uncovered, defaulting to the recommendation', () => {
    const audit = auditCores([], [{ system: 'gba', games: 40 }]);
    expect(audit.rows[0]).toMatchObject({
      system: 'gba',
      games: 40,
      coverage: 'uncovered',
      download: 'mgba',
      installed: [],
    });
    expect(audit.uncovered).toBe(1);
  });

  it('never counts a standalone-only system as a gap (§11.3)', () => {
    const audit = auditCores([], [{ system: 'ps2' }, { system: 'gc' }, { system: 'gba' }]);
    expect(audit.standalone).toBe(2);
    expect(audit.uncovered).toBe(1);
    for (const row of audit.rows.filter((each) => each.coverage === 'standalone')) {
      expect(row.download).toBeUndefined();
      expect(row.options).toEqual([]);
    }
  });

  it('treats a system the table has never heard of as standalone, not as a gap', () => {
    const audit = auditCores([], [{ system: 'some-homebrew-console' }]);
    expect(audit.rows[0]?.coverage).toBe('standalone');
  });

  it('reports installed cores it cannot attribute rather than hiding them (§18.2)', () => {
    const audit = auditCores(
      [core('mgba'), core('dolphin'), core('some_fork')],
      [{ system: 'gba' }],
    );
    expect(audit.unrecognised).toEqual(['dolphin', 'some_fork']);
    expect(audit.installedCount).toBe(3);
  });

  it('counts a core for a system the library does not have as unrecognised', () => {
    // Not wrong — just not attributable to anything in *this* library.
    const audit = auditCores([core('snes9x')], [{ system: 'gba' }]);
    expect(audit.unrecognised).toEqual(['snes9x']);
  });

  it('audits an empty cores folder as "everything uncovered" without throwing', () => {
    const audit = auditCores([], [{ system: 'nes' }, { system: 'snes' }, { system: 'psx' }]);
    expect(audit.uncovered).toBe(3);
    expect(audit.covered).toBe(0);
    expect(audit.unrecognised).toEqual([]);
  });

  it('de-duplicates systems and ignores blank ones', () => {
    const audit = auditCores([], [{ system: 'nes' }, { system: 'NES' }, { system: '  ' }]);
    expect(audit.rows).toHaveLength(1);
  });

  it('is case-insensitive about installed core names', () => {
    const audit = auditCores(
      [{ core: 'MGBA', fileName: 'MGBA_libretro.dll' }],
      [{ system: 'gba' }],
    );
    expect(audit.rows[0]?.coverage).toBe('covered');
  });

  it('puts the work first: uncovered, then covered, then standalone', () => {
    const audit = auditCores(
      [core('mgba')],
      [{ system: 'ps2' }, { system: 'gba' }, { system: 'nes' }],
    );
    expect(pickerRows(audit).map((row) => row.system)).toEqual(['nes', 'gba', 'ps2']);
  });
});

describe('coreOptionsFor (§21.4)', () => {
  it('offers the recommendation and its alternates', () => {
    expect(coreOptionsFor('nes')).toEqual(['mesen', 'fceumm', 'nestopia']);
  });

  it('includes an installed core the table does not list for that system', () => {
    // quicknes runs NES; the table has never listed it. It must still be pickable
    // (§21.4) — and, since §21.5, actually honoured at launch.
    const options = coreOptionsFor('nes', [core('quicknes')]);
    expect(options).toContain('quicknes');
    expect(options[0]).toBe('mesen');
  });

  it('does not duplicate an installed core that is already an alternate', () => {
    expect(coreOptionsFor('nes', [core('nestopia')])).toEqual(['mesen', 'fceumm', 'nestopia']);
  });

  it('does not offer a core the table attributes to some other system', () => {
    // snes9x being installed is not a reason to offer it for NES.
    expect(coreOptionsFor('nes', [core('snes9x')])).toEqual(['mesen', 'fceumm', 'nestopia']);
  });

  it('an unknown installed core is selectable but never counts as coverage', () => {
    const audit = auditCores([core('quicknes')], [{ system: 'nes' }]);
    expect(audit.rows[0]?.coverage).toBe('uncovered');
    expect(audit.rows[0]?.options).toContain('quicknes');
    expect(audit.unrecognised).toEqual(['quicknes']);
  });

  it('offers nothing for a standalone-only system', () => {
    expect(coreOptionsFor('ps2', [core('mgba')])).toEqual([]);
  });
});

describe('plannedCoreDownloads (§21.4)', () => {
  it('collapses one core serving several systems into a single download', () => {
    const plan = plannedCoreDownloads([
      { system: 'genesis', core: 'genesis_plus_gx' },
      { system: 'megadrive', core: 'genesis_plus_gx' },
      { system: 'segacd', core: 'genesis_plus_gx' },
      { system: 'gba', core: 'mgba' },
    ]);
    expect(plan.systems).toBe(4);
    expect(plan.cores).toEqual(['genesis_plus_gx', 'mgba']);
    expect(plan.estimatedBytes).toBe(2 * APPROX_CORE_DOWNLOAD_BYTES);
  });

  it('skips rows the user switched off', () => {
    const plan = plannedCoreDownloads([
      { system: 'gba', core: 'mgba', include: false },
      { system: 'nes', core: 'mesen' },
    ]);
    expect(plan.systems).toBe(1);
    expect(plan.cores).toEqual(['mesen']);
    expect(plan.selection).toEqual([{ system: 'nes', core: 'mesen' }]);
  });

  it('counts an already-installed choice as a system served, not as a download', () => {
    const plan = plannedCoreDownloads([
      { system: 'nes', core: 'nestopia', present: true },
      { system: 'gba', core: 'mgba' },
    ]);
    expect(plan.systems).toBe(2);
    expect(plan.cores).toEqual(['mgba']);
    expect(plan.alreadyInstalled).toEqual(['nestopia']);
    expect(plan.estimatedBytes).toBe(APPROX_CORE_DOWNLOAD_BYTES);
  });

  it('ignores rows with no core chosen, and blank systems', () => {
    const plan = plannedCoreDownloads([
      { system: 'ps2' },
      { system: '  ', core: 'mgba' },
      { system: 'gba', core: '  ' },
    ]);
    expect(plan).toMatchObject({ systems: 0, cores: [], estimatedBytes: 0 });
  });

  it('keeps one entry per system even if a row repeats', () => {
    const plan = plannedCoreDownloads([
      { system: 'gba', core: 'mgba' },
      { system: 'GBA', core: 'vba_next' },
    ]);
    expect(plan.selection).toEqual([{ system: 'gba', core: 'mgba' }]);
  });

  it('hands the prepare task exactly the systems it should install for', () => {
    const audit = auditCores([core('nestopia')], [{ system: 'nes' }, { system: 'gba' }]);
    const plan = plannedCoreDownloads(
      audit.rows.map((row) => ({
        system: row.system,
        ...(row.download === undefined
          ? { core: row.installed[0], present: true }
          : { core: row.download }),
      })),
    );
    expect(plan.selection).toEqual([
      { system: 'nes', core: 'nestopia' },
      { system: 'gba', core: 'mgba' },
    ]);
    // Only the genuinely missing one is fetched.
    expect(plan.cores).toEqual(['mgba']);
  });
});
