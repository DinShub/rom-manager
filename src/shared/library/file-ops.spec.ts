import { cleanRomBaseName, planRomOperation } from './file-ops';
import { mergeScan } from './library-index';
import type { IndexedGame, LibraryIndex } from './library-index';
import { scanLibrary } from './scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';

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

describe('planRomOperation — rename (task 8.2)', () => {
  it('moves the ROM and every media file, and updates the gamelist in place', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    const plan = planRomOperation(index, {
      kind: 'rename',
      system: 'gba',
      romPath: game.romPath,
      newName: 'Golden Sun Remastered',
    });

    expect(plan.kind).toBe('rename');
    expect(plan.newBasename).toBe('Golden Sun Remastered');

    const rom = plan.moves.find((move) => move.role === 'rom');
    expect(rom?.from).toBe(game.romPath);
    expect(rom?.to).toBe(`${FIXTURE_ROOT}/Roms/gba/Golden Sun Remastered.gba`);

    // Golden Sun has covers, titlescreens, videos and manuals in the fixture.
    const mediaMoves = plan.moves.filter((move) => move.role === 'media');
    expect(mediaMoves).toHaveLength(4);
    expect(plan.moves.find((move) => move.mediaType === 'covers')?.to).toBe(
      `${FIXTURE_ROOT}/Data/gba/covers/Golden Sun Remastered.png`,
    );
    // A differently-cased source file adopts the new basename's spelling.
    expect(plan.moves.find((move) => move.mediaType === 'titlescreens')?.to).toBe(
      `${FIXTURE_ROOT}/Data/gba/titlescreens/Golden Sun Remastered.png`,
    );

    // The gamelist entry is rewritten in place — matched by the old name.
    expect(plan.gamelists).toHaveLength(1);
    expect(plan.gamelists[0]).toMatchObject({
      system: 'gba',
      writes: [
        { fileName: 'Golden Sun Remastered.gba', matchName: 'Golden Sun (USA, Europe).gba' },
      ],
      removals: [],
    });

    // The resulting index entry, and the entry to drop.
    expect(plan.newGame?.basename).toBe('Golden Sun Remastered');
    expect(plan.newGame?.romPath).toBe(rom?.to);
    expect(plan.newGame?.media.covers).toBe(
      `${FIXTURE_ROOT}/Data/gba/covers/Golden Sun Remastered.png`,
    );
    expect(plan.removeGame.romPath).toBe(game.romPath);
  });

  it('lists every changed file for the confirmation dialog (task 8.5)', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    const plan = planRomOperation(index, {
      kind: 'rename',
      system: 'gba',
      romPath: game.romPath,
      newName: 'Golden Sun Remastered',
    });

    const rom = plan.changes.find((change) => change.role === 'rom');
    expect(rom).toMatchObject({ action: 'rename', name: 'Golden Sun (USA, Europe).gba' });
    expect(rom?.newName).toBe('Golden Sun Remastered.gba');
    expect(plan.changes.filter((change) => change.role === 'media')).toHaveLength(4);
    expect(
      plan.changes.some((change) => change.role === 'gamelist' && change.action === 'update'),
    ).toBe(true);
  });

  it('refuses a name another ROM already uses', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    expect(() =>
      planRomOperation(index, {
        kind: 'rename',
        system: 'gba',
        romPath: game.romPath,
        newName: 'Advance Wars (USA)',
      }),
    ).toThrow(/already exists/);
  });

  it('refuses an empty or unchanged name', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    expect(() =>
      planRomOperation(index, {
        kind: 'rename',
        system: 'gba',
        romPath: game.romPath,
        newName: '   ',
      }),
    ).toThrow(/Enter a name/);
    expect(() =>
      planRomOperation(index, {
        kind: 'rename',
        system: 'gba',
        romPath: game.romPath,
        newName: 'Golden Sun (USA, Europe)',
      }),
    ).toThrow(/already the ROM/);
  });
});

describe('planRomOperation — move (task 8.3)', () => {
  it('moves ROM and media into the target system and shifts the gamelist entry', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    const plan = planRomOperation(index, {
      kind: 'move',
      system: 'gba',
      romPath: game.romPath,
      targetSystem: 'snes',
    });

    expect(plan.targetSystem).toBe('snes');
    expect(plan.moves.find((move) => move.role === 'rom')?.to).toBe(
      `${FIXTURE_ROOT}/Roms/snes/Golden Sun (USA, Europe).gba`,
    );
    expect(plan.moves.find((move) => move.mediaType === 'covers')?.to).toBe(
      `${FIXTURE_ROOT}/Data/snes/covers/Golden Sun (USA, Europe).png`,
    );

    // Removed from the source gamelist, written into the target's.
    const source = plan.gamelists.find((entry) => entry.system === 'gba');
    const target = plan.gamelists.find((entry) => entry.system === 'snes');
    expect(source?.removals).toEqual([{ fileName: 'Golden Sun (USA, Europe).gba' }]);
    expect(target?.writes[0]?.fileName).toBe('Golden Sun (USA, Europe).gba');

    expect(plan.newGame?.system).toBe('snes');
    expect(plan.removeGame.system).toBe('gba');

    // snes does not list `.gba`, so the plan warns before anything is confirmed.
    expect(plan.warnings.join(' ')).toMatch(/does not list/);
  });

  it('refuses a move to the same system or an unknown one', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    expect(() =>
      planRomOperation(index, {
        kind: 'move',
        system: 'gba',
        romPath: game.romPath,
        targetSystem: 'gba',
      }),
    ).toThrow(/already in that system/);
    expect(() =>
      planRomOperation(index, {
        kind: 'move',
        system: 'gba',
        romPath: game.romPath,
        targetSystem: 'nope',
      }),
    ).toThrow(/not a system/);
  });
});

describe('planRomOperation — delete (task 8.4)', () => {
  it('deletes only the ROM by default', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    const plan = planRomOperation(index, {
      kind: 'delete',
      system: 'gba',
      romPath: game.romPath,
      deleteMedia: false,
      deleteGamelistEntry: false,
    });

    expect(plan.deletes).toEqual([game.romPath]);
    expect(plan.gamelists).toHaveLength(0);
    expect(plan.newGame).toBeUndefined();
    expect(plan.removeGame.romPath).toBe(game.romPath);
  });

  it('deletes the media and removes the gamelist entry when asked', async () => {
    const index = await buildIndex();
    const game = gameOf(index, 'gba', 'Golden Sun (USA, Europe)');

    const plan = planRomOperation(index, {
      kind: 'delete',
      system: 'gba',
      romPath: game.romPath,
      deleteMedia: true,
      deleteGamelistEntry: true,
    });

    // ROM plus the four media files.
    expect(plan.deletes).toHaveLength(5);
    expect(plan.deletes).toContain(game.media.covers);
    expect(plan.gamelists[0]?.removals).toEqual([{ fileName: 'Golden Sun (USA, Europe).gba' }]);
    expect(plan.changes.filter((change) => change.action === 'delete').length).toBeGreaterThan(1);
  });
});

describe('cleanRomBaseName', () => {
  it('strips path separators and characters Windows forbids', () => {
    expect(cleanRomBaseName('a/b\\c', '.gba')).toBe('abc');
    expect(cleanRomBaseName('Game: X?', '.gba')).toBe('Game X');
  });

  it('drops the extension when the user typed it, case-insensitively', () => {
    expect(cleanRomBaseName('Golden Sun.gba', '.gba')).toBe('Golden Sun');
    expect(cleanRomBaseName('Golden Sun.GBA', '.gba')).toBe('Golden Sun');
  });

  it('trims trailing dots and spaces, and empties to nothing', () => {
    expect(cleanRomBaseName('Game.  ', '.gba')).toBe('Game');
    expect(cleanRomBaseName('   ', '.gba')).toBe('');
  });
});
