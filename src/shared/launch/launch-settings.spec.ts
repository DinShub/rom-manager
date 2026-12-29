import {
  applyLaunchPatch,
  defaultLaunchSettings,
  emulatorConfigFor,
  normaliseEmulatorConfig,
  normaliseLaunchSettings,
  retroarchExeName,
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
      expect(
        normaliseLaunchSettings({ retroarchDir: 'relative\\ra' }).retroarchDir,
      ).toBeUndefined();
      expect(normaliseLaunchSettings({ retroarchDir: '   ' }).retroarchDir).toBeUndefined();
    });

    it('records an external install only alongside a folder (§21.2)', () => {
      expect(
        normaliseLaunchSettings({ retroarchDir: 'C:\\RA', retroarchSource: 'external' })
          .retroarchSource,
      ).toBe('external');
      // Managed is the default and is never written out; anything else is junk.
      expect(
        normaliseLaunchSettings({ retroarchDir: 'C:\\RA', retroarchSource: 'managed' })
          .retroarchSource,
      ).toBeUndefined();
      expect(
        normaliseLaunchSettings({ retroarchDir: 'C:\\RA', retroarchSource: 'wat' }).retroarchSource,
      ).toBeUndefined();
      // With no folder there is nothing for the flag to describe.
      expect(
        normaliseLaunchSettings({ retroarchSource: 'external' }).retroarchSource,
      ).toBeUndefined();
    });

    it('keeps a valid custom emulator and drops one with no executable', () => {
      const settings = normaliseLaunchSettings({
        emulators: {
          ps2: {
            system: 'ps2',
            kind: 'custom',
            executablePath: 'C:\\PCSX2\\pcsx2.exe',
            argsTemplate: '%ROM%',
          },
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
      expect(
        normaliseEmulatorConfig('ps2', { kind: 'custom', executablePath: 'pcsx2.exe' }),
      ).toBeUndefined();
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
        setEmulator: {
          system: 'ps2',
          kind: 'custom',
          executablePath: 'C:\\x\\pcsx2.exe',
          argsTemplate: '%ROM%',
        },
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

    it('claims an install as the user\u2019s only on an explicit pick (§21.2)', () => {
      const external = applyLaunchPatch(defaultLaunchSettings(), {
        retroarchDir: 'C:\\Games\\RetroArch',
        retroarchSource: 'external',
      });
      expect(external.retroarchSource).toBe('external');
      // Moving the managed folder afterwards is not a claim of ownership, so the
      // flag goes back to managed rather than quietly sticking.
      expect(
        applyLaunchPatch(external, { retroarchDir: 'D:\\RA' }).retroarchSource,
      ).toBeUndefined();
      // Clearing the folder (the §17.4 recovery) returns to the managed default.
      expect(applyLaunchPatch(external, { retroarchDir: '' }).retroarchSource).toBeUndefined();
      // An unrelated patch leaves it alone.
      expect(applyLaunchPatch(external, { defaultKind: 'custom' }).retroarchSource).toBe(
        'external',
      );
    });

    describe('a renamed RetroArch is remembered by name (M27)', () => {
      const renamed = applyLaunchPatch(defaultLaunchSettings(), {
        retroarchDir: 'C:\\Games\\RetroArch',
        retroarchSource: 'external',
        retroarchExe: 'C:\\Games\\RetroArch\\retroarch_nightly.exe',
      });

      it('keeps the picked file name, so the lookup asks for it and not retroarch.exe', () => {
        expect(renamed.retroarchExe).toBe('retroarch_nightly.exe');
        expect(retroarchExeName(renamed)).toBe('retroarch_nightly.exe');
        // It survives the round trip through settings.json.
        expect(retroarchExeName(normaliseLaunchSettings(JSON.parse(JSON.stringify(renamed))))).toBe(
          'retroarch_nightly.exe',
        );
      });

      it('looks for retroarch.exe everywhere else', () => {
        expect(retroarchExeName(defaultLaunchSettings())).toBe('retroarch.exe');
        // The default name is never written out.
        const plain = applyLaunchPatch(defaultLaunchSettings(), {
          retroarchDir: 'C:\\RA',
          retroarchSource: 'external',
          retroarchExe: 'C:\\RA\\RetroArch.EXE',
        });
        expect(plain.retroarchExe).toBeUndefined();
        // A managed install is always retroarch.exe, whatever a hand edit says.
        expect(
          retroarchExeName(
            normaliseLaunchSettings({ retroarchDir: 'C:\\RA', retroarchExe: 'x.exe' }),
          ),
        ).toBe('retroarch.exe');
      });

      it('forgets the name when the folder changes without one', () => {
        expect(applyLaunchPatch(renamed, { retroarchDir: 'D:\\RA' }).retroarchExe).toBeUndefined();
        expect(applyLaunchPatch(renamed, { retroarchDir: '' }).retroarchExe).toBeUndefined();
        expect(applyLaunchPatch(renamed, { defaultKind: 'custom' }).retroarchExe).toBe(
          'retroarch_nightly.exe',
        );
      });
    });

    it('does not store an invalid custom upsert', () => {
      const after = applyLaunchPatch(defaultLaunchSettings(), {
        setEmulator: { system: 'ps2', kind: 'custom' }, // no executable
      });
      expect(after.emulators['ps2']).toBeUndefined();
    });
  });
});
