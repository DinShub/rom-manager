import { launchCoverageForSystem } from '../bios/bios-coverage';
import type { BiosCoverage, LaunchBiosCoverage } from '../bios/bios-coverage';
import type { BiosFile, BiosInventory } from '../bios/bios-inventory';
import { biosRequirementsForSystem } from '../bios/bios-table';
import {
  BATCH_SCRIPT_REFUSAL,
  biosLaunchGate,
  defaultEmulatorConfig,
  distinctCores,
  emulatorPathOutcome,
  findSystemCoverage,
  isBatchScript,
  prepareTargets,
  resolveEmulator,
} from './launch-plan';
import { applyLaunchPatch, defaultLaunchSettings } from './launch-settings';

describe('launch plan (§11.5, task 13.7)', () => {
  describe('resolveEmulator', () => {
    it('prompts on first launch when nothing is configured', () => {
      const resolution = resolveEmulator(defaultLaunchSettings(), 'gba');
      expect(resolution.needsFirstLaunch).toBe(true);
      expect(resolution.config).toBeUndefined();
      expect(resolution.standalonePreferred).toBe(false);
      expect(resolution.recommendedCore).toBe('mgba');
    });

    it('returns the stored override without prompting', () => {
      const settings = applyLaunchPatch(defaultLaunchSettings(), {
        setEmulator: { system: 'gba', kind: 'retroarch', core: 'vba_next' },
      });
      const resolution = resolveEmulator(settings, 'gba');
      expect(resolution.needsFirstLaunch).toBe(false);
      expect(resolution.config?.core).toBe('vba_next');
    });

    it('flags a standalone-preferred system', () => {
      const resolution = resolveEmulator(defaultLaunchSettings(), 'ps2');
      expect(resolution.standalonePreferred).toBe(true);
      expect(resolution.recommendedCore).toBeUndefined();
    });
  });

  describe('defaultEmulatorConfig', () => {
    it('synthesises a bare RetroArch config for a managed system', () => {
      expect(defaultEmulatorConfig('gba', 'retroarch')).toEqual({
        system: 'gba',
        kind: 'retroarch',
      });
    });
    it('returns nothing for RetroArch on a standalone-only system, or for custom', () => {
      expect(defaultEmulatorConfig('ps2', 'retroarch')).toBeUndefined();
      expect(defaultEmulatorConfig('gba', 'custom')).toBeUndefined();
    });
  });

  describe('biosLaunchGate', () => {
    const BIOS = 'D:\\Emulators Stuff\\BIOS';
    const file = (relative: string, size: number, md5: string): BiosFile => ({
      path: `${BIOS}\\${relative}`,
      size,
      mtimeMs: 1,
      md5,
    });
    const inventory = (...files: BiosFile[]): BiosInventory => ({
      biosPath: BIOS,
      scannedAt: '2026-12-03T00:00:00.000Z',
      files,
    });
    const SCPH5501 = { size: 524288, md5: '490f666e1afb15b7362b406ed1cea246' };
    const DC_BOOT = { size: 2097152, md5: 'e10c53c2f8b90bab96ead2d368858623' };
    const DC_FLASH = { size: 131072, md5: '0a93f7940c455905bea6e392dfde92a4' };
    const gateFor = (system: string, ...files: BiosFile[]) =>
      biosLaunchGate(system, 'retroarch', launchCoverageForSystem(system, inventory(...files)));
    const present = (system: string): LaunchBiosCoverage => ({
      system,
      entries: biosRequirementsForSystem(system).map((requirement) => ({
        requirement,
        status: 'present',
      })),
      satisfied: true,
      missingRequired: [],
      misnamed: [],
      unverifiedLocation: [],
    });

    it('does not gate a system whose core needs no BIOS', () => {
      const gate = biosLaunchGate('gba', 'retroarch', undefined);
      expect(gate.required).toBe(false);
      expect(gate.blocked).toBe(false);
    });

    it('does not gate a custom emulator — BIOS are the user concern (§11.7)', () => {
      const gate = biosLaunchGate('psx', 'custom', undefined);
      expect(gate.required).toBe(false);
      expect(gate.blocked).toBe(false);
    });

    it('passes a needsBios system whose required BIOS are present', () => {
      const gate = biosLaunchGate('psx', 'retroarch', present('psx'));
      expect(gate.required).toBe(true);
      expect(gate.checked).toBe(true);
      expect(gate.satisfied).toBe(true);
      expect(gate.blocked).toBe(false);
    });

    it('blocks Dreamcast when dc_flash.bin is missing (§11.4, task 13.12)', () => {
      const gate = gateFor('dreamcast', file('dc_boot.bin', DC_BOOT.size, DC_BOOT.md5));
      expect(gate.blocked).toBe(true);
      expect(gate.missing.map((entry) => entry.filename)).toEqual(['dc_flash.bin']);
    });

    describe('what the core can actually load (review 2026-12, M26)', () => {
      it('passes a correctly named BIOS at the top of the BIOS folder, with nothing to note', () => {
        const gate = gateFor('psx', file('scph5501.bin', SCPH5501.size, SCPH5501.md5));
        expect(gate.blocked).toBe(false);
        expect(gate.misnamed).toEqual([]);
        expect(gate.unverifiedLocation).toEqual([]);
      });

      it('blocks on a misnamed BIOS — the core looks it up by name — and names the rename', () => {
        // The collection view counts this one as owned; the core will not find it.
        const gate = gateFor('psx', file('playstation.bin', SCPH5501.size, SCPH5501.md5));
        expect(gate.blocked).toBe(true);
        expect(gate.satisfied).toBe(false);
        expect(gate.misnamed).toEqual([
          expect.objectContaining({
            presentAs: 'playstation.bin',
            path: `${BIOS}\\playstation.bin`,
            requirement: expect.objectContaining({ filename: 'scph5501.bin' }),
          }),
        ]);
      });

      it('does not block on a misnamed file when another member of its group is loadable', () => {
        const gate = gateFor(
          'psx',
          file('playstation.bin', SCPH5501.size, SCPH5501.md5),
          file('scph5502.bin', 524288, '32736f17079d0b2b7024407c39bd3050'),
        );
        expect(gate.blocked).toBe(false);
        expect(gate.misnamed).toEqual([]);
      });

      it('counts a subfolder copy — a false block is worse than a miss — but flags where it is', () => {
        const gate = gateFor(
          'dreamcast',
          file('dc\\dc_boot.bin', DC_BOOT.size, DC_BOOT.md5),
          file('dc\\dc_flash.bin', DC_FLASH.size, DC_FLASH.md5),
        );
        expect(gate.blocked).toBe(false);
        expect(gate.unverifiedLocation.map((entry) => entry.path)).toEqual([
          `${BIOS}\\dc\\dc_boot.bin`,
          `${BIOS}\\dc\\dc_flash.bin`,
        ]);
      });

      it('needs no note when a top-level copy exists beside the subfolder one', () => {
        const gate = gateFor(
          'psx',
          file('psx\\scph5501.bin', SCPH5501.size, SCPH5501.md5),
          file('scph5501.bin', SCPH5501.size, SCPH5501.md5),
        );
        expect(gate.blocked).toBe(false);
        expect(gate.unverifiedLocation).toEqual([]);
      });
    });

    it('cannot verify a needsBios system the table does not cover — warns, not blocks', () => {
      // Saturn needs a BIOS but the Phase 12 table has no saturn entries.
      const gate = biosLaunchGate('saturn', 'retroarch', undefined);
      expect(gate.required).toBe(true);
      expect(gate.checked).toBe(false);
      expect(gate.blocked).toBe(false);
    });
  });

  describe('prepareTargets', () => {
    it('picks the recommended core for each present managed system', () => {
      const targets = prepareTargets(defaultLaunchSettings(), ['gba', 'snes', 'psx']);
      expect(targets).toEqual([
        { system: 'gba', core: 'mgba' },
        { system: 'snes', core: 'snes9x' },
        { system: 'psx', core: 'swanstation' },
      ]);
    });

    it('skips standalone-only systems and user-custom systems', () => {
      const settings = applyLaunchPatch(defaultLaunchSettings(), {
        setEmulator: { system: 'gba', kind: 'custom', executablePath: 'C:\\x\\mgba.exe' },
      });
      const targets = prepareTargets(settings, ['gba', 'ps2', 'snes']);
      expect(targets.map((target) => target.system)).toEqual(['snes']); // gba custom, ps2 standalone
    });

    it('honours a per-system core override and dedupes cores', () => {
      const settings = applyLaunchPatch(defaultLaunchSettings(), {
        setEmulator: { system: 'psx', kind: 'retroarch', core: 'pcsx_rearmed' },
      });
      const targets = prepareTargets(settings, ['genesis', 'megadrive', 'psx', 'psx']);
      expect(targets).toEqual([
        { system: 'genesis', core: 'genesis_plus_gx' },
        { system: 'megadrive', core: 'genesis_plus_gx' },
        { system: 'psx', core: 'pcsx_rearmed' },
      ]);
      expect(distinctCores(targets)).toEqual(['genesis_plus_gx', 'pcsx_rearmed']);
    });
  });

  describe('emulatorPathOutcome (§17.4, task 15.4)', () => {
    it('passes a custom emulator whose executable exists', () => {
      expect(emulatorPathOutcome({ kind: 'custom', customExecutableExists: true })).toBe('ok');
    });

    it('flags a custom emulator whose executable is gone', () => {
      expect(emulatorPathOutcome({ kind: 'custom', customExecutableExists: false })).toBe(
        'custom-missing',
      );
    });

    it('refuses a .bat/.cmd custom emulator — it cannot be spawned without a shell (M22)', () => {
      for (const script of [
        'C:\\Emu\\run.bat',
        'C:\\Emu\\RUN.CMD',
        'C:\\Emu\\run.bat. ',
        'C:\\Emu\\go.Cmd',
      ]) {
        expect(
          emulatorPathOutcome({
            kind: 'custom',
            customExecutableExists: true,
            customExecutablePath: script,
          }),
          script,
        ).toBe('custom-script');
      }
      expect(BATCH_SCRIPT_REFUSAL).toMatch(/\.exe/);
    });

    it('lets an .exe or a .com through — both spawn directly', () => {
      for (const program of [
        'C:\\Emu\\dolphin.exe',
        'C:\\Emu\\dosbox.com',
        'C:\\Emu\\batch-tools\\emu.exe',
      ]) {
        expect(
          emulatorPathOutcome({
            kind: 'custom',
            customExecutableExists: true,
            customExecutablePath: program,
          }),
          program,
        ).toBe('ok');
      }
      expect(isBatchScript('C:\\Emu\\combat.exe')).toBe(false);
    });

    it('still says missing first for a script that is not there', () => {
      expect(
        emulatorPathOutcome({
          kind: 'custom',
          customExecutableExists: false,
          customExecutablePath: 'C:\\x.bat',
        }),
      ).toBe('custom-missing');
    });

    it('passes RetroArch when its exe was found (managed or user folder)', () => {
      expect(emulatorPathOutcome({ kind: 'retroarch', retroarchExeFound: true })).toBe('ok');
    });

    it('flags a user-set RetroArch folder that has no retroarch.exe', () => {
      expect(
        emulatorPathOutcome({
          kind: 'retroarch',
          retroarchExeFound: false,
          userRetroarchDirBroken: true,
        }),
      ).toBe('user-retroarch-missing');
    });

    it('asks for preparation when managed RetroArch is simply not downloaded', () => {
      expect(
        emulatorPathOutcome({
          kind: 'retroarch',
          retroarchExeFound: false,
          userRetroarchDirBroken: false,
        }),
      ).toBe('needs-preparation');
    });
  });

  describe('findSystemCoverage', () => {
    it('finds a coverage row case-insensitively', () => {
      const coverages: BiosCoverage[] = [
        { system: 'psx', entries: [], satisfied: true, missingRequired: [] },
      ];
      expect(findSystemCoverage(coverages, 'PSX')?.system).toBe('psx');
      expect(findSystemCoverage(coverages, 'gba')).toBeUndefined();
    });
  });
});
