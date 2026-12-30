import type { TaskProgress } from '../ipc/tasks';
import { libraryLayout } from './layout';
import type { ScanResult } from './model';
import { readGameSurroundings, scanLibrary } from './scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';
import { MemoryFs } from './testing/memory-fs';

const FIXED_CLOCK = (): Date => new Date('2026-07-22T12:00:00.000Z');

function scan(fs: MemoryFs, extra: Partial<Parameters<typeof scanLibrary>[1]> = {}) {
  return scanLibrary(fs, { rootPath: FIXTURE_ROOT, now: FIXED_CLOCK, ...extra });
}

function systemKeys(result: ScanResult): string[] {
  return result.systems.map((system) => system.key);
}

describe('scanLibrary', () => {
  let fs: MemoryFs;
  let result: ScanResult;

  beforeAll(async () => {
    fs = createFixtureLibrary();
    result = await scan(fs);
  });

  it('lists only systems that hold at least one ROM, sorted by display name (§4.1)', () => {
    expect(systemKeys(result)).toEqual(['nes', 'gba', 'gbc', 'snes', 'psx', 'weirdsystem']);
    expect(result.systems.map((system) => system.displayName)).toEqual([
      'Nintendo Entertainment System (Famicom)',
      'Nintendo Game Boy Advance',
      'Nintendo Game Boy Color',
      'Nintendo SNES (Super Nintendo)',
      'Sony PlayStation',
      'Weirdsystem',
    ]);
  });

  it('hides placeholder folders that hold no ROMs (§2.3)', () => {
    expect(result.emptySystems).toEqual(['atari2600', 'n64']);
    expect(systemKeys(result)).not.toContain('n64');
    expect(result.games['n64']).toBeUndefined();
  });

  it('counts only files the system extension list accepts', () => {
    // `gamelist.xml` is excluded whatever the extensions say; `.zip` is allowed.
    expect(result.games['gba']?.map((game) => game.basename)).toEqual([
      'Advance Wars (USA)',
      'Golden Sun (USA, Europe)',
      'Homebrew Demo',
      'Pokemon - Emerald Version (USA, Europe)',
    ]);
    expect(result.gameCount).toBe(10);
  });

  it('records the ROM file facts a rescan will compare against (§5.2)', () => {
    const goldenSun = result.games['gba']?.[1];

    expect(goldenSun).toMatchObject({
      system: 'gba',
      basename: 'Golden Sun (USA, Europe)',
      romPath: `${FIXTURE_ROOT}/Roms/gba/Golden Sun (USA, Europe).gba`,
      extension: '.gba',
      romSize: 8_388_608,
      romMtimeMs: 1_700_000_002_000,
    });
  });

  it('resolves media by basename across types and extensions (§2.2)', () => {
    const goldenSun = result.games['gba']?.[1];

    expect(goldenSun?.media).toEqual({
      covers: `${FIXTURE_ROOT}/Data/gba/covers/Golden Sun (USA, Europe).png`,
      titlescreens: `${FIXTURE_ROOT}/Data/gba/titlescreens/golden sun (usa, europe).png`,
      videos: `${FIXTURE_ROOT}/Data/gba/videos/Golden Sun (USA, Europe).mp4`,
      manuals: `${FIXTURE_ROOT}/Data/gba/manuals/Golden Sun (USA, Europe).pdf`,
    });
    // Partial media sets are normal, not an error.
    expect(result.games['gba']?.[2]?.media).toEqual({});
    expect(result.games['gba']?.[3]?.media).toEqual({
      covers: `${FIXTURE_ROOT}/Data/gba/covers/Pokemon - Emerald Version (USA, Europe).webp`,
    });
  });

  it('reports media whose ROM is gone as orphans (§2.3)', () => {
    expect(result.orphans.media).toEqual([
      expect.objectContaining({ system: 'gba', type: 'covers', basename: 'Deleted Game (USA)' }),
      expect.objectContaining({ system: 'gba', type: 'videos', basename: 'Deleted Game (USA)' }),
    ]);
  });

  it('reports gamelist entries whose ROM is gone as orphans too (task 2.8)', () => {
    expect(result.orphans.gamelistEntries).toEqual([
      {
        system: 'gba',
        basename: 'Deleted Game (USA)',
        path: './Deleted Game (USA).gba',
        gamelistPath: `${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`,
      },
    ]);
  });

  it('reads each system’s gamelist, wherever it lives (§6, tasks 4.1–4.2)', () => {
    const metadata = (system: string, at: number) => result.games[system]?.[at]?.metadata;

    // gba: the canonical `gamelists/` copy wins over the legacy one in `Roms/`.
    expect(metadata('gba', 1)).toMatchObject({ name: 'Golden Sun', rating: 0.85 });
    // nes and gbc have only a legacy copy, and it is imported (task 4.2).
    expect(metadata('nes', 0)).toEqual({ name: 'Super Mario Bros.', genre: 'Platform' });
    expect(metadata('gbc', 0)).toEqual({ name: 'Pokémon Crystal', manualFields: ['name'] });
    // A ROM with no entry gets an empty one, not a missing one — the merge
    // needs the difference (task 3.4).
    expect(metadata('gba', 3)).toEqual({});
  });

  it('counts media-only systems as a block instead of orphaning every file', () => {
    expect(result.mediaOnlySystems).toEqual([
      { key: 'n64', mediaPath: `${FIXTURE_ROOT}/Data/n64`, fileCount: 1, totalBytes: 100_000 },
      { key: 'nds', mediaPath: `${FIXTURE_ROOT}/Data/nds`, fileCount: 3, totalBytes: 5_205_000 },
    ]);
  });

  it('falls back per system and says which source it used', () => {
    const bySource = Object.fromEntries(
      result.systems.map((system) => [system.key, system.source]),
    );

    expect(bySource).toEqual({
      gba: 'systeminfo', // full file
      gbc: 'systeminfo',
      nes: 'table', // file with no extension list
      snes: 'table', // no file at all
      psx: 'table', // unreadable file
      weirdsystem: 'default', // nothing knows this folder
    });
  });

  it('warns about every descriptor problem without failing the scan', () => {
    // In folder order, so the log reads like the scan ran.
    expect(result.warnings.map((warning) => [warning.code, warning.system])).toEqual([
      ['no-matching-extensions', 'atari2600'],
      ['systeminfo-key-mismatch', 'gbc'],
      ['systeminfo-unreadable', 'psx'],
      ['gamelist-unreadable', 'psx'],
      ['systeminfo-missing', 'snes'],
      ['gamelist-malformed', 'snes'],
      ['systeminfo-missing', 'weirdsystem'],
    ]);
    expect(result.warnings[0]?.message).toContain('.a26');
    // A broken gamelist costs a system what the file lost, never the app its
    // start: everything before the truncation is still read, half a word and all.
    expect(result.games['snes']?.[0]?.metadata).toEqual({ name: 'Chrono Trig' });
    // An unreadable one says nothing at all, which is not the same as "empty".
    expect(result.games['psx']?.[0]?.metadata).toBeUndefined();
  });

  it('builds the paths every later phase writes to', () => {
    expect(result.systems.find((system) => system.key === 'gba')).toMatchObject({
      romPath: `${FIXTURE_ROOT}/Roms/gba`,
      mediaPath: `${FIXTURE_ROOT}/Data/gba`,
      gamelistPath: `${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`,
      scrapePlatform: 'gba',
      gameCount: 4,
    });
  });

  it('stamps the result with the root, the clock and a duration', () => {
    expect(result.rootPath).toBe(FIXTURE_ROOT);
    expect(result.scannedAt).toBe('2026-07-22T12:00:00.000Z');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('scanLibrary progress and control', () => {
  it('streams monotonic progress that ends complete', async () => {
    const progress: TaskProgress[] = [];
    const result = await scan(createFixtureLibrary(), {
      onProgress: (update) => progress.push(update),
    });

    expect(progress.length).toBeGreaterThan(5);
    for (const [index, update] of progress.entries()) {
      expect(update.total).toBe(9); // 8 system folders + the media-only sweep
      expect(update.completed).toBeLessThanOrEqual(update.total ?? 0);
      expect(update.completed).toBeGreaterThanOrEqual(progress[index - 1]?.completed ?? 0);
    }
    expect(progress.at(-1)).toEqual({
      completed: 9,
      total: 9,
      message: `Found ${result.gameCount} games in ${result.systems.length} systems`,
    });
    expect(progress.some((update) => update.message === 'Scanning gba…')).toBe(true);
  });

  it('aborts promptly when cancelled', async () => {
    const controller = new AbortController();
    const promise = scan(createFixtureLibrary(), {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('scans a single system when scoped to one (per-system rescan)', async () => {
    const result = await scan(createFixtureLibrary(), { systems: ['gba'] });

    expect(systemKeys(result)).toEqual(['gba']);
    expect(result.gameCount).toBe(4);
    // Every sweep respects the scope, including the media-only one: a scan that
    // never looked at `snes` must not conclude that `Data\snes` has lost its
    // ROMs. Out-of-scope systems keep whatever the index already says (3.9).
    expect(result.mediaOnlySystems).toEqual([]);
    expect(result.emptySystems).toEqual([]);
  });

  it('still sees a scoped system whose ROMs are all gone as media-only', async () => {
    const fs = createFixtureLibrary();
    for (const name of ['Super Mario World (USA).sfc', 'Chrono Trigger (USA).smc']) {
      fs.removeFile(`${FIXTURE_ROOT}/Roms/snes/${name}`);
    }
    fs.addFile(`${FIXTURE_ROOT}/Data/snes/covers/Super Mario World (USA).png`, { size: 1000 });

    const result = await scan(fs, { systems: ['snes'] });

    expect(systemKeys(result)).toEqual([]);
    expect(result.emptySystems).toEqual(['snes']);
    expect(result.mediaOnlySystems.map((system) => system.key)).toEqual(['snes']);
  });

  it('survives a ROM that disappears between the listing and the stat', async () => {
    const fs = createFixtureLibrary();
    const original = fs.stat.bind(fs);
    fs.stat = async (path: string) => {
      if (path.endsWith('Advance Wars (USA).gba')) {
        return undefined;
      }
      return original(path);
    };

    const result = await scan(fs);
    expect(result.games['gba']?.map((game) => game.basename)).not.toContain('Advance Wars (USA)');
    expect(result.gameCount).toBe(9);
  });

  describe('a system folder that will not read (§10, warn never filter)', () => {
    it('loses that system, not the scan', async () => {
      const broken = createFixtureLibrary();
      // Windows denying a folder, a drive that went away mid-scan, a junction
      // pointing at nothing. This used to throw out of `scanLibrary` and take
      // every system already scanned with it.
      broken.failOn(`${FIXTURE_ROOT}/Roms/gba`, 'EACCES', { onStat: true, onRead: true });
      const original = broken.readDirectory.bind(broken);
      broken.readDirectory = async (path: string) => {
        if (path === `${FIXTURE_ROOT}/Roms/gba`) {
          const error = new Error(`EACCES: permission denied, scandir '${path}'`) as Error & {
            code: string;
          };
          error.code = 'EACCES';
          throw error;
        }
        return original(path);
      };

      const result = await scan(broken);

      expect(systemKeys(result)).not.toContain('gba');
      // Everything else survives — that is the whole point.
      expect(systemKeys(result)).toContain('snes');
      expect(systemKeys(result)).toContain('psx');
      expect(result.gameCount).toBeGreaterThan(0);
    });

    it('says so, in words, rather than dropping it silently', async () => {
      const broken = createFixtureLibrary();
      const original = broken.readDirectory.bind(broken);
      broken.readDirectory = async (path: string) => {
        if (path === `${FIXTURE_ROOT}/Roms/gba`) {
          throw Object.assign(new Error(`EACCES: permission denied, scandir '${path}'`), {
            code: 'EACCES',
          });
        }
        return original(path);
      };

      const warning = (await scan(broken)).warnings.find(
        (candidate) => candidate.code === 'system-unreadable',
      );

      expect(warning?.system).toBe('gba');
      // Humanised on the way through: no raw errno, no full path.
      expect(warning?.message).toContain('gba');
      expect(warning?.message).not.toContain('EACCES');
    });
  });

  describe('joining gamelist entries to ROMs (review H5)', () => {
    function psxLibrary(gamelist: string): MemoryFs {
      const fs = new MemoryFs();
      fs.addFile(`${FIXTURE_ROOT}/Roms/psx/Game.cue`, { size: 100 });
      fs.addFile(`${FIXTURE_ROOT}/Roms/psx/Game.bin`, { size: 1_000 });
      fs.addFile(`${FIXTURE_ROOT}/gamelists/psx/gamelist.xml`, { content: gamelist });
      return fs;
    }

    it('gives each ROM its own entry by exact path, never the sibling’s', async () => {
      const fs = psxLibrary(
        '<gameList>' +
          '<game><path>./Game.bin</path><name>Track</name><hidden>true</hidden></game>' +
          '<game><path>./Game.cue</path><name>The Game</name></game>' +
          '</gameList>',
      );

      const games = (await scan(fs)).games['psx'] ?? [];

      expect(games.find((game) => game.extension === '.cue')?.metadata).toEqual({
        name: 'The Game',
      });
      expect(games.find((game) => game.extension === '.bin')?.metadata).toEqual({
        name: 'Track',
        hidden: true,
      });
    });

    it('does not hand the `.cue` the `.bin`’s entry when only the `.bin` has one', async () => {
      const fs = psxLibrary(
        '<gameList><game><path>./Game.bin</path><name>Track</name><hidden>true</hidden></game></gameList>',
      );

      const games = (await scan(fs)).games['psx'] ?? [];

      // Two ROMs answer to `Game`, so the basename fallback would be a guess.
      expect(games.find((game) => game.extension === '.cue')?.metadata).toEqual({});
      expect(games.find((game) => game.extension === '.bin')?.metadata).toMatchObject({
        hidden: true,
      });
    });

    it('still follows a ROM re-encoded under the same name when that is unambiguous', async () => {
      const fs = new MemoryFs();
      fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Golden Sun.7z`, { size: 100 });
      fs.addFile(`${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`, {
        content:
          '<gameList><game><path>./Golden Sun.zip</path><name>Golden Sun</name></game></gameList>',
      });

      const games = (await scan(fs)).games['gba'] ?? [];

      expect(games[0]?.metadata).toEqual({ name: 'Golden Sun' });
    });
  });

  describe('games stored as folders (review M11)', () => {
    function ps3Library(): MemoryFs {
      const fs = new MemoryFs();
      fs.addFile(`${FIXTURE_ROOT}/Roms/ps3/systeminfo.txt`, {
        content: 'Supported file extensions:\n.ps3 .pkg\n',
      });
      fs.addFile(`${FIXTURE_ROOT}/Roms/ps3/Demon's Souls.ps3/PS3_GAME/PARAM.SFO`, { size: 10 });
      fs.addFile(`${FIXTURE_ROOT}/Roms/ps3/Flower.pkg`, { size: 10 });
      fs.addFile(`${FIXTURE_ROOT}/Data/ps3/covers/Demon's Souls.png`, { size: 10 });
      fs.addFile(`${FIXTURE_ROOT}/gamelists/ps3/gamelist.xml`, {
        content:
          "<gameList><game><path>./Demon's Souls.ps3</path><name>Demon's Souls</name></game></gameList>",
      });
      return fs;
    }

    it('says so instead of leaving them invisible', async () => {
      const result = await scan(ps3Library());

      const warning = result.warnings.find((candidate) => candidate.code === 'folder-games');
      expect(warning?.system).toBe('ps3');
      expect(warning?.message).toContain('Demon');
      // Not indexed yet: every file operation still assumes a ROM is a file.
      expect(result.games['ps3']?.map((game) => game.basename)).toEqual(['Flower']);
    });

    it('never reports their art or their `<game>` as orphans to clean up', async () => {
      const result = await scan(ps3Library());

      expect(result.orphans.media).toEqual([]);
      expect(result.orphans.gamelistEntries).toEqual([]);
    });
  });

  describe('readGameSurroundings — one game placed outside a scan (review H1)', () => {
    it('finds the `<game>` and the art already there for an imported ROM', async () => {
      const fs = createFixtureLibrary();

      const found = await readGameSurroundings(
        fs,
        libraryLayout(fs, FIXTURE_ROOT),
        'gba',
        'Golden Sun (USA, Europe).gba',
        ['Advance Wars (USA).gba', 'Golden Sun (USA, Europe).gba'],
      );

      expect(found.metadata).toMatchObject({ name: 'Golden Sun', rating: 0.85, favorite: true });
      expect(found.media.covers).toBe(
        `${FIXTURE_ROOT}/Data/gba/covers/Golden Sun (USA, Europe).png`,
      );
      expect(found.mediaMtimeMs.covers).toEqual(expect.any(Number));
    });

    it('does not borrow a sibling ROM’s entry by basename', async () => {
      const fs = createFixtureLibrary();

      const found = await readGameSurroundings(
        fs,
        libraryLayout(fs, FIXTURE_ROOT),
        'gba',
        'Golden Sun (USA, Europe).zip',
        ['Golden Sun (USA, Europe).gba'],
      );

      expect(found.metadata).toEqual({});
    });

    it('says nothing about metadata when the gamelist cannot be read', async () => {
      const fs = createFixtureLibrary();

      const found = await readGameSurroundings(
        fs,
        libraryLayout(fs, FIXTURE_ROOT),
        'psx',
        'Final Fantasy VII (USA) (Disc 1).chd',
        [],
      );

      expect(found.metadata).toBeUndefined();
    });
  });

  it('returns an empty result for a root with no Roms folder', async () => {
    const result = await scanLibrary(new MemoryFs(), {
      rootPath: 'L:/not-a-library',
      now: FIXED_CLOCK,
    });

    expect(result.systems).toEqual([]);
    expect(result.gameCount).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(result.orphans.media).toEqual([]);
  });
});
