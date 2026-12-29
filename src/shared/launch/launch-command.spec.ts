import {
  buildCustomArgs,
  buildRetroArchArgs,
  hasRomPlaceholder,
  substituteRom,
  tokenizeTemplate,
} from './launch-command';

describe('launch command (§11.5, task 13.6)', () => {
  describe('buildRetroArchArgs', () => {
    it('builds -L <core> --appendconfig <cfg> <rom> with the ROM last', () => {
      expect(
        buildRetroArchArgs({
          corePath: 'C:\\RA\\cores\\mgba_libretro.dll',
          appendConfigPath: 'C:\\RA\\rommanager.cfg',
          romPath: 'D:\\Roms\\gba\\Golden Sun (USA).gba',
        }),
      ).toEqual([
        '-L',
        'C:\\RA\\cores\\mgba_libretro.dll',
        '--appendconfig',
        'C:\\RA\\rommanager.cfg',
        'D:\\Roms\\gba\\Golden Sun (USA).gba',
      ]);
    });

    it('omits --appendconfig when none is given, and places extraArgs before the ROM', () => {
      expect(
        buildRetroArchArgs({
          corePath: 'core.dll',
          romPath: 'game.gba',
          extraArgs: ['--fullscreen'],
        }),
      ).toEqual(['-L', 'core.dll', '--fullscreen', 'game.gba']);
    });

    it('keeps a path with spaces and an ampersand as a single argument', () => {
      const args = buildRetroArchArgs({
        corePath: 'core.dll',
        romPath: 'D:\\Roms\\Sonic & Knuckles.md',
      });
      // No shell quoting — the raw path is one argv element.
      expect(args).toContain('D:\\Roms\\Sonic & Knuckles.md');
    });
  });

  describe('tokenizeTemplate', () => {
    it('splits on whitespace outside quotes', () => {
      expect(tokenizeTemplate('-g %ROM% --fullscreen')).toEqual(['-g', '%ROM%', '--fullscreen']);
    });

    it('keeps a quoted span together', () => {
      expect(tokenizeTemplate('--rom "%ROM%" --config "C:\\My Configs\\a.ini"')).toEqual([
        '--rom',
        '%ROM%',
        '--config',
        'C:\\My Configs\\a.ini',
      ]);
    });

    it('supports single quotes and an explicit empty argument', () => {
      expect(tokenizeTemplate("--name '' --x")).toEqual(['--name', '', '--x']);
      expect(tokenizeTemplate('   ')).toEqual([]);
    });
  });

  describe('substituteRom', () => {
    it('replaces every occurrence of %ROM%', () => {
      expect(substituteRom('%ROM%', 'game.iso')).toBe('game.iso');
      expect(substituteRom('--in=%ROM% --log=%ROM%.log', 'g.iso')).toBe(
        '--in=g.iso --log=g.iso.log',
      );
    });
    it('detects the placeholder', () => {
      expect(hasRomPlaceholder('a %ROM% b')).toBe(true);
      expect(hasRomPlaceholder('a b')).toBe(false);
    });
  });

  describe('buildCustomArgs', () => {
    it('substitutes %ROM% inside the template', () => {
      expect(
        buildCustomArgs({ argsTemplate: '-g %ROM% --fullscreen', romPath: 'D:\\Roms\\a b.iso' }),
      ).toEqual(['-g', 'D:\\Roms\\a b.iso', '--fullscreen']);
    });

    it('appends the ROM when the template names no %ROM%', () => {
      expect(buildCustomArgs({ argsTemplate: '--fullscreen', romPath: 'game.iso' })).toEqual([
        '--fullscreen',
        'game.iso',
      ]);
    });

    it('substitutes inside a quoted token and keeps it one argument', () => {
      expect(buildCustomArgs({ argsTemplate: '"%ROM%"', romPath: 'D:\\a b\\g.iso' })).toEqual([
        'D:\\a b\\g.iso',
      ]);
    });

    it('appends extraArgs verbatim after the template', () => {
      expect(
        buildCustomArgs({ argsTemplate: '%ROM%', romPath: 'g.iso', extraArgs: ['--nogui'] }),
      ).toEqual(['g.iso', '--nogui']);
    });
  });
});
