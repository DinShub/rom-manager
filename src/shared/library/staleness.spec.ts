import { mergeScan } from './library-index';
import type { IndexedGame, LibraryIndex } from './library-index';
import { scanLibrary } from './scanner';
import { checkFile, checkGameFreshness } from './staleness';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';
import { MemoryFs } from './testing/memory-fs';

const GOLDEN_SUN = 'Golden Sun (USA, Europe)';
const ROM_PATH = `${FIXTURE_ROOT}/Roms/gba/${GOLDEN_SUN}.gba`;
const COVER_PATH = `${FIXTURE_ROOT}/Data/gba/covers/${GOLDEN_SUN}.png`;

async function indexOf(fs: MemoryFs): Promise<LibraryIndex> {
  const scan = await scanLibrary(fs, {
    rootPath: FIXTURE_ROOT,
    now: () => new Date('2026-07-22T12:00:00.000Z'),
  });
  return mergeScan(undefined, scan, { revision: 'r1' });
}

function goldenSun(index: LibraryIndex): IndexedGame {
  const game = (index.games['gba'] ?? []).find((entry) => entry.basename === GOLDEN_SUN);
  if (game === undefined) {
    throw new Error('the fixture lost Golden Sun');
  }
  return game;
}

describe('checkGameFreshness (§5.6)', () => {
  it('confirms an entry that still matches the disk', async () => {
    const fs = createFixtureLibrary();
    const game = goldenSun(await indexOf(fs));

    expect(await checkGameFreshness(fs, game)).toEqual({
      system: 'gba',
      basename: GOLDEN_SUN,
      romPath: ROM_PATH,
      state: 'fresh',
      rom: 'fresh',
      media: [],
      stale: false,
    });
  });

  it('reports a ROM that was deleted behind the app’s back', async () => {
    const fs = createFixtureLibrary();
    const game = goldenSun(await indexOf(fs));
    fs.removeFile(ROM_PATH);

    expect(await checkGameFreshness(fs, game)).toMatchObject({
      state: 'missing',
      rom: 'missing',
      stale: true,
    });
  });

  it('reports a ROM that was replaced in place', async () => {
    const fs = createFixtureLibrary();
    const game = goldenSun(await indexOf(fs));
    fs.addFile(ROM_PATH, { size: 8_388_608, mtimeMs: 1_800_000_000_000 });

    expect(await checkGameFreshness(fs, game)).toMatchObject({
      state: 'changed',
      rom: 'changed',
      media: [],
      stale: true,
    });
  });

  it('names the media that changed, and leaves the game itself alone', async () => {
    const fs = createFixtureLibrary();
    const game = goldenSun(await indexOf(fs));
    fs.addFile(COVER_PATH, { size: 999, mtimeMs: 1_800_000_000_000 });
    fs.removeFile(`${FIXTURE_ROOT}/Data/gba/videos/${GOLDEN_SUN}.mp4`);

    const freshness = await checkGameFreshness(fs, game);

    // A cover the user swapped in Explorer does not make the game missing.
    expect(freshness.state).toBe('changed');
    expect(freshness.rom).toBe('fresh');
    expect(freshness.media).toEqual([
      { type: 'covers', path: COVER_PATH, state: 'changed' },
      {
        type: 'videos',
        path: `${FIXTURE_ROOT}/Data/gba/videos/${GOLDEN_SUN}.mp4`,
        state: 'missing',
      },
    ]);
  });

  it('skips the media sweep when only the ROM matters', async () => {
    const fs = createFixtureLibrary();
    const game = goldenSun(await indexOf(fs));
    fs.removeFile(COVER_PATH);
    const afterScan = fs.calls.length;

    const freshness = await checkGameFreshness(fs, game, { romOnly: true });

    expect(freshness).toMatchObject({ state: 'fresh', media: [] });
    expect(fs.calls.slice(afterScan)).toEqual([`stat ${ROM_PATH}`]);
  });
});

describe('checkFile', () => {
  it('treats an unreadable file as one it cannot use', async () => {
    const fs = new MemoryFs().addFile('L:/x/locked.gba', { unreadable: true });

    expect(await checkFile(fs, 'L:/x/locked.gba', { size: 1 })).toBe('missing');
  });

  it('ignores a facet the index never recorded', async () => {
    const fs = new MemoryFs().addFile('L:/x/rom.gba', { size: 10, mtimeMs: 5 });

    expect(await checkFile(fs, 'L:/x/rom.gba', { mtimeMs: 5 })).toBe('fresh');
    expect(await checkFile(fs, 'L:/x/rom.gba', {})).toBe('fresh');
    expect(await checkFile(fs, 'L:/x/rom.gba', { size: 11 })).toBe('changed');
  });

  it('calls a directory where a file should be missing', async () => {
    const fs = new MemoryFs().addDirectory('L:/x/rom.gba');

    expect(await checkFile(fs, 'L:/x/rom.gba', { size: 10 })).toBe('missing');
  });
});
