import { applyDiff, describeChanges, diffIndexes, emptySummary, summariseDiff } from './diff';
import { mergeScan } from './library-index';
import type { IndexedGame, LibraryIndex } from './library-index';
import { scanLibrary } from './scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';
import { MemoryFs } from './testing/memory-fs';

const FIXED_CLOCK = (): Date => new Date('2026-07-22T12:00:00.000Z');

async function indexOf(
  fs: MemoryFs,
  revision: string,
  previous?: LibraryIndex,
): Promise<LibraryIndex> {
  const scan = await scanLibrary(fs, { rootPath: FIXTURE_ROOT, now: FIXED_CLOCK });
  return mergeScan(previous, scan, { revision });
}

function basenames(games: readonly { basename: string }[]): string[] {
  return games.map((game) => game.basename).sort();
}

describe('diffIndexes', () => {
  it('reports nothing when nothing changed — the normal case (§5.4)', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');
    const diff = diffIndexes(previous, await indexOf(fs, 'r2', previous));

    expect(summariseDiff(diff)).toEqual(emptySummary());
    expect(describeChanges(summariseDiff(diff))).toBe('No changes');
    // A no-op diff still moves the revision on, so the next one has a base.
    expect(diff).toMatchObject({ baseRevision: 'r1', revision: 'r2' });
    expect(diff.warnings).toBeUndefined();
  });

  it('separates added, removed and updated games', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');

    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`, { size: 32, mtimeMs: 1 });
    fs.removeFile(`${FIXTURE_ROOT}/Roms/snes/Chrono Trigger (USA).smc`);
    fs.addFile(`${FIXTURE_ROOT}/Roms/nes/Super Mario Bros. (World).nes`, {
      size: 40_961,
      mtimeMs: 2,
    });

    const diff = diffIndexes(previous, await indexOf(fs, 'r2', previous));

    expect(basenames(diff.gamesAdded)).toEqual(['Mother 3 (Japan)']);
    expect(basenames(diff.gamesRemoved)).toEqual(['Chrono Trigger (USA)']);
    expect(basenames(diff.gamesUpdated)).toEqual(['Super Mario Bros. (World)']);
    expect(diff.systemsUpdated.map((system) => system.key).sort()).toEqual(['gba', 'snes']);
    expect(describeChanges(summariseDiff(diff))).toBe('+1 game, −1 removed, 1 updated');
  });

  it('reports a system that appeared and one that emptied out', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');

    fs.addFile(`${FIXTURE_ROOT}/Roms/n64/Super Mario 64 (USA).z64`, { size: 8, mtimeMs: 1 });
    for (const name of ['Super Mario World (USA).sfc', 'Chrono Trigger (USA).smc']) {
      fs.removeFile(`${FIXTURE_ROOT}/Roms/snes/${name}`);
    }

    const diff = diffIndexes(previous, await indexOf(fs, 'r2', previous));

    expect(diff.systemsAdded.map((system) => system.key)).toEqual(['n64']);
    expect(diff.systemsRemoved).toEqual(['snes']);
    expect(basenames(diff.gamesRemoved)).toEqual([
      'Chrono Trigger (USA)',
      'Super Mario World (USA)',
    ]);
    expect(diff.emptySystems).toEqual(['atari2600', 'snes']);
    expect(describeChanges(summariseDiff(diff))).toBe('+1 system, +1 game, −2 removed, −1 system');
  });
});

describe('applyDiff', () => {
  it('reproduces the rescanned index exactly, without rebuilding it', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');

    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`, { size: 32, mtimeMs: 1 });
    fs.removeFile(`${FIXTURE_ROOT}/Roms/gba/Homebrew Demo.zip`);
    fs.addFile(`${FIXTURE_ROOT}/Roms/n64/Super Mario 64 (USA).z64`, { size: 8, mtimeMs: 1 });
    fs.addFile(`${FIXTURE_ROOT}/Data/gba/covers/Advance Wars (USA).png`, {
      size: 1,
      mtimeMs: 1_800_000_000_000,
    });

    const next = await indexOf(fs, 'r2', previous);

    expect(applyDiff(previous, diffIndexes(previous, next))).toEqual(next);
  });

  it('refuses to patch an index it was not computed against', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');
    const diff = diffIndexes(previous, await indexOf(fs, 'r2', previous));

    expect(applyDiff({ ...previous, revision: 'something else' }, diff)).toBeUndefined();
  });

  it('keeps entries it did not touch identical, so the UI can leave them alone', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');
    fs.addFile(`${FIXTURE_ROOT}/Roms/gba/Mother 3 (Japan).gba`, { size: 32, mtimeMs: 1 });

    const patched = applyDiff(previous, diffIndexes(previous, await indexOf(fs, 'r2', previous)));

    // Reference equality: an untouched game is the very same object, so
    // Angular's tracking sees no change at all.
    expect(patched?.games['snes']?.[0]).toBe(previous.games['snes']?.[0]);
  });
});

describe('describeChanges', () => {
  it('reads the way §5.4 asks for', () => {
    expect(
      describeChanges({ ...emptySummary(), changed: true, gamesAdded: 3, gamesRemoved: 1 }),
    ).toBe('+3 games, −1 removed');
    expect(describeChanges({ ...emptySummary(), changed: true, gamesAdded: 1 })).toBe('+1 game');
    expect(describeChanges(emptySummary())).toBe('No changes');
  });
});

describe('summariseDiff', () => {
  it('counts what changed without looking at the entries', () => {
    const diff = {
      baseRevision: 'r1',
      revision: 'r2',
      scannedAt: '2026-07-22T12:00:00.000Z',
      systemsAdded: [],
      systemsRemoved: ['snes'],
      systemsUpdated: [],
      gamesAdded: [] as IndexedGame[],
      gamesRemoved: [{ system: 'snes', basename: 'a', romPath: 'L:/a' }],
      gamesUpdated: [] as IndexedGame[],
    };

    expect(summariseDiff(diff)).toEqual({
      systemsAdded: 0,
      systemsRemoved: 1,
      gamesAdded: 0,
      gamesRemoved: 1,
      gamesUpdated: 0,
      changed: true,
    });
  });
});

describe('BIOS in the diff (task 12.4)', () => {
  const inventory = {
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

  it('is carried only when it changed, and applies onto the renderer index', async () => {
    const fs = createFixtureLibrary();
    const previous = await indexOf(fs, 'r1');
    const next = { ...previous, revision: 'r2', bios: inventory };

    const diff = diffIndexes(previous, next);
    expect(diff.bios).toEqual(inventory);

    const applied = applyDiff(previous, diff);
    expect(applied?.bios).toEqual(inventory);
  });

  it('leaves bios out of a diff that did not touch it', async () => {
    const fs = createFixtureLibrary();
    const previous = { ...(await indexOf(fs, 'r1')), bios: inventory };
    const diff = diffIndexes(previous, { ...previous, revision: 'r2' });

    expect(diff.bios).toBeUndefined();
    // Applying it keeps the inventory the renderer already held.
    expect(applyDiff(previous, diff)?.bios).toEqual(inventory);
  });
});
