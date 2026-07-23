import { filterGamelist, planExport, resolveExportGames } from './export-plan';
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
    expect(cover?.path).toBe('Data/gba/covers/Golden Sun (USA, Europe).png');
    // A differently-cased source keeps its own on-disk spelling in the export.
    expect(
      media.some((file) => file.path === 'Data/gba/titlescreens/golden sun (usa, europe).png'),
    ).toBe(true);

    // ROM bytes are summed for the preview; media sizes are not indexed.
    expect(plan.romBytes).toBe(
      (index.games['gba'] ?? []).reduce((total, game) => total + game.romSize, 0),
    );
  });

  it('produces one gamelist plan per exported system, listing its basenames (task 9.3)', async () => {
    const index = await buildIndex();
    const plan = planExport(index, { kind: 'library' });

    expect(plan.systems.length).toBe(
      index.systems.filter((s) => (index.games[s.key] ?? []).length > 0).length,
    );
    const gba = plan.gamelists.find((entry) => entry.system === 'gba');
    expect(gba?.path).toBe('gamelists/gba/gamelist.xml');
    expect(gba?.basenames).toContain('Golden Sun (USA, Europe)');
    expect(gba?.basenames).toContain('Advance Wars (USA)');
    expect(gba?.basenames.length).toBe((index.games['gba'] ?? []).length);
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
    expect(plan.gamelists).toHaveLength(1);
    expect(plan.gamelists[0]?.basenames).toEqual(['Golden Sun (USA, Europe)']);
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
