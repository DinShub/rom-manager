import type { BiosInventory } from '../bios/bios-inventory';
import { diffIndexes, summariseDiff } from './diff';
import {
  INDEX_SCHEMA_VERSION,
  findGame,
  gameKey,
  indexKeyForRoot,
  indexMeta,
  mergeScan,
  parseLibraryIndex,
  patchIndex,
  patchedGameKeys,
} from './library-index';
import type { IndexedGame, LibraryIndex } from './library-index';
import type { ScanResult } from './model';
import { scanLibrary } from './scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';
import { MemoryFs } from './testing/memory-fs';

const FIXED_CLOCK = (): Date => new Date('2026-07-22T12:00:00.000Z');

function scan(fs: MemoryFs, systems?: readonly string[]): Promise<ScanResult> {
  return scanLibrary(fs, {
    rootPath: FIXTURE_ROOT,
    now: FIXED_CLOCK,
    ...(systems === undefined ? {} : { systems }),
  });
}

async function firstIndex(fs: MemoryFs): Promise<LibraryIndex> {
  return mergeScan(undefined, await scan(fs), { revision: 'r1' });
}

function gameNamed(index: LibraryIndex, system: string, basename: string): IndexedGame {
  const game = (index.games[system] ?? []).find((entry) => entry.basename === basename);
  if (game === undefined) {
    throw new Error(`${basename} is not in the index for ${system}`);
  }
  return game;
}

describe('indexKeyForRoot', () => {
  it('gives one root one file name, whatever way it is spelled', () => {
    const canonical = indexKeyForRoot('D:\\Emulators Stuff');

    expect(indexKeyForRoot('d:/emulators stuff/')).toBe(canonical);
    expect(canonical).toMatch(/^[0-9a-f]{16}$/);
  });

  it('gives different roots different file names', () => {
    expect(indexKeyForRoot('D:\\a')).not.toBe(indexKeyForRoot('D:\\b'));
  });
});

describe('mergeScan (first scan)', () => {
  let index: LibraryIndex;

  beforeAll(async () => {
    index = await firstIndex(createFixtureLibrary());
  });

  it('carries the whole scan into a current-schema index (§5.2)', () => {
    expect(index.schemaVersion).toBe(INDEX_SCHEMA_VERSION);
    expect(index.rootPath).toBe(FIXTURE_ROOT);
    expect(index.revision).toBe('r1');
    expect(index.scannedAt).toBe('2026-07-22T12:00:00.000Z');
    expect(index.systems.map((system) => system.key)).toEqual([
      'nes',
      'gba',
      'gbc',
      'snes',
      'psx',
      'weirdsystem',
    ]);
    expect(index.gameCount).toBe(10);
    expect(index.emptySystems).toEqual(['atari2600', 'n64']);
    expect(index.mediaOnlySystems.map((system) => system.key)).toEqual(['n64', 'nds']);
    expect(index.orphans.media).toHaveLength(2);
    expect(index.warnings.length).toBeGreaterThan(0);
  });

  it('records everything a rescan compares against, and nothing it invents', () => {
    expect(gameNamed(index, 'gba', 'Golden Sun (USA, Europe)')).toEqual({
      system: 'gba',
      basename: 'Golden Sun (USA, Europe)',
      romPath: `${FIXTURE_ROOT}/Roms/gba/Golden Sun (USA, Europe).gba`,
      extension: '.gba',
      romSize: 8_388_608,
      romMtimeMs: 1_700_000_002_000,
      media: {
        covers: `${FIXTURE_ROOT}/Data/gba/covers/Golden Sun (USA, Europe).png`,
        titlescreens: `${FIXTURE_ROOT}/Data/gba/titlescreens/golden sun (usa, europe).png`,
        videos: `${FIXTURE_ROOT}/Data/gba/videos/Golden Sun (USA, Europe).mp4`,
        manuals: `${FIXTURE_ROOT}/Data/gba/manuals/Golden Sun (USA, Europe).pdf`,
      },
      mediaMtimeMs: expect.any(Object),
      // Read from `gamelists/gba/gamelist.xml` (§6, task 4.1) — including the
      // `&amp;` in the description and the unknown element it sits next to.
      metadata: {
        name: 'Golden Sun',
        desc: 'Isaac & his friends set out to save Weyard.',
        rating: 0.85,
        releasedate: '20010801T000000',
        developer: 'Camelot Software Planning',
        publisher: 'Nintendo',
        genre: 'Role-Playing Game',
        players: '1',
        favorite: true,
      },
      // Described *and* illustrated: something has scraped this game.
      scrapeState: 'scraped',
    });
  });

  it('records the gamelist mtime once per system, not once per game', () => {
    // One file, one mtime. Per game, a single metadata edit would leave every
    // *other* game in the console looking out of date to the next rescan.
    expect(index.systems.find((system) => system.key === 'gba')?.gamelist).toEqual({
      path: `${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`,
      mtimeMs: 1_700_000_100_000,
    });
    expect(gameNamed(index, 'gba', 'Golden Sun (USA, Europe)')).not.toHaveProperty(
      'gamelistMtimeMs',
    );
  });

  it('derives scrape state from what is actually there (§3)', () => {
    const state = (basename: string): string => gameNamed(index, 'gba', basename).scrapeState;

    expect(state('Golden Sun (USA, Europe)')).toBe('scraped');
    // A name and a cover, but nothing a scraper would have written.
    expect(state('Advance Wars (USA)')).toBe('partial');
    // Art with no gamelist entry at all is still half a scrape.
    expect(state('Pokemon - Emerald Version (USA, Europe)')).toBe('partial');
    expect(state('Homebrew Demo')).toBe('unscraped');
  });

  it('imports a gamelist from the legacy locations ES-DE forks use (task 4.2)', () => {
    // `Roms/nes/gamelist.xml` — no canonical copy exists.
    expect(gameNamed(index, 'nes', 'Super Mario Bros. (World)').metadata).toEqual({
      name: 'Super Mario Bros.',
      genre: 'Platform',
    });
    // `Data/gbc/gamelist.xml`, whose `<path>` has no `./` prefix.
    expect(gameNamed(index, 'gbc', 'Pokemon - Crystal Version (USA, Europe)').metadata).toEqual({
      name: 'Pokémon Crystal',
      manualFields: ['name'],
    });
  });

  it('recovers what it can from a truncated gamelist, and warns', () => {
    expect(gameNamed(index, 'snes', 'Super Mario World (USA)').metadata).toEqual({
      name: 'Super Mario World',
      genre: 'Platform',
    });
    expect(index.warnings).toContainEqual(
      expect.objectContaining({ code: 'gamelist-malformed', system: 'snes' }),
    );
  });

  it('reports a gamelist entry whose ROM is gone (§2.3, task 2.8)', () => {
    expect(index.orphans.gamelistEntries).toEqual([
      {
        system: 'gba',
        basename: 'Deleted Game (USA)',
        path: './Deleted Game (USA).gba',
        gamelistPath: `${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`,
      },
    ]);
  });

  it('keeps the metadata it already had when a gamelist cannot be read', async () => {
    const fs = createFixtureLibrary();
    const previous = mapGames(await firstIndex(fs), (game) =>
      game.system === 'psx' ? { ...game, metadata: { name: 'Final Fantasy VII' } } : game,
    );

    const next = mergeScan(previous, await scan(fs), { revision: 'r2' });

    // The file is there and unreadable, which is not the same as "no entry":
    // concluding the user's metadata had been deleted would be a lie.
    expect(gameNamed(next, 'psx', 'Final Fantasy VII (USA) (Disc 1)').metadata).toEqual({
      name: 'Final Fantasy VII',
    });
    expect(next.warnings).toContainEqual(
      expect.objectContaining({ code: 'gamelist-unreadable', system: 'psx' }),
    );
  });

  it('drops metadata for an entry deleted from the gamelist', async () => {
    const fs = createFixtureLibrary();
    const previous = await firstIndex(fs);
    fs.addFile(`${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`, { content: '<gameList />' });

    const next = mergeScan(previous, await scan(fs), { revision: 'r2' });

    // A gamelist that *was* read is the authority, including on absence.
    expect(gameNamed(next, 'gba', 'Golden Sun (USA, Europe)').metadata).toEqual({});
    expect(next.orphans.gamelistEntries).toEqual([]);
  });

  it('describes itself in the sidecar without carrying the payload', () => {
    expect(indexMeta(index, { durationMs: 42, appVersion: '0.0.0' })).toEqual({
      schemaVersion: INDEX_SCHEMA_VERSION,
      rootPath: FIXTURE_ROOT,
      revision: 'r1',
      scannedAt: '2026-07-22T12:00:00.000Z',
      systemCount: 6,
      gameCount: 10,
      durationMs: 42,
      appVersion: '0.0.0',
    });
  });
});

describe('mergeScan (incremental rescan)', () => {
  it('reuses cached hashes for files that have not changed (§5.5)', async () => {
    const fs = createFixtureLibrary();
    const previous = withHashes(await firstIndex(fs));

    const next = mergeScan(previous, await scan(fs), { revision: 'r2' });

    expect(gameNamed(next, 'gba', 'Golden Sun (USA, Europe)').hashes).toEqual({
      crc32: 'deadbeef',
    });
    expect(next.revision).toBe('r2');
  });

  it('drops the hashes of a ROM whose bytes changed, and keeps its metadata', async () => {
    const fs = createFixtureLibrary();
    const previous = withHashes(await firstIndex(fs));
    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Golden Sun (USA, Europe).gba`, {
      size: 8_388_609,
      mtimeMs: 1_800_000_000_000,
    });

    const golden = gameNamed(
      mergeScan(previous, await scan(fs), { revision: 'r2' }),
      'gba',
      'Golden Sun (USA, Europe)',
    );

    // The bytes are new, so anything derived from them is worthless…
    expect(golden.hashes).toBeUndefined();
    expect(golden.romSize).toBe(8_388_609);
    // …but gamelist.xml is keyed by basename, so the metadata still applies.
    expect(golden.metadata.name).toBe('Golden Sun');
    expect(golden.scrapeState).toBe('scraped');
  });

  it('notices added, removed and re-covered games', async () => {
    const fs = createFixtureLibrary();
    const previous = await firstIndex(fs);

    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`, { size: 32, mtimeMs: 1 });
    fs.removeFile(`${FIXTURE_ROOT}/Roms/gba/Homebrew Demo.zip`);
    fs.addFile(`${FIXTURE_ROOT}/Data/gba/covers/Advance Wars (USA).png`, {
      size: 121_000,
      mtimeMs: 1_800_000_000_000,
    });

    const next = mergeScan(previous, await scan(fs), { revision: 'r2' });
    const summary = summariseDiff(diffIndexes(previous, next));

    expect(summary.gamesAdded).toBe(1);
    expect(summary.gamesRemoved).toBe(1);
    // Advance Wars — its cover's mtime moved. The system entry changed too.
    expect(summary.gamesUpdated).toBe(1);
    expect(summary.systemsAdded).toBe(0);
  });

  it('keeps the systems a per-system rescan never looked at (task 3.9)', async () => {
    const fs = createFixtureLibrary();
    const previous = withHashes(await firstIndex(fs));

    // Change two systems, then rescan only one of them.
    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`, { size: 32, mtimeMs: 1 });
    fs.removeFile(`${FIXTURE_ROOT}/Roms/snes/Chrono Trigger (USA).smc`);

    const next = mergeScan(previous, await scan(fs, ['gba']), {
      revision: 'r2',
      scope: ['gba'],
    });
    const diff = diffIndexes(previous, next);

    expect(diff.gamesAdded.map((game) => game.basename)).toEqual(['Mother 3 (Japan)']);
    expect(diff.gamesRemoved).toEqual([]);
    expect(next.games['snes']).toHaveLength(2);
    expect(gameNamed(next, 'snes', 'Chrono Trigger (USA)').hashes).toEqual({ crc32: 'deadbeef' });
    // The out-of-scope media-only sweep must not be re-derived either.
    expect(next.mediaOnlySystems.map((system) => system.key)).toEqual(['n64', 'nds']);
  });

  it('removes a system that a per-system rescan finds emptied', async () => {
    const fs = createFixtureLibrary();
    const previous = await firstIndex(fs);
    for (const name of ['Super Mario World (USA).sfc', 'Chrono Trigger (USA).smc']) {
      fs.removeFile(`${FIXTURE_ROOT}/Roms/snes/${name}`);
    }

    const next = mergeScan(previous, await scan(fs, ['snes']), {
      revision: 'r2',
      scope: ['snes'],
    });

    expect(next.systems.map((system) => system.key)).not.toContain('snes');
    expect(next.games['snes']).toBeUndefined();
    expect(next.emptySystems).toContain('snes');
    expect(next.gameCount).toBe(8);
  });
});

describe('mergeScan with patches made while it ran (review M4)', () => {
  it('lets a game patched mid-scan keep its patch over what the scan read', async () => {
    const fs = createFixtureLibrary();
    const previous = await firstIndex(fs);
    // The scan reads the disk first…
    const scanned = await scan(fs);
    // …then a scrape lands, patching the live index with what it just wrote.
    const goldenSun = gameNamed(previous, 'gba', 'Golden Sun (USA, Europe)');
    const scraped: IndexedGame = {
      ...goldenSun,
      metadata: { ...goldenSun.metadata, desc: 'Freshly scraped.' },
      media: { ...goldenSun.media, marquees: `${FIXTURE_ROOT}/Data/gba/marquees/Golden Sun.png` },
    };
    const patch = { upsertGames: [scraped] };
    const live = patchIndex(previous, patch, 'r1#1');

    const next = mergeScan(live, scanned, {
      revision: 'r2',
      patchedDuringScan: { keys: new Set(patchedGameKeys(patch)), index: live },
    });

    expect(gameNamed(next, 'gba', 'Golden Sun (USA, Europe)').metadata.desc).toBe(
      'Freshly scraped.',
    );
    expect(gameNamed(next, 'gba', 'Golden Sun (USA, Europe)').media.marquees).toBeDefined();
    // Games nobody patched still take the scan's word for it.
    expect(gameNamed(next, 'gba', 'Advance Wars (USA)')).toEqual(
      gameNamed(mergeScan(live, scanned, { revision: 'r2' }), 'gba', 'Advance Wars (USA)'),
    );
  });

  it('keeps a game imported after the scan listed its folder', async () => {
    const fs = createFixtureLibrary();
    const previous = await firstIndex(fs);
    const scanned = await scan(fs);
    const imported: IndexedGame = {
      ...gameNamed(previous, 'gba', 'Advance Wars (USA)'),
      basename: 'Mother 3 (Japan)',
      romPath: `${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`,
    };
    const patch = { upsertGames: [imported] };
    const live = patchIndex(previous, patch, 'r1#1');

    const next = mergeScan(live, scanned, {
      revision: 'r2',
      patchedDuringScan: { keys: new Set(patchedGameKeys(patch)), index: live },
    });

    expect(next.games['gba']?.map((game) => game.basename)).toContain('Mother 3 (Japan)');
  });

  it('drops a game a patch removed mid-scan, even though the scan still saw it', async () => {
    const fs = createFixtureLibrary();
    const previous = await firstIndex(fs);
    const scanned = await scan(fs);
    const gone = gameNamed(previous, 'gba', 'Advance Wars (USA)');
    const patch = { removeGames: [gone] };
    const live = patchIndex(previous, patch, 'r1#1');

    const next = mergeScan(live, scanned, {
      revision: 'r2',
      patchedDuringScan: { keys: new Set(patchedGameKeys(patch)), index: live },
    });

    expect(next.games['gba']?.map((game) => game.basename)).not.toContain('Advance Wars (USA)');
  });
});

describe('patchIndex', () => {
  it('applies a change the app made itself, fixing up counts and order', async () => {
    const index = await firstIndex(createFixtureLibrary());
    const scraped: IndexedGame = {
      ...gameNamed(index, 'gba', 'Advance Wars (USA)'),
      metadata: { name: 'Advance Wars', rating: 0.9 },
      scrapeState: 'scraped',
    };

    const patched = patchIndex(
      index,
      {
        upsertGames: [
          scraped,
          { ...scraped, basename: 'AAA New Game', romPath: 'L:/library/Roms/gba/AAA New Game.gba' },
        ],
        removeGames: [gameNamed(index, 'gba', 'Homebrew Demo')],
      },
      'r2',
    );

    expect(patched.revision).toBe('r2');
    expect(patched.games['gba']?.map((game) => game.basename)).toEqual([
      'AAA New Game',
      'Advance Wars (USA)',
      'Golden Sun (USA, Europe)',
      'Pokemon - Emerald Version (USA, Europe)',
    ]);
    expect(patched.systems.find((system) => system.key === 'gba')?.gameCount).toBe(4);
    expect(patched.gameCount).toBe(10);
    expect(findGame(patched, 'gba', scraped.romPath)?.metadata).toEqual({
      name: 'Advance Wars',
      rating: 0.9,
    });
  });

  it('drops a whole system and its games together', async () => {
    const index = await firstIndex(createFixtureLibrary());

    const patched = patchIndex(index, { removeSystems: ['GBA'] }, 'r2');

    expect(patched.systems.map((system) => system.key)).not.toContain('gba');
    expect(patched.games['gba']).toBeUndefined();
    expect(patched.gameCount).toBe(6);
  });

  it('drops the orphans a cleanup removed, without a rescan (task 8.6)', async () => {
    const index = await firstIndex(createFixtureLibrary());
    expect(index.orphans.media.length).toBeGreaterThan(0);
    const media = index.orphans.media[0]!;

    const patched = patchIndex(
      index,
      {
        removeOrphanMedia: [media.path],
        removeOrphanGamelistEntries: [{ system: 'gba', basename: 'Deleted Game (USA)' }],
      },
      'r2',
    );

    expect(patched.orphans.media.map((entry) => entry.path)).not.toContain(media.path);
    expect(patched.orphans.gamelistEntries).toEqual([]);
    // An orphan-only patch touches nothing else.
    expect(patched.gameCount).toBe(index.gameCount);
    expect(patched.systems).toEqual(index.systems);
  });
});

describe('parseLibraryIndex (task 3.3)', () => {
  let index: LibraryIndex;

  beforeAll(async () => {
    index = await firstIndex(createFixtureLibrary());
  });

  it('round-trips an index through JSON unchanged', () => {
    expect(parseLibraryIndex(JSON.parse(JSON.stringify(index)), FIXTURE_ROOT)).toEqual(index);
  });

  it('refuses anything that is not a current-schema index for this root', () => {
    const stored = JSON.parse(JSON.stringify(index)) as Record<string, unknown>;

    for (const junk of [undefined, null, 42, 'nope', [], {}, { schemaVersion: 1 }]) {
      expect(parseLibraryIndex(junk)).toBeUndefined();
    }
    expect(
      parseLibraryIndex({ ...stored, schemaVersion: INDEX_SCHEMA_VERSION + 1 }),
    ).toBeUndefined();
    expect(parseLibraryIndex(stored, 'D:\\somewhere else')).toBeUndefined();
    expect(parseLibraryIndex({ ...stored, systems: 'gba' })).toBeUndefined();
    expect(parseLibraryIndex({ ...stored, games: [] })).toBeUndefined();
  });

  it('refuses an index with a mangled entry rather than half-loading it', () => {
    const stored = JSON.parse(JSON.stringify(index)) as LibraryIndex;
    const games = { ...stored.games, gba: [{ basename: 'no rom path' }] };

    expect(parseLibraryIndex({ ...stored, games })).toBeUndefined();
  });

  it('accepts the same library spelled a different way', () => {
    const stored = { ...(JSON.parse(JSON.stringify(index)) as LibraryIndex) };

    expect(parseLibraryIndex(stored, `${FIXTURE_ROOT}/`)?.rootPath).toBe(FIXTURE_ROOT);
  });
});

describe('BIOS inventory in the index (§10.5, task 12.4)', () => {
  const inventory: BiosInventory = {
    biosPath: `${FIXTURE_ROOT}/BIOS`,
    scannedAt: '2026-07-22T12:00:00.000Z',
    files: [
      {
        path: `${FIXTURE_ROOT}/BIOS/scph5501.bin`,
        size: 524288,
        mtimeMs: 5,
        md5: '490f666e1afb15b7362b406ed1cea246',
      },
    ],
  };

  it('is patched in wholesale, leaving games untouched', async () => {
    const index = await firstIndex(createFixtureLibrary());
    const patched = patchIndex(index, { bios: inventory }, 'r2');

    expect(patched.bios).toEqual(inventory);
    expect(patched.gameCount).toBe(index.gameCount);
  });

  it('survives a ROM rescan — a scan never touches the BIOS folder', async () => {
    const fs = createFixtureLibrary();
    const withBios = patchIndex(await firstIndex(fs), { bios: inventory }, 'r2');
    const rescanned = mergeScan(withBios, await scan(fs), { revision: 'r3' });

    expect(rescanned.bios).toEqual(inventory);
  });

  it('is dropped by a rebuild, for the next BIOS scan to rebuild', async () => {
    const fs = createFixtureLibrary();
    patchIndex(await firstIndex(fs), { bios: inventory }, 'r2');
    // A rebuild passes no previous index, so nothing carries over.
    expect(mergeScan(undefined, await scan(fs), { revision: 'r3' }).bios).toBeUndefined();
  });

  it('round-trips through the parser, and a mangled section is dropped not fatal', async () => {
    const index = patchIndex(await firstIndex(createFixtureLibrary()), { bios: inventory }, 'r2');
    const stored = JSON.parse(JSON.stringify(index)) as Record<string, unknown>;

    expect(parseLibraryIndex(stored, FIXTURE_ROOT)?.bios).toEqual(inventory);
    // A broken `bios` does not reject the whole index — a BIOS scan rebuilds it.
    expect(parseLibraryIndex({ ...stored, bios: 'nonsense' }, FIXTURE_ROOT)?.bios).toBeUndefined();
  });
});

describe('gameKey', () => {
  it('identifies a game by its ROM path, case-insensitively', () => {
    const game = { system: 'gba', basename: 'X', romPath: 'L:/Roms/gba/X.gba' };

    expect(gameKey(game)).toBe(gameKey({ ...game, romPath: 'L:\\ROMS\\GBA\\X.gba' }));
  });
});

/** Stands in for Phase 7's hashing, which is what carry-over exists to protect. */
function withHashes(index: LibraryIndex): LibraryIndex {
  return mapGames(index, (game) => ({ ...game, hashes: { crc32: 'deadbeef' } }));
}

/** Stands in for Phase 4's gamelist reader. */
function mapGames(index: LibraryIndex, map: (game: IndexedGame) => IndexedGame): LibraryIndex {
  const games: Record<string, readonly IndexedGame[]> = {};
  for (const [key, list] of Object.entries(index.games)) {
    games[key] = list.map(map);
  }
  return { ...index, games };
}
