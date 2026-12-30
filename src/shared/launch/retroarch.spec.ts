import {
  DEFAULT_RETROARCH_VERSION,
  LIBRETRO_CORES_BASE,
  coreArchiveName,
  coreDllName,
  coreDownloadUrl,
  isCoreName,
  retroarchArchiveUrl,
  retroarchPlacementName,
} from './retroarch';

describe('RetroArch acquisition (§11.2–§11.3, tasks 13.3–13.4)', () => {
  it('names a core dll and its archive from the buildbot basename', () => {
    expect(coreDllName('mgba')).toBe('mgba_libretro.dll');
    expect(coreArchiveName('mgba')).toBe('mgba_libretro.dll.zip');
    expect(coreDllName('genesis_plus_gx')).toBe('genesis_plus_gx_libretro.dll');
  });

  it('takes a core name only when it cannot be a path', () => {
    for (const core of ['mgba', 'bsnes-jg', 'mednafen_psx_hw', 'fbalpha2012_cps1']) {
      expect(isCoreName(core), core).toBe(true);
    }
    for (const core of ['', '..', '../x', 'a/b', 'a\\b', 'C:x', '.hidden', 'x\0']) {
      expect(isCoreName(core), core).toBe(false);
    }
  });

  it('falls back to the default for a version that is not one', () => {
    expect(retroarchArchiveUrl('../../evil')).toBe(retroarchArchiveUrl());
  });

  it('builds the pinned RetroArch .7z URL from the stable tree', () => {
    expect(retroarchArchiveUrl('1.21.0')).toBe(
      'https://buildbot.libretro.com/stable/1.21.0/windows/x86_64/RetroArch.7z',
    );
  });

  it('builds a core .zip URL from the nightly-latest tree (§11.3)', () => {
    // Individual cores are only published under nightly, not per stable version —
    // this is where RetroArch's own core updater fetches from.
    expect(coreDownloadUrl('swanstation')).toBe(
      'https://buildbot.libretro.com/nightly/windows/x86_64/latest/swanstation_libretro.dll.zip',
    );
    expect(coreDownloadUrl('mgba')).toBe(`${LIBRETRO_CORES_BASE}/mgba_libretro.dll.zip`);
  });

  it('falls back to the default pinned version for the frontend', () => {
    expect(retroarchArchiveUrl()).toContain(`/stable/${DEFAULT_RETROARCH_VERSION}/`);
  });

  describe('placing a freshly unpacked install (M23)', () => {
    it('uses the archive’s own wrapper folder name, or RetroArch when it had none', () => {
      expect(retroarchPlacementName('RetroArch-Win64', [])).toBe('RetroArch-Win64');
      expect(retroarchPlacementName(undefined, ['saves'])).toBe('RetroArch');
    });

    it('never moves into a name already there — Windows compares without case', () => {
      expect(retroarchPlacementName('RetroArch-Win64', ['retroarch-win64'])).toBe(
        'RetroArch-Win64 (2)',
      );
      expect(
        retroarchPlacementName('RetroArch-Win64', ['RetroArch-Win64', 'RetroArch-Win64 (2)']),
      ).toBe('RetroArch-Win64 (3)');
    });
  });
});
