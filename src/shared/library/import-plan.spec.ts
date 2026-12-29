import type { ArchiveEntry, ArchiveListing } from '../archive/archive-listing';
import {
  importSystemOptions,
  isArchiveNativeExtensions,
  planImport,
  splitArchivePart,
} from './import-plan';
import type { ImportSource } from './import-plan';
import type { IndexedGame, LibraryIndex } from './library-index';
import type { SystemEntry } from './model';

const ROOT = 'D:/Lib';

interface SystemSpec {
  readonly key: string;
  readonly displayName?: string;
  readonly extensions: readonly string[];
  readonly games?: readonly { readonly name: string; readonly crc32?: string }[];
}

/** A minimal but well-formed index — enough for the planner, no scan needed. */
function makeIndex(specs: readonly SystemSpec[]): LibraryIndex {
  const systems: SystemEntry[] = [];
  const games: Record<string, IndexedGame[]> = {};
  for (const spec of specs) {
    systems.push({
      key: spec.key,
      displayName: spec.displayName ?? spec.key.toUpperCase(),
      romPath: `${ROOT}/Roms/${spec.key}`,
      mediaPath: `${ROOT}/Data/${spec.key}`,
      gamelistPath: `${ROOT}/gamelists/${spec.key}/gamelist.xml`,
      extensions: [...spec.extensions],
      scrapePlatform: spec.key,
      gameCount: spec.games?.length ?? 0,
      source: 'systeminfo',
    });
    games[spec.key] = (spec.games ?? []).map((game) => {
      const dot = game.name.lastIndexOf('.');
      return {
        system: spec.key,
        basename: dot > 0 ? game.name.slice(0, dot) : game.name,
        romPath: `${ROOT}/Roms/${spec.key}/${game.name}`,
        extension: dot > 0 ? game.name.slice(dot).toLowerCase() : '',
        romSize: 1000,
        romMtimeMs: 1,
        media: {},
        mediaMtimeMs: {},
        metadata: {},
        scrapeState: 'unscraped',
        ...(game.crc32 === undefined ? {} : { hashes: { crc32: game.crc32 } }),
      };
    });
  }
  return {
    schemaVersion: 3,
    rootPath: ROOT,
    revision: 'r1',
    scannedAt: '2026-07-26T00:00:00.000Z',
    systems,
    games,
    gameCount: Object.values(games).reduce((sum, list) => sum + list.length, 0),
    emptySystems: [],
    mediaOnlySystems: [],
    orphans: { media: [], gamelistEntries: [] },
    warnings: [],
  };
}

function bareFile(name: string, size = 2048): ImportSource {
  const dot = name.lastIndexOf('.');
  return { path: `C:/dl/${name}`, extension: dot > 0 ? name.slice(dot).toLowerCase() : '', size };
}

function entry(name: string, size: number, crc32?: string): ArchiveEntry {
  return {
    name,
    size,
    isDirectory: false,
    encrypted: false,
    ...(crc32 === undefined ? {} : { crc32 }),
  };
}

function archive(name: string, entries: ArchiveEntry[], encrypted = false): ImportSource {
  const listing: ArchiveListing = { entries, encrypted };
  const dot = name.lastIndexOf('.');
  return { path: `C:/dl/${name}`, extension: name.slice(dot).toLowerCase(), archive: listing };
}

describe('planImport — system resolution (task 14.3)', () => {
  it('auto-resolves an unambiguous bare ROM against the table', () => {
    const plan = planImport({
      index: makeIndex([]),
      sources: [bareFile('Advance Wars (USA).gba')],
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({ status: 'ready', system: 'gba', isNewSystem: true });
    expect(plan.items[0]?.destFileName).toBe('Advance Wars (USA).gba');
  });

  it('prefers the one library system that lists the extension', () => {
    // `.gg` is Game Gear and Master System in the table; a library with only
    // gamegear resolves it there without asking.
    const index = makeIndex([{ key: 'gamegear', extensions: ['.gg', '.bin', '.sms'] }]);
    const plan = planImport({ index, sources: [bareFile('Sonic (World).gg')] });
    expect(plan.items[0]).toMatchObject({
      status: 'ready',
      system: 'gamegear',
      isNewSystem: false,
    });
  });

  it('asks when an extension maps to several systems and none is in the library', () => {
    const plan = planImport({ index: makeIndex([]), sources: [bareFile('Sonic (World).gg')] });
    expect(plan.items[0]?.status).toBe('needs-system');
    expect(plan.items[0]?.candidates).toContain('gamegear');
    expect(plan.items[0]?.candidates).toContain('mastersystem');
  });

  it('always asks for an ambiguous disc/raw extension, even with one library match', () => {
    const index = makeIndex([{ key: 'psx', extensions: ['.cue', '.bin', '.chd'] }]);
    const plan = planImport({ index, sources: [bareFile('Final Fantasy VII (Disc 1).bin')] });
    expect(plan.items[0]?.status).toBe('needs-system');
  });

  it('marks a truly unknown extension unsupported', () => {
    const plan = planImport({ index: makeIndex([]), sources: [bareFile('mystery.qqq')] });
    expect(plan.items[0]?.status).toBe('unsupported');
  });

  it('honours a user override to a specific system', () => {
    const plan = planImport({
      index: makeIndex([]),
      sources: [bareFile('Final Fantasy VII (Disc 1).bin')],
      overrides: [{ path: 'C:/dl/Final Fantasy VII (Disc 1).bin', system: 'psx' }],
    });
    expect(plan.items[0]).toMatchObject({ status: 'ready', system: 'psx', isNewSystem: true });
  });
});

describe('planImport — archives (tasks 14.3–14.4)', () => {
  it('extracts a single inner ROM, keyed by the inner name', () => {
    const src = archive('pack.zip', [entry('Super Mario World (USA).sfc', 524288, 'aabbccdd')]);
    const plan = planImport({
      index: makeIndex([{ key: 'snes', extensions: ['.sfc', '.smc'] }]),
      sources: [src],
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({
      status: 'ready',
      system: 'snes',
      kind: 'extract',
      basename: 'Super Mario World (USA)',
      destFileName: 'Super Mario World (USA).sfc',
      crc32: 'aabbccdd',
    });
    expect(plan.items[0]?.files[0]).toMatchObject({
      entryName: 'Super Mario World (USA).sfc',
      role: 'rom',
    });
  });

  it('keeps a cue+bin disc set together as one game', () => {
    const src = archive('FF7.zip', [
      entry('Final Fantasy VII (Disc 1).cue', 200),
      entry('Final Fantasy VII (Disc 1).bin', 700_000_000, 'deadbeef'),
    ]);
    const plan = planImport({
      index: makeIndex([{ key: 'psx', extensions: ['.cue', '.bin'] }]),
      sources: [src],
    });
    expect(plan.items).toHaveLength(1);
    const item = plan.items[0]!;
    expect(item.basename).toBe('Final Fantasy VII (Disc 1)');
    expect(item.files.map((file) => file.destFileName)).toEqual([
      'Final Fantasy VII (Disc 1).cue',
      'Final Fantasy VII (Disc 1).bin',
    ]);
    // A .cue is ambiguous, so even one library match asks.
    expect(item.status).toBe('needs-system');
  });

  it('groups loose bare cue+bin files in one folder into a single game', () => {
    const plan = planImport({
      index: makeIndex([]),
      sources: [bareFile('Castlevania (USA).cue', 100), bareFile('Castlevania (USA).bin', 500_000)],
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]?.files.map((file) => file.destFileName)).toEqual([
      'Castlevania (USA).cue',
      'Castlevania (USA).bin',
    ]);
    expect(plan.items[0]?.kind).toBe('file');
    expect(plan.items[0]?.status).toBe('needs-system');
  });

  it('attaches multi-track bins to their sheet by name prefix', () => {
    const src = archive('MultiTrack.7z', [
      entry('Game (USA).cue', 200),
      entry('Game (USA) (Track 01).bin', 1000),
      entry('Game (USA) (Track 02).bin', 2000),
    ]);
    const plan = planImport({ index: makeIndex([]), sources: [src] });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]?.files).toHaveLength(3);
  });

  describe('members nothing recognises (review M10, warn never filter)', () => {
    it('keeps a TOSEC GDI’s numbered tracks, unknown extensions and all, with the sheet', () => {
      const src = archive('Shenmue.zip', [
        entry('Shenmue (1999)(Sega)(US)[!].gdi', 100),
        entry('track01.bin', 1000),
        entry('track02.raw', 2000),
        entry('track03.bin', 3000),
      ]);
      const plan = planImport({
        index: makeIndex([{ key: 'dreamcast', extensions: ['.gdi', '.cdi', '.chd'] }]),
        sources: [src],
        overrides: [{ path: src.path, system: 'dreamcast' }],
      });

      expect(plan.items).toHaveLength(1);
      expect(plan.items[0]?.status).toBe('ready');
      expect(plan.items[0]?.files.map((file) => file.destFileName)).toEqual([
        'Shenmue (1999)(Sega)(US)[!].gdi',
        'track01.bin',
        'track02.raw',
        'track03.bin',
      ]);
    });

    it('keeps every non-junk member of a lone sheet’s directory with the set', () => {
      const src = archive('Game.7z', [
        entry('Game.cue', 100),
        entry('Game.img', 1000),
        entry('Game.sbi', 10),
        entry('readme.txt', 5),
      ]);
      const plan = planImport({ index: makeIndex([]), sources: [src] });

      expect(plan.items).toHaveLength(1);
      expect(plan.items[0]?.files.map((file) => file.destFileName)).toEqual([
        'Game.cue',
        'Game.img',
        'Game.sbi',
      ]);
    });

    it('does not pull another system’s ROM into a lone sheet’s set', () => {
      const src = archive('Pack.7z', [
        entry('Game.cue', 100),
        entry('Game.bin', 1000),
        entry('Mario (USA).gba', 2048),
      ]);
      const plan = planImport({ index: makeIndex([]), sources: [src] });

      expect(plan.items.map((item) => item.files.map((file) => file.destFileName))).toEqual([
        ['Game.cue', 'Game.bin'],
        ['Mario (USA).gba'],
      ]);
    });

    it('leaves cartridge ROMs and artwork out of a disc set, however they are named', () => {
      const src = archive('Pack.7z', [
        entry('Game.cue', 100),
        entry('Game.bin', 1000),
        entry('Game 2.gba', 2048),
        entry('track01.gba', 2048),
        entry('cover.jpg', 50),
      ]);
      const plan = planImport({ index: makeIndex([]), sources: [src] });

      expect(plan.items[0]?.files.map((file) => file.destFileName)).toEqual([
        'Game.cue',
        'Game.bin',
      ]);
      expect(plan.items.find((item) => item.destFileName === 'cover.jpg')?.status).toBe(
        'unsupported',
      );
    });

    it('does not hand numbered tracks to one of two sheets, and ignores folder case', () => {
      const src = archive('Two.7z', [
        entry('One.cue', 100),
        entry('Two.cue', 100),
        entry('track01.bin', 1000),
      ]);
      const plan = planImport({ index: makeIndex([]), sources: [src] });
      expect(plan.items).toHaveLength(3);

      const cased = archive('Cased.7z', [entry('Disc/Game.cue', 100), entry('disc/Game.bin', 9)]);
      expect(planImport({ index: makeIndex([]), sources: [cased] }).items).toHaveLength(1);
    });

    it('surfaces an unrecognised member no set claims instead of dropping it', () => {
      const src = archive('Pack.zip', [
        entry('Mario (USA).gba', 2048, '22222222'),
        entry('Mario (USA).sav0', 64),
      ]);
      const plan = planImport({
        index: makeIndex([{ key: 'gba', extensions: ['.gba'] }]),
        sources: [src],
      });

      expect(plan.items.map((item) => [item.destFileName, item.status])).toEqual([
        ['Mario (USA).gba', 'ready'],
        ['Mario (USA).sav0', 'unsupported'],
      ]);
      expect(plan.items[1]?.detail).toContain('Mario (USA).sav0');
      expect(plan.summary.unsupported).toBe(1);
    });

    it('groups a loose TOSEC GDI with its numbered tracks too', () => {
      const plan = planImport({
        index: makeIndex([]),
        sources: [
          bareFile('Shenmue.gdi', 100),
          bareFile('track01.bin', 1000),
          bareFile('track02.raw', 2000),
        ],
      });

      expect(plan.items).toHaveLength(1);
      expect(plan.items[0]?.files.map((file) => file.destFileName)).toEqual([
        'Shenmue.gdi',
        'track01.bin',
        'track02.raw',
      ]);
    });

    it('still leaves loose files of other games alone beside a single `.cue`', () => {
      const plan = planImport({
        index: makeIndex([]),
        sources: [bareFile('Castlevania (USA).cue', 100), bareFile('Metroid (USA).gba', 500)],
      });

      expect(plan.items).toHaveLength(2);
    });
  });

  it('splits a multi-ROM pack into one game per ROM, each resolving itself', () => {
    const src = archive('Pack.7z', [
      entry('Sonic (USA).gen', 1024, '11111111'),
      entry('Mario (USA).gba', 2048, '22222222'),
    ]);
    const index = makeIndex([
      { key: 'genesis', extensions: ['.gen', '.md', '.bin'] },
      { key: 'gba', extensions: ['.gba'] },
    ]);
    const plan = planImport({ index, sources: [src] });
    expect(plan.items).toHaveLength(2);
    expect(plan.items.map((item) => item.system).sort()).toEqual(['gba', 'genesis']);
    expect(plan.items.every((item) => item.status === 'ready')).toBe(true);
  });

  it('copies an archive-native drop verbatim when the target is archive-native', () => {
    const src = archive('sf2.zip', [entry('sf2.01', 100), entry('sf2.02', 100)]);
    const plan = planImport({
      index: makeIndex([{ key: 'mame', extensions: ['.zip', '.7z'] }]),
      sources: [src],
      overrides: [{ path: 'C:/dl/sf2.zip', system: 'mame' }],
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({ status: 'ready', system: 'mame', kind: 'verbatim' });
    expect(plan.items[0]?.destFileName).toBe('sf2.zip');
  });

  it('offers archive-native systems when an archive holds no recognisable ROM', () => {
    const src = archive('unknown.zip', [entry('a.001', 100), entry('b.002', 100)]);
    const plan = planImport({
      index: makeIndex([{ key: 'neogeo', extensions: ['.zip'] }]),
      sources: [src],
    });
    // No ROM entries → verbatim path; with no override it needs a system, and
    // neogeo (archive-native) is a candidate.
    expect(plan.items[0]?.kind).toBe('verbatim');
  });

  it('reports an encrypted archive rather than importing it', () => {
    const src = archive('secret.zip', [entry('rom.gba', 100)], true);
    const plan = planImport({ index: makeIndex([]), sources: [src] });
    expect(plan.items[0]).toMatchObject({ status: 'failed' });
    expect(plan.items[0]?.detail).toMatch(/password/i);
  });

  it('reports a nested archive rather than half-importing it', () => {
    const src = archive('nested.zip', [entry('inner.7z', 5000)]);
    const plan = planImport({ index: makeIndex([]), sources: [src] });
    expect(plan.items[0]?.status).toBe('failed');
    expect(plan.items[0]?.detail).toMatch(/archive/i);
  });

  it('surfaces a listing error as a failed item', () => {
    const plan = planImport({
      index: makeIndex([]),
      sources: [{ path: 'C:/dl/broken.7z', extension: '.7z', error: 'unreadable' }],
    });
    expect(plan.items[0]?.status).toBe('failed');
  });
});

describe('planImport — collisions and duplicates (task 14.3, §8.5.4)', () => {
  const index = makeIndex([
    {
      key: 'gba',
      extensions: ['.gba'],
      games: [{ name: 'Advance Wars (USA).gba', crc32: 'cafebabe' }],
    },
  ]);

  it('skips a name collision by default', () => {
    const plan = planImport({ index, sources: [bareFile('Advance Wars (USA).gba')] });
    expect(plan.items[0]?.status).toBe('skip-collision');
  });

  it('renames a single-file collision to “(2)” when asked', () => {
    const plan = planImport({
      index,
      sources: [bareFile('Advance Wars (USA).gba')],
      defaultCollision: 'rename',
    });
    expect(plan.items[0]).toMatchObject({
      status: 'ready',
      destFileName: 'Advance Wars (USA) (2).gba',
    });
  });

  it('overwrites a collision when asked', () => {
    const plan = planImport({
      index,
      sources: [bareFile('Advance Wars (USA).gba')],
      defaultCollision: 'overwrite',
    });
    expect(plan.items[0]?.status).toBe('ready');
    expect(plan.items[0]?.detail).toMatch(/overwrite/i);
  });

  it('skips a content duplicate by CRC even under a different name', () => {
    const src = archive('AW.zip', [entry('Advance Wars (Rebrand).gba', 500, 'cafebabe')]);
    const plan = planImport({ index, sources: [src] });
    expect(plan.items[0]?.status).toBe('skip-duplicate');
  });

  it('skips a second same-named import within one batch', () => {
    const plan = planImport({
      index: makeIndex([{ key: 'nes', extensions: ['.nes'] }]),
      sources: [bareFile('Metroid (USA).nes'), bareFile('Metroid (USA).nes')],
    });
    expect(plan.items[0]?.status).toBe('ready');
    expect(plan.items[1]?.status).toBe('skip-collision');
  });

  describe('a disc set colliding on a file that is not the primary', () => {
    // The library holds the `.bin` but not the `.cue` — a half-finished copy,
    // or a set whose sheet was replaced. Judging the collision by the primary
    // alone called this "ready" and then overwrote the `.bin`, which for a PS1
    // rip is the entire game.
    const index = makeIndex([
      { key: 'psx', extensions: ['.cue', '.bin'], games: [{ name: 'Game (v1.1).bin' }] },
    ]);
    const discSet = [bareFile('Game (v1.1).cue', 300), bareFile('Game (v1.1).bin', 700_000)];
    // A `.cue` is ambiguous enough that the planner asks which system, so the
    // answer is given here — the collision, not the routing, is under test.
    const toPsx = [
      { path: 'C:/dl/Game (v1.1).cue', system: 'psx' },
      { path: 'C:/dl/Game (v1.1).bin', system: 'psx' },
    ];

    it('is a collision, and is skipped by default', () => {
      const plan = planImport({ index, sources: discSet, overrides: toPsx });

      expect(plan.items[0]?.status).toBe('skip-collision');
      // …and says which file is actually at risk, not which one is primary.
      expect(plan.items[0]?.detail).toContain('Game (v1.1).bin');
    });

    it('will not auto-rename its way out of it', () => {
      const plan = planImport({
        index,
        sources: discSet,
        overrides: toPsx,
        defaultCollision: 'rename',
      });

      expect(plan.items[0]?.status).toBe('skip-collision');
      expect(plan.items[0]?.detail).toMatch(/disc set cannot be auto-renamed/i);
    });

    it('proceeds only when overwriting was asked for, naming what it replaces', () => {
      const plan = planImport({
        index,
        sources: discSet,
        overrides: toPsx,
        defaultCollision: 'overwrite',
      });

      expect(plan.items[0]?.status).toBe('ready');
      expect(plan.items[0]?.detail).toContain('Game (v1.1).bin');
    });
  });
});

describe('planImport — summary and systems', () => {
  it('counts each outcome and lists the target systems', () => {
    const index = makeIndex([{ key: 'nes', extensions: ['.nes'] }]);
    const plan = planImport({
      index,
      sources: [bareFile('A (USA).nes', 100), bareFile('B (USA).nes', 200), bareFile('weird.qqq')],
    });
    expect(plan.summary.ready).toBe(2);
    expect(plan.summary.unsupported).toBe(1);
    expect(plan.summary.bytes).toBe(300);
    expect(plan.systems).toEqual([{ system: 'nes', displayName: 'NES', isNew: false, games: 2 }]);
  });
});

describe('helpers', () => {
  it('recognises archive-native extension sets', () => {
    expect(isArchiveNativeExtensions(['.zip', '.7z'])).toBe(true);
    expect(isArchiveNativeExtensions(['.gba', '.zip'])).toBe(false);
    expect(isArchiveNativeExtensions([])).toBe(false);
  });

  it('lists library and table systems as import options', () => {
    const options = importSystemOptions(
      makeIndex([{ key: 'gba', displayName: 'My GBA', extensions: ['.gba'] }]),
    );
    const gba = options.find((option) => option.key === 'gba');
    expect(gba).toMatchObject({ inLibrary: true, displayName: 'My GBA' });
    expect(options.some((option) => option.key === 'snes' && !option.inLibrary)).toBe(true);
    expect(options.find((option) => option.key === 'mame')?.archiveNative).toBe(true);
  });

  it('detects split-archive volumes by name', () => {
    expect(splitArchivePart('game.7z.001')).toBe(true);
    expect(splitArchivePart('game.part1.rar')).toBe(true);
    expect(splitArchivePart('game.z01')).toBe(true);
    expect(splitArchivePart('game.r00')).toBe(true);
    expect(splitArchivePart('game.zip')).toBe(false);
    expect(splitArchivePart('game.gba')).toBe(false);
  });
});
