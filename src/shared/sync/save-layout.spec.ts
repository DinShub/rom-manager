import type { CoreInfoIndex } from '../launch/core-info';
import {
  MUOS_SAVE_ROOT,
  coreFolderName,
  defaultSharedSavesPath,
  describeCoreMismatch,
  describeGameSaves,
  joinSavesToLibrary,
  knowsCoreFolder,
  saveBasenameOf,
  saveDirsFor,
  savePathsFor,
} from './save-layout';
import type { SaveJoinGame, SaveListingEntry } from './save-layout';

/**
 * The real `.info` fields, copied from the managed install on this machine —
 * `display_name` and `corename` differ, which is the whole point of these tests.
 */
const INFO: CoreInfoIndex = {
  mgba: {
    core: 'mgba',
    displayName: 'Nintendo - Game Boy Advance (mGBA)',
    coreName: 'mGBA',
  },
  genesis_plus_gx: {
    core: 'genesis_plus_gx',
    displayName: 'Sega - MS/GG/MD/CD (Genesis Plus GX)',
    coreName: 'Genesis Plus GX',
  },
  // An install whose info file was half written: no `corename` to read.
  nestopia: { core: 'nestopia', displayName: 'Nintendo - NES / Famicom (Nestopia)' },
};

describe('the save layout join (§23.2, task 27.3)', () => {
  describe('the directory join', () => {
    it('splits a shared folder into muOS file/ and state/', () => {
      expect(saveDirsFor('D:/Games/Saves')).toEqual({
        root: 'D:/Games/Saves',
        saveDir: 'D:/Games/Saves/file',
        stateDir: 'D:/Games/Saves/state',
      });
    });

    it('takes Windows separators and a trailing slash as they come', () => {
      expect(saveDirsFor('D:\\Games\\Saves\\').saveDir).toBe('D:/Games/Saves/file');
    });

    it('defaults the shared folder to <library>/Saves, beside the ROMs', () => {
      expect(defaultSharedSavesPath('D:\\Emulators Stuff')).toBe('D:/Emulators Stuff/Saves');
    });

    it('names the same two children the device does', () => {
      const device = `${MUOS_SAVE_ROOT}/file`;
      expect(saveDirsFor(MUOS_SAVE_ROOT).saveDir).toBe(device);
    });
  });

  describe('the core-folder join', () => {
    it('uses corename, not display_name — verified against RetroArch itself', () => {
      // RetroArch logs `Redirecting save file to ".../probe-saves/mGBA/…"` and
      // creates `mGBA/`. `display_name` would have produced
      // "Nintendo - Game Boy Advance (mGBA)" and never met the handheld.
      expect(coreFolderName('mgba', INFO)).toBe('mGBA');
      expect(coreFolderName('genesis_plus_gx', INFO)).toBe('Genesis Plus GX');
    });

    it('falls back to the basename and admits it is a guess', () => {
      expect(coreFolderName('mgba')).toBe('mgba');
      expect(knowsCoreFolder('mgba')).toBe(false);
      expect(knowsCoreFolder('mgba', INFO)).toBe(true);
      // Present in the index but with no corename to read.
      expect(knowsCoreFolder('nestopia', INFO)).toBe(false);
      expect(coreFolderName('nestopia', INFO)).toBe('nestopia');
    });

    it('predicts the exact paths a launch will produce, without launching', () => {
      expect(
        savePathsFor({
          sharedRoot: 'D:/Games/Saves',
          core: 'mgba',
          basename: 'Advance Wars (USA)',
          info: INFO,
        }),
      ).toEqual({
        coreFolder: 'mGBA',
        predicted: true,
        savePath: 'D:/Games/Saves/file/mGBA/Advance Wars (USA).srm',
        statePath: 'D:/Games/Saves/state/mGBA/Advance Wars (USA).state',
      });
    });
  });

  describe('the basename join', () => {
    it('strips the suffixes RetroArch adds, and only those', () => {
      expect(saveBasenameOf('Advance Wars (USA).srm')).toBe('Advance Wars (USA)');
      expect(saveBasenameOf('Advance Wars (USA).state')).toBe('Advance Wars (USA)');
      expect(saveBasenameOf('Advance Wars (USA).state3')).toBe('Advance Wars (USA)');
      // muOS writes this on every exit (`savestate_auto_save`).
      expect(saveBasenameOf('Advance Wars (USA).state.auto')).toBe('Advance Wars (USA)');
      // And the thumbnail beside it (`savestate_thumbnail_enable`).
      expect(saveBasenameOf('Advance Wars (USA).state.auto.png')).toBe('Advance Wars (USA)');
    });

    it('leaves a dot inside a ROM name alone', () => {
      // A generic "drop the last extension" would make this `Mr`.
      expect(saveBasenameOf('Mr. Do!.srm')).toBe('Mr. Do!');
      expect(saveBasenameOf('Sonic 3 & Knuckles')).toBe('Sonic 3 & Knuckles');
    });
  });
});

describe('joining saves to the library (§23.9, task 27.3)', () => {
  const games: readonly SaveJoinGame[] = [
    {
      system: 'gba',
      basename: 'Advance Wars (USA)',
      romPath: 'D:/L/Roms/gba/aw.gba',
      core: 'mgba',
    },
    {
      system: 'snes',
      basename: 'Super Metroid (Japan, USA)',
      romPath: 'D:/L/Roms/snes/sm.sfc',
      core: 'snes9x',
    },
  ];

  const entry = (over: Partial<SaveListingEntry>): SaveListingEntry => ({
    kind: 'save',
    coreFolder: 'mGBA',
    path: 'D:/Saves/file/mGBA/Advance Wars (USA).srm',
    fileName: 'Advance Wars (USA).srm',
    sizeBytes: 65_536,
    mtimeMs: 1_700_000_000_000,
    ...over,
  });

  it('counts saves and states per game, keeping the newest write', () => {
    const join = joinSavesToLibrary(
      games,
      [
        entry({}),
        entry({
          kind: 'state',
          coreFolder: 'mGBA',
          fileName: 'Advance Wars (USA).state',
          mtimeMs: 1_700_000_500_000,
        }),
        entry({ kind: 'state', coreFolder: 'mGBA', fileName: 'Advance Wars (USA).state.auto' }),
      ],
      { info: INFO },
    );

    expect(join.matched).toHaveLength(1);
    expect(join.matched[0]).toMatchObject({
      system: 'gba',
      basename: 'Advance Wars (USA)',
      saveCount: 1,
      stateCount: 2,
      lastWrittenMs: 1_700_000_500_000,
      coreFolders: ['mGBA'],
    });
    expect(join.orphans).toEqual([]);
    expect(join.coreMismatches).toEqual([]);
  });

  it('reports a save whose basename matches no game, and never deletes it', () => {
    const join = joinSavesToLibrary(games, [entry({ fileName: 'Renamed Game (USA).srm' })], {
      info: INFO,
    });
    expect(join.matched).toEqual([]);
    expect(join.orphans).toEqual([
      {
        kind: 'save',
        coreFolder: 'mGBA',
        fileName: 'Renamed Game (USA).srm',
        basename: 'Renamed Game (USA)',
        sizeBytes: 65_536,
        mtimeMs: 1_700_000_000_000,
      },
    ]);
  });

  it('catches the second join before it splits a history', () => {
    // The handheld played this on gpSP; this PC would use mGBA.
    const join = joinSavesToLibrary(games, [entry({ coreFolder: 'gpSP' })], { info: INFO });
    expect(join.coreMismatches).toEqual([
      {
        system: 'gba',
        basename: 'Advance Wars (USA)',
        romPath: 'D:/L/Roms/gba/aw.gba',
        expected: 'mGBA',
        found: 'gpSP',
        kind: 'save',
        fileName: 'Advance Wars (USA).srm',
      },
    ]);
    // The save still counts — it is the user's, and it is right there.
    expect(join.matched[0]?.saveCount).toBe(1);
  });

  it('never claims a mismatch it cannot stand behind', () => {
    // No `.info` to read, so the expected folder would be a guess (`mgba`), and
    // reporting the user's perfectly good `mGBA` folder as wrong would be the
    // app inventing a problem.
    const join = joinSavesToLibrary(games, [entry({ coreFolder: 'gpSP' })]);
    expect(join.coreMismatches).toEqual([]);
  });

  it('joins on a suffix nobody listed, through the whole file name', () => {
    const join = joinSavesToLibrary(
      [{ system: 'gba', basename: 'Advance Wars (USA).xyz', romPath: 'D:/L/x.gba' }],
      [entry({ fileName: 'Advance Wars (USA).xyz', coreFolder: '' })],
    );
    expect(join.matched).toHaveLength(1);
    expect(join.orphans).toEqual([]);
  });

  it('describes what a game has, and says nothing when it has nothing', () => {
    const join = joinSavesToLibrary(
      games,
      [entry({}), entry({ kind: 'state', fileName: 'Advance Wars (USA).state' })],
      { info: INFO },
    );
    expect(describeGameSaves(join.matched[0])).toBe('has a save · 1 savestate');
    expect(describeGameSaves(undefined)).toBeUndefined();
  });

  it('names both folders when it reports a mismatch, because the fix is a decision', () => {
    const join = joinSavesToLibrary(games, [entry({ coreFolder: 'gpSP' })], { info: INFO });
    const sentence = describeCoreMismatch(join.coreMismatches[0]!);
    expect(sentence).toContain('mGBA');
    expect(sentence).toContain('gpSP');
    expect(sentence).toContain('never meet');
  });

  it('handles an empty folder and an empty library without inventing anything', () => {
    expect(joinSavesToLibrary(games, [])).toEqual({
      matched: [],
      orphans: [],
      coreMismatches: [],
    });
    expect(joinSavesToLibrary([], [entry({})]).orphans).toHaveLength(1);
  });
});
