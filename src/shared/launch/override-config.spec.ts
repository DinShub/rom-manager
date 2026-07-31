import { buildOverrideConfig, toConfigPath } from './override-config';

describe('override config (§11.4, task 13.5)', () => {
  it('names the BIOS root, never a per-system subfolder (§22.6, task 24.4)', () => {
    // §22.6 lets the *library* hold `BIOS/<system>/` folders; RetroArch's
    // `system_directory` is still one folder, and that is the root. The
    // subfolder layout is an input the app tolerates, not an output it produces.
    const cfg = buildOverrideConfig({ systemDir: 'D:\\Emulators Stuff\\BIOS' });
    expect(cfg).toContain('system_directory = "D:/Emulators Stuff/BIOS"');
    expect(cfg).not.toMatch(/system_directory = "[^"]*\/(psx|snes|dreamcast)"/);
  });

  it('points system_directory at the library BIOS folder', () => {
    const cfg = buildOverrideConfig({ systemDir: 'D:\\Emulators Stuff\\BIOS' });
    expect(cfg).toContain('system_directory = "D:/Emulators Stuff/BIOS"');
    expect(cfg.endsWith('\n')).toBe(true);
  });

  it('normalises backslashes to forward slashes so the cfg never escapes them', () => {
    expect(toConfigPath('C:\\RetroArch\\saves')).toBe('C:/RetroArch/saves');
  });

  it('emits save and state directories only when given', () => {
    const withSaves = buildOverrideConfig({
      systemDir: 'D:\\BIOS',
      saveDir: 'D:\\saves',
      stateDir: 'D:\\states',
    });
    expect(withSaves).toContain('savefile_directory = "D:/saves"');
    expect(withSaves).toContain('savestate_directory = "D:/states"');

    const bare = buildOverrideConfig({ systemDir: 'D:\\BIOS' });
    expect(bare).not.toContain('savefile_directory');
    expect(bare).not.toContain('savestate_directory');
  });

  it('drops a stray quote that would break the config line', () => {
    expect(toConfigPath('C:\\we"ird')).toBe('C:/weird');
  });
});
