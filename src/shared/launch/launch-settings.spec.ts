import {
  applyLaunchPatch,
  defaultLaunchSettings,
  emulatorConfigFor,
  normaliseEmulatorConfig,
  normaliseLaunchSettings,
} from './launch-settings';

describe('launch settings (§11.1, task 13.1)', () => {
  it('defaults to managed RetroArch with no overrides', () => {
    const settings = defaultLaunchSettings();
    expect(settings.defaultKind).toBe('retroarch');
    expect(settings.emulators).toEqual({});
    expect(settings.retroarchDir).toBeUndefined();
  });

  describe('normaliseLaunchSettings', () => {
    it('coerces junk to the defaults', () => {
      expect(normaliseLaunchSettings(undefined)).toEqual(defaultLaunchSettings());
      expect(normaliseLaunchSettings('nonsense')).toEqual(defaultLaunchSettings());
      expect(normaliseLaunchSettings({ defaultKind: 'wat' }).defaultKind).toBe('retroarch');
    });

    it('keeps an absolute retroarchDir and drops a relative one', () => {
      expect(normaliseLaunchSettings({ retroarchDir: 'C:\\RA' }).retroarchDir).toBe('C:\\RA');
      expect(normaliseLaunchSettings({ retroarchDir: 'relative\\ra' }).retroarchDir).toBeUndefined();
      expect(normaliseLaunchSettings({ retroarchDir: '   ' }).retroarchDir).toBeUndefined();
    });

    it('keeps a valid custom emulator and drops one with no executable', () => {
      const settings = normaliseLaunchSettings({
        emulators: {
          ps2: { system: 'ps2', kind: 'custom', executablePath: 'C:\\PCSX2\\pcsx2.exe', argsTemplate: '%ROM%' },
          gc: { system: 'gc', kind: 'custom' }, // no executable — dropped
          '': { system: '', kind: 'retroarch' }, // empty key — dropped
        },
      });
      expect(Object.keys(settings.emulators)).toEqual(['ps2']);
      expect(settings.emulators['ps2']?.executablePath).toBe('C:\\PCSX2\\pcsx2.exe');
    });

    it('keeps a retroarch override even with no core (falls back to the table default)', () => {
      const settings = normaliseLaunchSettings({
        emulators: { gba: { system: 'gba', kind: 'retroarch' } },
      });
      expect(settings.emulators['gba']).toEqual({ system: 'gba', kind: 'retroarch' });
    });
  });

  describe('normaliseEmulatorConfig', () => {
    it('rejects a custom config without an absolute executable', () => {
      expect(normaliseEmulatorConfig('ps2', { kind: 'custom', executablePath: 'pcsx2.exe' })).toBeUndefined();
      expect(normaliseEmulatorConfig('ps2', { kind: 'custom' })).toBeUndefined();
    });

    it('defaults a custom args template to the bare %ROM%', () => {
      const config = normaliseEmulatorConfig('ps2', {
        kind: 'custom',
        executablePath: 'C:\\x\\pcsx2.exe',
      });
      expect(config?.argsTemplate).toBe('%ROM%');
    });

    it('filters extraArgs to non-empty strings', () => {
      const config = normaliseEmulatorConfig('gba', {
        kind: 'retroarch',
        extraArgs: ['--fullscreen', '', 3, '  '],
      });
      expect(config?.extraArgs).toEqual(['--fullscreen']);
    });
  });

  describe('applyLaunchPatch', () => {
    it('upserts a per-system emulator and makes its kind the new default (§11.5)', () => {
      const before = defaultLaunchSettings();
      const after = applyLaunchPatch(before, {
        setEmulator: { system: 'ps2', kind: 'custom', executablePath: 'C:\\x\\pcsx2.exe', argsTemplate: '%ROM%' },
      });
      expect(after.emulators['ps2']?.kind).toBe('custom');
      expect(after.defaultKind).toBe('custom');
    });

    it('an explicit defaultKind in the same patch wins over the upsert nudge', () => {
      const after = applyLaunchPatch(defaultLaunchSettings(), {
        defaultKind: 'retroarch',
        setEmulator: { system: 'ps2', kind: 'custom', executablePath: 'C:\\x\\pcsx2.exe' },
      });
      expect(after.defaultKind).toBe('retroarch');
    });

    it('forgets a per-system override', () => {
      const seeded = applyLaunchPatch(defaultLaunchSettings(), {
        setEmulator: { system: 'gba', kind: 'retroarch', core: 'vba_next' },
      });
      expect(emulatorConfigFor(seeded, 'gba')).toBeDefined();
      const after = applyLaunchPatch(seeded, { forgetEmulator: 'gba' });
      expect(emulatorConfigFor(after, 'gba')).toBeUndefined();
    });

    it('clears the retroarch folder with an empty string', () => {
      const seeded = applyLaunchPatch(defaultLaunchSettings(), { retroarchDir: 'C:\\RA' });
      expect(seeded.retroarchDir).toBe('C:\\RA');
      expect(applyLaunchPatch(seeded, { retroarchDir: '' }).retroarchDir).toBeUndefined();
    });

    it('does not store an invalid custom upsert', () => {
      const after = applyLaunchPatch(defaultLaunchSettings(), {
        setEmulator: { system: 'ps2', kind: 'custom' }, // no executable
      });
      expect(after.emulators['ps2']).toBeUndefined();
    });
  });
});
