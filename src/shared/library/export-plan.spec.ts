import {
  exportTargetConflict,
  filterGamelist,
  planBiosFiles,
  planExport,
  resolveExportGames,
} from './export-plan';
import { mergeScan } from './library-index';
import type { IndexedGame, LibraryIndex } from './library-index';
import { scanLibrary } from './scanner';
import { FIXTURE_ROOT, GBA_GAMELIST, createFixtureLibrary } from './testing/fixture-library';

const FIXED_CLOCK = (): Date => new Date('2026-07-23T12:00:00.000Z');

async function buildIndex(): Promise<LibraryIndex> {
  const scan = await scanLibrary(createFixtureLibrary(), {
    rootPath: FIXTURE_ROOT,
    now: FIXED_CLOCK,
  });
  return mergeScan(undefined, scan, { revision: 'r1' });
}

function gameOf(index: LibraryIndex, system: string, basename: string): IndexedGame {
  const game = (index.games[system] ?? []).find((candidate) => candidate.basename === basename);
  if (game === undefined) {
    throw new Error(`no ${basename} in ${system}`);
  }
  return game;
}

describe('resolveExportGames (task 9.1)', () => {
  it('covers the whole library, every game exactly once', async () => {
    const index = await buildIndex();
    const games = resolveExportGames(index, { kind: 'library' });
    expect(games).toHaveLength(index.gameCount);
    expect(new Set(games.map((game) => game.romPath)).size).toBe(index.gameCount);
  });

  it('narrows to chosen systems', async () => {
    const index = await buildIndex();
    const games = resolveExportGames(index, { kind: 'systems', systems: ['gba'] });
    expect(games.length).toBeGreaterThan(0);
    expect(games.every((game) => game.system === 'gba')).toBe(true);
    expect(games.length).toBe((index.games['gba'] ?? []).length);
  });

  it('narrows to a hand-picked set of games and drops a stale reference', async () => {
    const index = await buildIndex();
    const golden = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    const games = resolveExportGames(index, {
      kind: 'games',
      games: [
        { system: golden.system, basename: golden.basename, romPath: golden.romPath },
        { system: 'gba', basename: 'Nonexistent', romPath: `${FIXTURE_ROOT}/Roms/gba/Nope.gba` },
      ],
    });

    expect(games).toHaveLength(1);
    expect(games[0]?.basename).toBe('Golden Sun (USA, Europe)');
  });
});

describe('planExport — the ES-DE tree (task 9.2)', () => {
  it('lays each ROM and media file at its ES-DE-relative path', async () => {
    const index = await buildIndex();
    const plan = planExport(index, { kind: 'systems', systems: ['gba'] });

    const golden = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');
    const rom = plan.files.find((file) => file.from === golden.romPath);
    expect(rom).toMatchObject({ role: 'rom', system: 'gba' });
    expect(rom?.path).toBe('Roms/gba/Golden Sun (USA, Europe).gba');

    // Golden Sun has covers, titlescreens, videos and manuals in the fixture.
    const media = plan.files.filter((file) => file.role === 'media' && file.system === 'gba');
    const cover = media.find(
      (file) => file.mediaType === 'covers' && file.from === golden.media.covers,
    );
    expect(cover?.path).toBe('ES-DE/downloaded_media/gba/covers/Golden Sun (USA, Europe).png');
    // A differently-cased source keeps its own on-disk spelling in the export.
    expect(
      media.some(
        (file) =>
          file.path === 'ES-DE/downloaded_media/gba/titlescreens/golden sun (usa, europe).png',
      ),
    ).toBe(true);

    // ROM bytes are summed for the preview; media sizes are not indexed.
    expect(plan.romBytes).toBe(
      (index.games['gba'] ?? []).reduce((total, game) => total + game.romSize, 0),
    );
  });

  it('produces one gamelist document per exported system, listing its basenames (task 9.3)', async () => {
    const index = await buildIndex();
    const plan = planExport(index, { kind: 'library' });

    expect(plan.format).toBe('es-de');
    expect(plan.systems.length).toBe(
      index.systems.filter((s) => (index.games[s.key] ?? []).length > 0).length,
    );
    const gba = plan.documents.find((entry) => entry.kind === 'gamelist' && entry.system === 'gba');
    expect(gba?.kind).toBe('gamelist');
    expect(gba?.path).toBe('ES-DE/gamelists/gba/gamelist.xml');
    if (gba?.kind === 'gamelist') {
      expect(gba.basenames).toContain('Golden Sun (USA, Europe)');
      expect(gba.basenames).toContain('Advance Wars (USA)');
      expect(gba.basenames.length).toBe((index.games['gba'] ?? []).length);
    }
  });

  it('a hand-picked game exports only its own files and gamelist entry', async () => {
    const index = await buildIndex();
    const golden = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');
    const plan = planExport(index, {
      kind: 'games',
      games: [{ system: golden.system, basename: golden.basename, romPath: golden.romPath }],
    });

    expect(plan.games).toBe(1);
    expect(plan.systems).toEqual(['gba']);
    expect(plan.files.filter((file) => file.role === 'rom')).toHaveLength(1);
    const gamelists = plan.documents.filter((doc) => doc.kind === 'gamelist');
    expect(gamelists).toHaveLength(1);
    expect(gamelists[0]?.kind === 'gamelist' ? gamelists[0].basenames : []).toEqual([
      'Golden Sun (USA, Europe)',
    ]);
  });
});

describe('exportTargetConflict (review M7)', () => {
  const fs = createFixtureLibrary();
  const gamelists = { mode: 'gamelists' } as const;

  it('refuses the library’s own folder, its ROM folder, and anything holding them', () => {
    for (const path of [
      FIXTURE_ROOT,
      `${FIXTURE_ROOT}/`,
      `${FIXTURE_ROOT}/Roms`,
      `${FIXTURE_ROOT}/roms/gba`,
      `${FIXTURE_ROOT}/gamelists`,
      `${FIXTURE_ROOT}/ES-DE`,
      'L:/',
    ]) {
      expect(exportTargetConflict(fs, FIXTURE_ROOT, gamelists, { kind: 'folder', path })).toMatch(
        /overlaps this library/,
      );
    }
    expect(
      exportTargetConflict(fs, FIXTURE_ROOT, gamelists, {
        kind: 'zip',
        path: `${FIXTURE_ROOT}/Roms/gba/export.zip`,
      }),
    ).toBeDefined();
  });

  it('sees through other spellings of the same folder', () => {
    for (const path of [
      `${FIXTURE_ROOT}/./Roms`,
      `${FIXTURE_ROOT}/tmp/../ES-DE`,
      `${FIXTURE_ROOT}//Roms//gba`,
      `${FIXTURE_ROOT}\\tmp\\..\\Roms`,
      `${FIXTURE_ROOT}/ES-DE/downloaded_media`,
    ]) {
      expect(
        exportTargetConflict(fs, FIXTURE_ROOT, gamelists, { kind: 'folder', path }),
      ).toBeDefined();
    }
  });

  it('follows the gamelist folder wherever the setting puts it', () => {
    const custom = { mode: 'custom', path: 'X:/shared-gamelists' } as const;

    expect(
      exportTargetConflict(fs, FIXTURE_ROOT, custom, { kind: 'sync', path: 'X:/shared-gamelists' }),
    ).toBeDefined();
  });

  it('allows a card, or a folder beside the library', () => {
    for (const path of ['E:/', 'L:/library-export', `${FIXTURE_ROOT}/Exports`]) {
      expect(
        exportTargetConflict(fs, FIXTURE_ROOT, gamelists, { kind: 'folder', path }),
      ).toBeUndefined();
    }
  });
});

describe('filterGamelist (task 9.3)', () => {
  it('keeps only the exported entries, verbatim, and everything not a game', () => {
    const filtered = filterGamelist(GBA_GAMELIST, ['Golden Sun (USA, Europe)']);

    expect(filtered).toContain('./Golden Sun (USA, Europe).gba');
    // Kept verbatim — the foreign element and the entity-escaped ampersand survive.
    expect(filtered).toContain('<scrap-source>skraper</scrap-source>');
    expect(filtered).toContain('Isaac &amp; his friends');
    // A whole-file element that is not a <game> is preserved (§6).
    expect(filtered).toContain('<alternativeEmulator>');
    // The other games' entries are gone.
    expect(filtered).not.toContain('Advance Wars');
    expect(filtered).not.toContain('Deleted Game');
  });

  it('drops the orphan entry when every real game is kept', () => {
    const filtered = filterGamelist(GBA_GAMELIST, [
      'Golden Sun (USA, Europe)',
      'Advance Wars (USA)',
    ]);
    expect(filtered).toContain('./Golden Sun (USA, Europe).gba');
    expect(filtered).toContain('./Advance Wars (USA).gba');
    // The gamelist named "Deleted Game", but no ROM is exported for it.
    expect(filtered).not.toContain('Deleted Game');
  });

  it('synthesises an empty gamelist when there is no readable source', () => {
    const filtered = filterGamelist(undefined, ['Whatever']);
    expect(filtered).toContain('<gameList');
    expect(filtered).not.toContain('<game>');
  });
});

describe('planExport — BIOS (§10.7, task 12.8)', () => {
  const inventory = {
    biosPath: `${FIXTURE_ROOT}/BIOS`,
    scannedAt: '2026-07-23T12:00:00.000Z',
    files: [
      // psx has games in the fixture; segacd does not — yet its BIOS still ships
      // in a whole-library export (§10.7).
      {
        path: `${FIXTURE_ROOT}/BIOS/scph5501.bin`,
        size: 524288,
        mtimeMs: 1,
        md5: '490f666e1afb15b7362b406ed1cea246',
      },
      {
        path: `${FIXTURE_ROOT}/BIOS/bios_CD_U.bin`,
        size: 131072,
        mtimeMs: 2,
        md5: '2efd74e3232ff260e371b99f84024f7f',
      },
      // A misnamed PlayStation image and a corrupt one under a real name.
      {
        path: `${FIXTURE_ROOT}/BIOS/ps1-eu.bin`,
        size: 524288,
        mtimeMs: 3,
        md5: '32736f17079d0b2b7024407c39bd3050',
      },
      {
        path: `${FIXTURE_ROOT}/BIOS/gba_bios.bin`,
        size: 16384,
        mtimeMs: 4,
        md5: 'ffffffffffffffffffffffffffffffff',
      },
    ],
  };

  async function withBios(): Promise<LibraryIndex> {
    return { ...(await buildIndex()), bios: inventory };
  }

  it('adds nothing unless asked', async () => {
    const plan = planExport(await withBios(), { kind: 'library' });
    expect(plan.biosFiles).toBe(0);
    expect(plan.files.some((file) => file.role === 'bios')).toBe(false);
  });

  it('ships the whole identified set for a whole-library export', async () => {
    const plan = planExport(await withBios(), { kind: 'library' }, { includeBios: true });
    const bios = plan.files.filter((file) => file.role === 'bios').map((file) => file.path);
    // present psx + present segacd + the misnamed psx (EU) under its canonical name.
    expect(bios).toContain('BIOS/scph5501.bin');
    expect(bios).toContain('BIOS/bios_CD_U.bin');
    expect(bios).toContain('BIOS/scph5502.bin');
    // The corrupt gba_bios.bin is skipped by default.
    expect(bios.some((path) => path.includes('gba'))).toBe(false);
    expect(plan.biosFiles).toBe(bios.length);
  });

  it('scopes BIOS to the exported systems (§10.7)', async () => {
    const plan = planExport(
      await withBios(),
      { kind: 'systems', systems: ['psx'] },
      { includeBios: true },
    );
    const bios = plan.files.filter((file) => file.role === 'bios').map((file) => file.path);
    // Only psx BIOS — a favourites-only PS1 export ships scph5501.bin, not the Sega CD set.
    expect(bios).toContain('BIOS/scph5501.bin');
    expect(bios).not.toContain('BIOS/bios_CD_U.bin');
  });

  it('exports a misnamed image under its canonical name so the package is usable', async () => {
    const plan = planExport(
      await withBios(),
      { kind: 'systems', systems: ['psx'] },
      { includeBios: true },
    );
    const misnamed = plan.files.find((file) => file.from.endsWith('ps1-eu.bin'));
    expect(misnamed?.path).toBe('BIOS/scph5502.bin');
  });

  it('carries a bad/unknown file only under the explicit override', async () => {
    const plan = planExport(
      await withBios(),
      { kind: 'library' },
      { includeBios: true, includeUnidentifiedBios: true },
    );
    // The corrupt gba_bios.bin now travels, under its on-disk name.
    expect(plan.files.some((file) => file.path === 'BIOS/gba_bios.bin')).toBe(true);
  });
});

describe('BIOS subfolders are an input, never an output (§22.6, task 24.4)', () => {
  const PSX_MD5 = '490f666e1afb15b7362b406ed1cea246';

  async function withSubfolderBios(
    files: readonly { path: string; md5?: string }[],
  ): Promise<LibraryIndex> {
    return {
      ...(await buildIndex()),
      bios: {
        biosPath: `${FIXTURE_ROOT}/BIOS`,
        scannedAt: '2026-07-31T00:00:00.000Z',
        files: files.map((file, index) => ({
          path: file.path,
          size: 524288,
          mtimeMs: index + 1,
          ...(file.md5 === undefined ? {} : { md5: file.md5 }),
        })),
      },
    };
  }

  it('exports a subfoldered BIOS into a flat BIOS/ folder', async () => {
    // RetroArch's `system_directory` is one folder (§11.4), so that is what a
    // package must contain, whatever shape the library keeps locally.
    const index = await withSubfolderBios([
      { path: `${FIXTURE_ROOT}/BIOS/psx/scph5501.bin`, md5: PSX_MD5 },
    ]);
    const files = planBiosFiles(index, new Set(['psx']), true, { includeBios: true });
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe('BIOS/scph5501.bin');
    expect(files[0]?.from).toBe(`${FIXTURE_ROOT}/BIOS/psx/scph5501.bin`);
  });

  it('exports one copy when the same BIOS is held in both layouts', async () => {
    const index = await withSubfolderBios([
      { path: `${FIXTURE_ROOT}/BIOS/scph5501.bin`, md5: PSX_MD5 },
      { path: `${FIXTURE_ROOT}/BIOS/psx/scph5501.bin`, md5: PSX_MD5 },
    ]);
    const files = planBiosFiles(index, new Set(['psx']), true, { includeBios: true });
    expect(files.map((file) => file.path)).toEqual(['BIOS/scph5501.bin']);
  });

  it('flattens an unidentified file out of its subfolder too', async () => {
    const index = await withSubfolderBios([{ path: `${FIXTURE_ROOT}/BIOS/saturn/mystery.bin` }]);
    const files = planBiosFiles(index, new Set(['saturn']), true, {
      includeBios: true,
      includeUnidentifiedBios: true,
    });
    expect(files.map((file) => file.path)).toEqual(['BIOS/mystery.bin']);
  });
});

describe('a collection as an export scope (§22.7, task 25.3)', () => {
  async function withCollections(): Promise<LibraryIndex> {
    const index = await buildIndex();
    // Put one game from each of two systems into "Beat these".
    const games = { ...index.games };
    let tagged = 0;
    for (const [system, list] of Object.entries(games)) {
      if (list.length === 0 || tagged >= 2) {
        continue;
      }
      games[system] = list.map((game, position) =>
        position === 0
          ? { ...game, metadata: { ...game.metadata, collections: ['Beat these'] } }
          : game,
      );
      tagged += 1;
    }
    return { ...index, games };
  }

  it('resolves to the collection’s games, across systems', async () => {
    const index = await withCollections();
    const games = resolveExportGames(index, { kind: 'collection', name: 'Beat these' });
    expect(games).toHaveLength(2);
    expect(new Set(games.map((game) => game.system)).size).toBe(2);
  });

  it('matches the name case-insensitively, as everything else does', async () => {
    const index = await withCollections();
    expect(resolveExportGames(index, { kind: 'collection', name: 'BEAT THESE' })).toHaveLength(2);
  });

  it('resolves an unknown collection to nothing, rather than everything', async () => {
    // The dangerous failure would be a scope that silently widens to the whole
    // library; an empty scope is refused upstream, which is the safe direction.
    const index = await withCollections();
    expect(resolveExportGames(index, { kind: 'collection', name: 'Nothing here' })).toEqual([]);
  });

  it('plans a real export from a collection', async () => {
    const index = await withCollections();
    const plan = planExport(index, { kind: 'collection', name: 'Beat these' });
    expect(plan.games).toBe(2);
    expect(plan.files.length).toBeGreaterThan(0);
  });
});
