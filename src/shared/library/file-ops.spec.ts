import {
  cleanRomBaseName,
  isStillOrphaned,
  planRomOperation,
  renderGamelistPlans,
} from './file-ops';
import type { RomOperationPlan } from './file-ops';
import { readSystemGamelist } from './gamelist-io';
import type { SystemGamelist } from './gamelist-io';
import { libraryLayout } from './layout';
import { mergeScan } from './library-index';
import type { IndexedGame, LibraryIndex } from './library-index';
import { scanLibrary } from './scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';
import type { MemoryFs } from './testing/memory-fs';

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

describe('ROM operations next to a same-named sibling (review M5)', () => {
  const ZIP = 'Golden Sun (USA, Europe).zip';

  /** gba with `Golden Sun.gba` *and* `Golden Sun.zip` — only the `.gba` has a `<game>`. */
  async function withSibling(): Promise<{ fs: MemoryFs; index: LibraryIndex }> {
    const fs = createFixtureLibrary();
    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/${ZIP}`, { size: 4096, mtimeMs: 1 });
    const scan = await scanLibrary(fs, { rootPath: FIXTURE_ROOT, now: FIXED_CLOCK });
    return { fs, index: mergeScan(undefined, scan, { revision: 'r1' }) };
  }

  function zipOf(index: LibraryIndex): IndexedGame {
    const game = (index.games['gba'] ?? []).find((candidate) => candidate.extension === '.zip');
    if (game === undefined) {
      throw new Error('no zip');
    }
    return game;
  }

  async function render(fs: MemoryFs, plans: RomOperationPlan['gamelists']) {
    const layout = libraryLayout(fs, FIXTURE_ROOT);
    const read = new Map<string, SystemGamelist>();
    for (const plan of plans) {
      read.set(plan.system, await readSystemGamelist(fs, layout, plan.system));
    }
    return renderGamelistPlans(plans, (system) => read.get(system)!);
  }

  it('deleting one leaves the sibling’s `<game>` and shared art alone', async () => {
    const { fs, index } = await withSibling();
    const zip = zipOf(index);

    const plan = planRomOperation(index, {
      kind: 'delete',
      system: 'gba',
      romPath: zip.romPath,
      deleteMedia: true,
      deleteGamelistEntry: true,
    });

    // The cover the `.zip` "has" is the `.gba`'s cover — the very same file.
    expect(zip.media.covers).toBeDefined();
    expect(plan.deletes).toEqual([zip.romPath]);
    expect(plan.gamelists[0]?.removals).toEqual([{ fileName: ZIP, exact: true }]);
    expect(plan.warnings.join(' ')).toContain('Golden Sun (USA, Europe).gba');

    const [rendered] = await render(fs, plan.gamelists);
    expect(rendered?.text).toContain('<path>./Golden Sun (USA, Europe).gba</path>');
  });

  it('keeps the shared art when only the case of the name changes', async () => {
    const { index } = await withSibling();
    const game = zipOf(index);
    const plan = planRomOperation(index, {
      kind: 'rename',
      system: 'gba',
      romPath: game.romPath,
      newName: 'GOLDEN SUN (USA, Europe)',
    });
    expect(Object.keys(game.media).length).toBeGreaterThan(0);
    expect(plan.newGame?.media).toEqual(game.media);
  });

  it('renaming one neither takes the sibling’s art nor rewrites its `<game>`', async () => {
    const { fs, index } = await withSibling();

    const plan = planRomOperation(index, {
      kind: 'rename',
      system: 'gba',
      romPath: zipOf(index).romPath,
      newName: 'Golden Sun Zipped',
    });

    expect(plan.moves.map((move) => move.role)).toEqual(['rom']);
    expect(plan.newGame?.media).toEqual({});
    expect(plan.gamelists[0]?.writes[0]).toMatchObject({ exact: true });

    const [rendered] = await render(fs, plan.gamelists);
    // The `.gba`'s entry still names the `.gba`; the renamed zip gets its own.
    expect(rendered?.text).toContain('<path>./Golden Sun (USA, Europe).gba</path>');
    expect(rendered?.text).toContain('<path>./Golden Sun Zipped.zip</path>');
  });
});

describe('renderGamelistPlans', () => {
  it('carries a moved game’s unmanaged fields into the target gamelist (review M6)', async () => {
    const fs = createFixtureLibrary();
    const index = await buildIndex();
    const plan = planRomOperation(index, {
      kind: 'move',
      system: 'gba',
      romPath: gameOf(index, 'gba', 'Golden Sun (USA, Europe)').romPath,
      targetSystem: 'snes',
    });
    const layout = libraryLayout(fs, FIXTURE_ROOT);
    const gba = await readSystemGamelist(fs, layout, 'gba');
    const snes = await readSystemGamelist(fs, layout, 'snes');

    const rendered = renderGamelistPlans(plan.gamelists, (system) =>
      system === 'gba' ? gba : snes,
    );

    const target = rendered.find((entry) => entry.system === 'snes')?.text ?? '';
    expect(target).toContain('<path>./Golden Sun (USA, Europe).gba</path>');
    expect(target).toContain('<name>Golden Sun</name>');
    // Not a field this app manages — it used to stay behind in gba and vanish.
    expect(target).toContain('<scrap-source>skraper</scrap-source>');
    const source = rendered.find((entry) => entry.system === 'gba')?.text ?? '';
    expect(source).not.toContain('Golden Sun (USA, Europe).gba');
  });

  it('refuses, before anything moves, a gamelist with content but no <gameList> (M12)', async () => {
    const fs = createFixtureLibrary();
    fs.addFile(`${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`, { content: '<games><g/></games>' });
    const index = await buildIndex();
    const plan = planRomOperation(index, {
      kind: 'delete',
      system: 'gba',
      romPath: gameOf(index, 'gba', 'Advance Wars (USA)').romPath,
      deleteMedia: false,
      deleteGamelistEntry: true,
    });
    const gba = await readSystemGamelist(fs, libraryLayout(fs, FIXTURE_ROOT), 'gba');

    expect(() => renderGamelistPlans(plan.gamelists, () => gba)).toThrow(
      expect.objectContaining({ code: 'io' }),
    );
  });
});

describe('isStillOrphaned (review M8)', () => {
  it('is false once a ROM with that basename is indexed or on disk again', async () => {
    const index = await buildIndex();

    expect(isStillOrphaned(index, 'gba', 'Deleted Game (USA)', [])).toBe(true);
    // Imported since the scan: the index knows it, the orphan list does not.
    expect(isStillOrphaned(index, 'gba', 'golden sun (usa, europe)', [])).toBe(false);
    // Copied in by hand: only the folder knows.
    expect(isStillOrphaned(index, 'gba', 'Deleted Game (USA)', ['Deleted Game (USA).7z'])).toBe(
      false,
    );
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
