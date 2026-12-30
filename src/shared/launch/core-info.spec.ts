import {
  coreFromInfoFileName,
  coreInfoFileName,
  describeCore,
  labelFor,
  parseCoreInfo,
} from './core-info';
import type { CoreInfoIndex } from './core-info';

describe('core labels from info/*.info (§22.2, task 23.3)', () => {
  // The real `mgba_libretro.info`, trimmed to the fields that are read.
  const mgba = [
    '# Software Information',
    'display_name = "Nintendo - Game Boy Advance (mGBA)"',
    'authors = "endrift"',
    'corename = "mGBA"',
    'license = "MPLv2.0"',
    '',
    '# Hardware Information',
    'manufacturer = "Nintendo"',
    'systemname = "Game Boy/Game Boy Color/Game Boy Advance"',
  ].join('\r\n');

  it('reads the fields the picker shows', () => {
    const info = parseCoreInfo('mgba', mgba);
    expect(info).toEqual({
      core: 'mgba',
      displayName: 'Nintendo - Game Boy Advance (mGBA)',
      coreName: 'mGBA',
      systemName: 'Game Boy/Game Boy Color/Game Boy Advance',
      manufacturer: 'Nintendo',
      license: 'MPLv2.0',
    });
  });

  it('carries systemname for display only — it cannot be the join (§22.2)', () => {
    // One string per core: genesis_plus_gx serves seven systems in CORE_TABLE
    // and its info file says "Sega - MS/GG/MD/CD". Reading this as the join
    // would narrow the table, not widen it.
    const info = parseCoreInfo('genesis_plus_gx', 'systemname = "Sega - MS/GG/MD/CD"');
    expect(info.systemName).toBe('Sega - MS/GG/MD/CD');
    expect(Object.keys(info)).toEqual(['core', 'systemName']);
  });

  it('degrades field by field on a malformed file', () => {
    const info = parseCoreInfo(
      'mystery',
      '# nothing but a comment\nbroken line\ndisplay_name = ""',
    );
    expect(info).toEqual({ core: 'mystery' });
    expect(labelFor('mystery', info)).toBe('mystery');
  });

  describe('labelFor', () => {
    const index: CoreInfoIndex = {
      mgba: parseCoreInfo('mgba', mgba),
      snes9x: parseCoreInfo('snes9x', 'corename = "Snes9x"'),
      bare: parseCoreInfo('bare', ''),
    };

    it('prefers the display name, then the short name, then the basename', () => {
      expect(labelFor('mgba', index)).toBe('Nintendo - Game Boy Advance (mGBA)');
      expect(labelFor('snes9x', index)).toBe('Snes9x');
      expect(labelFor('bare', index)).toBe('bare');
    });

    it('is the basename with no info at all — the no-info/ install (§22.2)', () => {
      // The acceptance test for the whole feature: an install with no `info/`
      // folder must read exactly as it did before this existed.
      expect(labelFor('mgba')).toBe('mgba');
      expect(labelFor('mgba', {})).toBe('mgba');
      expect(labelFor('quicknes', index)).toBe('quicknes');
    });

    it('accepts a single info object, and ignores one for another core', () => {
      expect(labelFor('mgba', index['mgba'])).toBe('Nintendo - Game Boy Advance (mGBA)');
      expect(labelFor('snes9x', index['mgba'])).toBe('snes9x');
    });

    it('describes a core with the basename beside it, never doubled up', () => {
      expect(describeCore('mgba', index)).toBe('Nintendo - Game Boy Advance (mGBA) (mgba)');
      expect(describeCore('quicknes', index)).toBe('quicknes');
      expect(describeCore('bare', index)).toBe('bare');
    });
  });

  describe('file names', () => {
    it('maps a core to its info file and back', () => {
      expect(coreInfoFileName('mgba')).toBe('mgba_libretro.info');
      expect(coreFromInfoFileName('mgba_libretro.info')).toBe('mgba');
      expect(coreFromInfoFileName('MGBA_LIBRETRO.INFO')).toBe('MGBA');
    });

    it('ignores anything that is not an info file', () => {
      expect(coreFromInfoFileName('mgba_libretro.dll')).toBeUndefined();
      expect(coreFromInfoFileName('_libretro.info')).toBeUndefined();
      expect(coreFromInfoFileName('readme.txt')).toBeUndefined();
      expect(coreFromInfoFileName('')).toBeUndefined();
    });
  });
});
