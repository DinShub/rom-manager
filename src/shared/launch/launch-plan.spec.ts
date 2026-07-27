import type { BiosCoverage } from '../bios/bios-coverage';
import { biosRequirementsForSystem } from '../bios/bios-table';
import {
  biosLaunchGate,
  defaultEmulatorConfig,
  distinctCores,
  emulatorPathOutcome,
  findSystemCoverage,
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
      expect(defaultEmulatorConfig('gba', 'retroarch')).toEqual({ system: 'gba', kind: 'retroarch' });
    });
    it('returns nothing for RetroArch on a standalone-only system, or for custom', () => {
      expect(defaultEmulatorConfig('ps2', 'retroarch')).toBeUndefined();
      expect(defaultEmulatorConfig('gba', 'custom')).toBeUndefined();
    });
  });

  describe('biosLaunchGate', () => {
    const present = (system: string): BiosCoverage => ({
      system,
      entries: biosRequirementsForSystem(system).map((requirement) => ({
        requirement,
        status: 'present',
      })),
      satisfied: true,
      missingRequired: [],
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
      const requirements = biosRequirementsForSystem('dreamcast');
      const flash = requirements.find((entry) => entry.filename === 'dc_flash.bin')!;
      const coverage: BiosCoverage = {
        system: 'dreamcast',
        entries: requirements.map((requirement) => ({
          requirement,
          status: requirement.filename === 'dc_flash.bin' ? 'missing' : 'present',
        })),
        satisfied: false,
        missingRequired: [flash],
      };
      const gate = biosLaunchGate('dreamcast', 'retroarch', coverage);
      expect(gate.blocked).toBe(true);
      expect(gate.missing.map((entry) => entry.filename)).toContain('dc_flash.bin');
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
      expect(emulatorPathOutcome({ kind: 'custom', customExecutableExists: false })).toBe('custom-missing');
    });

    it('passes RetroArch when its exe was found (managed or user folder)', () => {
      expect(emulatorPathOutcome({ kind: 'retroarch', retroarchExeFound: true })).toBe('ok');
    });

    it('flags a user-set RetroArch folder that has no retroarch.exe', () => {
      expect(
        emulatorPathOutcome({ kind: 'retroarch', retroarchExeFound: false, userRetroarchDirBroken: true }),
      ).toBe('user-retroarch-missing');
    });

    it('asks for preparation when managed RetroArch is simply not downloaded', () => {
      expect(
        emulatorPathOutcome({ kind: 'retroarch', retroarchExeFound: false, userRetroarchDirBroken: false }),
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
