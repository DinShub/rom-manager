import { DEFAULT_ROM_EXTENSIONS, FALLBACK_SYSTEMS, describeSystem } from './system-table';
import { parseSystemInfo } from './systeminfo';

describe('describeSystem', () => {
  it('prefers systeminfo.txt over the built-in table', () => {
    const info = parseSystemInfo(
      'Full system name:\nMy Custom GBA\n\nSupported file extensions:\n.gba\n\nPlatform (for scraping):\ngameboyadvance\n',
    );

    expect(describeSystem('gba', info)).toEqual({
      displayName: 'My Custom GBA',
      extensions: ['.gba'],
      scrapePlatform: 'gameboyadvance',
      source: 'systeminfo',
    });
  });

  it('falls back to the table when there is no systeminfo.txt', () => {
    const descriptor = describeSystem('snes');

    expect(descriptor.displayName).toBe('Nintendo SNES (Super Nintendo)');
    expect(descriptor.extensions).toContain('.sfc');
    expect(descriptor.extensions).toContain('.zip');
    expect(descriptor.source).toBe('table');
  });

  it('mixes sources per field when the file is only partly useful', () => {
    // A name but no extension list: keep the name, borrow the extensions.
    const info = parseSystemInfo('Full system name:\nFamicom\n');
    const descriptor = describeSystem('nes', info);

    expect(descriptor.displayName).toBe('Famicom');
    expect(descriptor.extensions).toEqual(FALLBACK_SYSTEMS['nes']?.extensions);
    expect(descriptor.source).toBe('table');
  });

  it('guesses for a folder that is in neither the file nor the table', () => {
    expect(describeSystem('weirdsystem')).toEqual({
      displayName: 'Weirdsystem',
      extensions: DEFAULT_ROM_EXTENSIONS,
      scrapePlatform: 'weirdsystem',
      source: 'default',
    });
  });

  it('upper-cases short unknown keys, which are nearly always acronyms', () => {
    expect(describeSystem('abcd').displayName).toBe('ABCD');
  });

  it('maps aliases onto the right scraping platform', () => {
    expect(describeSystem('megadrive').scrapePlatform).toBe('genesis');
    expect(describeSystem('tg16').scrapePlatform).toBe('pcengine');
    expect(describeSystem('gba').scrapePlatform).toBe('gba');
  });
});

describe('FALLBACK_SYSTEMS', () => {
  it('lists dot-prefixed, lower-cased, de-duplicated extensions everywhere', () => {
    for (const [key, system] of Object.entries(FALLBACK_SYSTEMS)) {
      expect(system.fullName.length, key).toBeGreaterThan(0);
      expect(system.extensions.length, key).toBeGreaterThan(0);
      expect(new Set(system.extensions).size, key).toBe(system.extensions.length);
      for (const extension of system.extensions) {
        expect(extension, key).toMatch(/^\.[a-z0-9]+$/);
      }
    }
  });

  it('covers every system the reference library actually has ROMs in', () => {
    for (const key of ['gb', 'gba', 'gbc', 'n3ds', 'n64', 'nds', 'nes', 'psp', 'psx', 'snes']) {
      expect(FALLBACK_SYSTEMS[key], key).toBeDefined();
    }
  });
});
