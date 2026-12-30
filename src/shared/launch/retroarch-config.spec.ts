import {
  configValue,
  coreInfoDirFor,
  coresDirFor,
  parseRetroArchConfig,
  resolveConfigPath,
  sameSystemDir,
  sortsSavesByCore,
  systemDirFor,
} from './retroarch-config';

describe('reading retroarch.cfg (§22.4, task 23.1)', () => {
  const root = 'C:\\RetroArch-Win64';

  describe('the parser', () => {
    it('reads quoted values, the shape RetroArch actually writes', () => {
      const config = parseRetroArchConfig(
        'libretro_directory = ":\\cores"\r\nsystem_directory = "D:/Emulators Stuff/BIOS"\r\n',
      );
      expect(config.values['libretro_directory']).toBe(':\\cores');
      expect(config.values['system_directory']).toBe('D:/Emulators Stuff/BIOS');
    });

    it('reads bare values, comments and blank lines', () => {
      const config = parseRetroArchConfig(
        [
          '# a comment',
          '',
          '  video_fullscreen = true',
          '   # indented comment',
          'menu_driver = ozone',
        ].join('\n'),
      );
      expect(config.values['video_fullscreen']).toBe('true');
      expect(config.values['menu_driver']).toBe('ozone');
      expect(Object.keys(config.values)).toHaveLength(2);
    });

    it('splits on the first = so a value may contain more', () => {
      const config = parseRetroArchConfig('ai_service_url = "http://localhost:4404/?mode=1"');
      expect(config.values['ai_service_url']).toBe('http://localhost:4404/?mode=1');
    });

    it('lets a later line win, as RetroArch does', () => {
      const config = parseRetroArchConfig(
        'libretro_directory = "E:\\a"\nlibretro_directory = "E:\\b"',
      );
      expect(config.values['libretro_directory']).toBe('E:\\b');
    });

    it('survives a truncated file, keeping what did parse', () => {
      // A machine that lost power mid-write: the last line is half a pair.
      const config = parseRetroArchConfig('system_directory = "D:\\BIOS"\nlibretro_direc');
      expect(config.values['system_directory']).toBe('D:\\BIOS');
      expect(config.values['libretro_direc']).toBeUndefined();
    });

    // This used to assert the opposite — that `\\` and `\"` were escapes. They
    // are not: RetroArch's parser takes the text between the quotes verbatim
    // and stops at the next `"`, so unescaping turned a UNC path into a
    // drive-relative one (review 2026-12, M21).
    it('takes a quoted value verbatim — backslashes are not escapes', () => {
      const config = parseRetroArchConfig('b = "C:\\\\Games"\nc = "D:\\Emu\\"');
      expect(config.values['b']).toBe('C:\\\\Games');
      expect(config.values['c']).toBe('D:\\Emu\\');
    });

    it('keeps a UNC libretro_directory a UNC path', () => {
      const config = parseRetroArchConfig('libretro_directory = "\\\\NAS\\retro\\cores"');
      expect(config.values['libretro_directory']).toBe('\\\\NAS\\retro\\cores');
      expect(coresDirFor(root, config)).toBe('\\\\NAS\\retro\\cores');
    });

    it('ends a quoted value at the next quote, as RetroArch does', () => {
      const config = parseRetroArchConfig('a = "say "hi""\nb = "unterminated');
      expect(config.values['a']).toBe('say ');
      expect(config.values['b']).toBe('unterminated');
    });

    it('ignores junk rather than failing the file', () => {
      const config = parseRetroArchConfig('= orphan\n   \nkey_with_no_value =\n');
      expect(config.values['key_with_no_value']).toBe('');
      expect(configValue(config, 'key_with_no_value')).toBeUndefined();
    });
  });

  describe('coresDirFor — the live bug this exists to fix', () => {
    it('falls back to <root>/cores with no config at all', () => {
      // §21's assumption, now a fallback: no config must change nothing.
      expect(coresDirFor(root)).toBe('C:\\RetroArch-Win64\\cores');
      expect(coresDirFor(root, parseRetroArchConfig(''))).toBe('C:\\RetroArch-Win64\\cores');
    });

    it('resolves RetroArch’s own ":" base-directory token', () => {
      // What a stock Windows install actually writes. Reading this literally
      // would resolve an ordinary install to a nonsense path.
      const config = parseRetroArchConfig('libretro_directory = ":\\cores"');
      expect(coresDirFor(root, config)).toBe('C:\\RetroArch-Win64\\cores');
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = ":/cores"'))).toBe(
        'C:\\RetroArch-Win64\\cores',
      );
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = ":"'))).toBe(root);
    });

    it('honours a genuinely moved cores folder — the whole point', () => {
      const config = parseRetroArchConfig('libretro_directory = "E:\\emulation\\cores"');
      expect(coresDirFor(root, config)).toBe('E:\\emulation\\cores');
    });

    it('keeps forward slashes exactly as RetroArch wrote them', () => {
      const config = parseRetroArchConfig('libretro_directory = "D:/Emulators Stuff/cores"');
      expect(coresDirFor(root, config)).toBe('D:/Emulators Stuff/cores');
    });

    it('resolves a relative path against the install root', () => {
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = "mycores"'))).toBe(
        'C:\\RetroArch-Win64\\mycores',
      );
      expect(
        coresDirFor(root, parseRetroArchConfig('libretro_directory = "..\\shared\\cores"')),
      ).toBe('C:\\RetroArch-Win64\\..\\shared\\cores');
    });

    it('treats "default" and an empty value as unset', () => {
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = "default"'))).toBe(
        'C:\\RetroArch-Win64\\cores',
      );
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = ""'))).toBe(
        'C:\\RetroArch-Win64\\cores',
      );
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = "   "'))).toBe(
        'C:\\RetroArch-Win64\\cores',
      );
    });

    it('drops a trailing separator so two spellings are one folder', () => {
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = "E:\\cores\\"'))).toBe(
        'E:\\cores',
      );
      expect(coresDirFor('C:\\RetroArch-Win64\\', parseRetroArchConfig(''))).toBe(
        'C:\\RetroArch-Win64\\cores',
      );
    });

    it('resolves ~ against the install root rather than leaving it literal', () => {
      // A pure function cannot know a home directory; a literal "~" folder is
      // the one answer guaranteed to be wrong.
      expect(coresDirFor(root, parseRetroArchConfig('libretro_directory = "~/cores"'))).toBe(
        'C:\\RetroArch-Win64\\cores',
      );
    });
  });

  describe('systemDirFor and coreInfoDirFor', () => {
    it('reports RetroArch’s BIOS folder when it names one', () => {
      const config = parseRetroArchConfig('system_directory = "D:/Emulators Stuff/BIOS"');
      expect(systemDirFor(root, config)).toBe('D:/Emulators Stuff/BIOS');
    });

    it('is undefined when it names none — nothing to offer', () => {
      expect(systemDirFor(root)).toBeUndefined();
      expect(
        systemDirFor(root, parseRetroArchConfig('system_directory = "default"')),
      ).toBeUndefined();
      expect(systemDirFor(root, parseRetroArchConfig(''))).toBeUndefined();
    });

    it('finds the info folder, defaulting beside the exe', () => {
      expect(coreInfoDirFor(root)).toBe('C:\\RetroArch-Win64\\info');
      expect(coreInfoDirFor(root, parseRetroArchConfig('libretro_info_path = ":\\info"'))).toBe(
        'C:\\RetroArch-Win64\\info',
      );
      expect(coreInfoDirFor(root, parseRetroArchConfig('libretro_info_path = "E:\\info"'))).toBe(
        'E:\\info',
      );
    });
  });

  describe('resolveConfigPath and sameSystemDir', () => {
    it('answers undefined for anything unset', () => {
      expect(resolveConfigPath(root, undefined)).toBeUndefined();
      expect(resolveConfigPath(root, '')).toBeUndefined();
      expect(resolveConfigPath(root, '  ')).toBeUndefined();
      expect(resolveConfigPath(root, 'DEFAULT')).toBeUndefined();
    });

    it('keeps a drive root absolute', () => {
      expect(resolveConfigPath(root, 'D:\\')).toBe('D:\\');
      expect(resolveConfigPath(root, 'D:/BIOS/')).toBe('D:/BIOS');
    });

    it('compares folders the way Windows does', () => {
      expect(sameSystemDir('D:/Emulators Stuff/BIOS', 'D:\\Emulators Stuff\\BIOS')).toBe(true);
      expect(sameSystemDir('D:\\BIOS\\', 'd:\\bios')).toBe(true);
      expect(sameSystemDir('D:\\BIOS', 'D:\\BIOS2')).toBe(false);
      expect(sameSystemDir(undefined, 'D:\\BIOS')).toBe(false);
      expect(sameSystemDir('D:\\BIOS', undefined)).toBe(false);
    });
  });

  describe('sortsSavesByCore', () => {
    // Getting this backwards does not lose a save, it hides every one of them:
    // RetroArch looks in `<saveDir>/<core>/` instead of `<saveDir>/`.
    it("reads RetroArch's own default — on — when the key is absent", () => {
      expect(sortsSavesByCore()).toBe(true);
      expect(sortsSavesByCore(parseRetroArchConfig('menu_driver = ozone'))).toBe(true);
    });

    it('is off only for an explicit "false"', () => {
      expect(sortsSavesByCore(parseRetroArchConfig('sort_savefiles_enable = "false"'))).toBe(false);
      expect(sortsSavesByCore(parseRetroArchConfig('sort_savefiles_enable = false'))).toBe(false);
      expect(sortsSavesByCore(parseRetroArchConfig('sort_savefiles_enable = "true"'))).toBe(true);
      // Anything the app cannot read as "off" stays on, matching the default.
      expect(sortsSavesByCore(parseRetroArchConfig('sort_savefiles_enable = ""'))).toBe(true);
    });
  });
});
