import { parseGamelist } from './gamelist';
import { gameMetadataWrite, readSystemGamelist, writeSystemGamelist } from './gamelist-io';
import { libraryLayout } from './layout';
import type { GamelistLocation } from './layout';
import { mergeScan } from './library-index';
import type { LibraryIndex } from './library-index';
import { scanLibrary } from './scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from './testing/fixture-library';
import { MemoryFs } from './testing/memory-fs';

function layoutOf(fs: MemoryFs) {
  return libraryLayout(fs, FIXTURE_ROOT);
}

const CANONICAL = `${FIXTURE_ROOT}/gamelists/gba/gamelist.xml`;

describe('readSystemGamelist', () => {
  it('prefers the configured location over any legacy copy (§6)', async () => {
    const fs = createFixtureLibrary();

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'gba');

    expect(gamelist.sourcePath).toBe(CANONICAL);
    // Read from where a write would go: nothing was imported.
    expect(gamelist.path).toBe(CANONICAL);
    expect(gamelist.entries).toHaveLength(3);
    expect(gamelist.mtimeMs).toBe(1_700_000_100_000);
  });

  it('imports from `Roms/<system>` when there is nothing else (task 4.2)', async () => {
    const fs = createFixtureLibrary();

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'nes');

    expect(gamelist.sourcePath).toBe(`${FIXTURE_ROOT}/Roms/nes/gamelist.xml`);
    // A write would still go to the ES-DE location, not back to the legacy one.
    expect(gamelist.path).toBe(`${FIXTURE_ROOT}/gamelists/nes/gamelist.xml`);
  });

  it('imports from `Data/<system>` too', async () => {
    const fs = createFixtureLibrary();

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'gbc');

    expect(gamelist.sourcePath).toBe(`${FIXTURE_ROOT}/Data/gbc/gamelist.xml`);
    expect(gamelist.entries[0]?.basename).toBe('Pokemon - Crystal Version (USA, Europe)');
  });

  it('answers plainly for a system with no gamelist anywhere', async () => {
    const fs = createFixtureLibrary();

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'weirdsystem');

    expect(gamelist.sourcePath).toBeUndefined();
    expect(gamelist.entries).toEqual([]);
    expect(gamelist.malformed).toBe(false);
  });

  it('reports an unreadable file instead of pretending it is empty', async () => {
    const fs = createFixtureLibrary();

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'psx');

    expect(gamelist.unreadable).toContain('EACCES');
    expect(gamelist.entries).toEqual([]);
  });

  it('follows the configured location, and treats the default one as legacy', async () => {
    const fs = createFixtureLibrary();
    const location: GamelistLocation = { mode: 'roms' };

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'gba', { location });

    // `Roms/gba/gamelist.xml` is the configured file now, empty as it is —
    // and the richer `gamelists/` copy is demoted to a legacy fallback.
    expect(gamelist.sourcePath).toBe(`${FIXTURE_ROOT}/Roms/gba/gamelist.xml`);
    expect(gamelist.path).toBe(`${FIXTURE_ROOT}/Roms/gba/gamelist.xml`);
    expect(gamelist.entries).toEqual([]);
  });

  it('reads a custom folder outside the library', async () => {
    const fs = createFixtureLibrary();
    fs.addFile('X:/shared/gba/gamelist.xml', {
      content: '<gameList><game><path>./Golden Sun (USA, Europe).gba</path></game></gameList>',
    });
    const location: GamelistLocation = { mode: 'custom', path: 'X:/shared' };

    const gamelist = await readSystemGamelist(fs, layoutOf(fs), 'gba', { location });

    expect(gamelist.sourcePath).toBe('X:/shared/gba/gamelist.xml');
    expect(gamelist.entries).toHaveLength(1);
  });
});

describe('writeSystemGamelist', () => {
  it('writes to the configured location and keeps one `.bak` (§6, task 4.3)', async () => {
    const fs = createFixtureLibrary();
    const before = fs.contentOf(CANONICAL);

    const result = await writeSystemGamelist(fs, layoutOf(fs), 'gba', [
      { fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'Golden Sun II' } },
    ]);

    expect(result.path).toBe(CANONICAL);
    expect(result.created).toBe(false);
    expect(result.backupPath).toBe(`${CANONICAL}.bak`);
    expect(fs.contentOf(`${CANONICAL}.bak`)).toBe(before);
    expect(fs.contentOf(CANONICAL)).toContain('<name>Golden Sun II</name>');
  });

  it('replaces only the previous backup, never stacking copies', async () => {
    const fs = createFixtureLibrary();
    const layout = layoutOf(fs);
    const write = { fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'One' } };

    await writeSystemGamelist(fs, layout, 'gba', [write]);
    await writeSystemGamelist(fs, layout, 'gba', [{ ...write, metadata: { name: 'Two' } }]);

    expect(fs.contentOf(`${CANONICAL}.bak`)).toContain('<name>One</name>');
    expect(fs.contentOf(`${CANONICAL}.bak.bak`)).toBeUndefined();
  });

  it('creates the file and its folder for a system that had none', async () => {
    const fs = createFixtureLibrary();

    const result = await writeSystemGamelist(fs, layoutOf(fs), 'weirdsystem', [
      { fileName: 'Mystery Game.bin', metadata: { name: 'Mystery Game' } },
    ]);

    expect(result.created).toBe(true);
    expect(result.backupPath).toBeUndefined();
    expect(fs.contentOf(`${FIXTURE_ROOT}/gamelists/weirdsystem/gamelist.xml`)).toContain(
      '<path>./Mystery Game.bin</path>',
    );
  });

  it('imports a legacy copy into the ES-DE location without moving it (task 4.2)', async () => {
    const fs = createFixtureLibrary();
    const layout = layoutOf(fs);
    const legacy = `${FIXTURE_ROOT}/Roms/nes/gamelist.xml`;
    const before = fs.contentOf(legacy);
    // A real caller edits the entry it read, rather than inventing a new one.
    const existing = await readSystemGamelist(fs, layout, 'nes');
    const entry = existing.entries[0];

    const result = await writeSystemGamelist(fs, layout, 'nes', [
      { fileName: 'Super Mario Bros. (World).nes', metadata: { ...entry?.metadata, rating: 1 } },
    ]);

    expect(result.importedFrom).toBe(legacy);
    expect(result.created).toBe(true);
    // The legacy file is left exactly as it was — another tool still owns it.
    expect(fs.contentOf(legacy)).toBe(before);

    const contents = fs.contentOf(`${FIXTURE_ROOT}/gamelists/nes/gamelist.xml`) ?? '';
    expect(parseGamelist(contents).entries[0]?.metadata).toEqual({
      name: 'Super Mario Bros.',
      genre: 'Platform',
      rating: 1,
    });
    // Proof the whole document came across, not just the fields the app models:
    // nothing in the caller's write could have produced this.
    expect(contents).toContain('<md5>8e3630a5c58e7a17f0bcbe0a1d0b1a4a</md5>');
  });

  it('replaces the fields it is given, clearing the ones it is not', async () => {
    const fs = createFixtureLibrary();

    // The contract is a whole-entry replacement: this is how 6.1 clears a field.
    await writeSystemGamelist(fs, layoutOf(fs), 'nes', [
      { fileName: 'Super Mario Bros. (World).nes', metadata: { name: 'Super Mario Bros.' } },
    ]);

    const contents = fs.contentOf(`${FIXTURE_ROOT}/gamelists/nes/gamelist.xml`) ?? '';
    expect(contents).not.toContain('<genre>');
    // …but a field the app does not manage is not the app's to clear.
    expect(contents).toContain('<md5>');
  });

  it('refuses to overwrite a file it could not read', async () => {
    const fs = createFixtureLibrary();

    await expect(
      writeSystemGamelist(fs, layoutOf(fs), 'psx', [
        { fileName: 'Final Fantasy VII (USA) (Disc 1).chd', metadata: { name: 'FF7' } },
      ]),
    ).rejects.toMatchObject({ code: 'io' });
  });

  it('refuses to write over a file with content but no <gameList> (review M12)', async () => {
    const fs = createFixtureLibrary();
    // What a UTF-16 file read as bytes, or some other tool's XML, looks like:
    // content, and no root this app can edit.
    const foreign = '<?xml version="1.0"?>\n<games><entry>Golden Sun</entry></games>\n';
    fs.addFile(CANONICAL, { content: foreign });

    await expect(
      writeSystemGamelist(fs, layoutOf(fs), 'gba', [
        { fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'Golden Sun' } },
      ]),
    ).rejects.toMatchObject({ code: 'io', message: expect.stringContaining('<gameList>') });
    // Nothing replaced it, and no backup was made of it either.
    expect(fs.contentOf(CANONICAL)).toBe(foreign);
    expect(fs.contentOf(`${CANONICAL}.bak`)).toBeUndefined();
  });

  it('still writes over an empty file — there is nothing in it to lose', async () => {
    const fs = createFixtureLibrary();
    fs.addFile(CANONICAL, { content: '  \n' });

    await writeSystemGamelist(fs, layoutOf(fs), 'gba', [
      { fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'Golden Sun' } },
    ]);

    expect(fs.contentOf(CANONICAL)).toContain('<name>Golden Sun</name>');
  });

  it('never replaces the `.bak` with a recovered file, and keeps the original (M12)', async () => {
    const fs = createFixtureLibrary();
    const layout = layoutOf(fs);
    const lastGood = fs.contentOf(CANONICAL);
    await writeSystemGamelist(fs, layout, 'gba', [
      { fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'Golden Sun' } },
    ]);
    // Something truncates the file: it still parses as far as it got.
    const truncated =
      '<?xml version="1.0"?>\n<gameList>\n  <game>\n    <path>./Golden Sun (USA, Europe).gba</path>\n    <name>Gold';
    fs.addFile(CANONICAL, { content: truncated });

    const first = await writeSystemGamelist(fs, layout, 'gba', [
      { fileName: 'Advance Wars (USA).gba', metadata: { name: 'Advance Wars' } },
    ]);

    expect(first.backupPath).toBe(`${CANONICAL}.malformed.bak`);
    expect(fs.contentOf(`${CANONICAL}.malformed.bak`)).toBe(truncated);
    // The `.bak` still holds the last good version, not the truncated bytes.
    expect(fs.contentOf(`${CANONICAL}.bak`)).not.toBe(truncated);
    expect(fs.contentOf(`${CANONICAL}.bak`)).toContain('<scrap-source>skraper</scrap-source>');
    expect(lastGood).toContain('<scrap-source>skraper</scrap-source>');

    // The second write is the one that used to lose the original for good.
    await writeSystemGamelist(fs, layout, 'gba', [
      { fileName: 'Advance Wars (USA).gba', metadata: { name: 'Advance Wars 2' } },
    ]);
    expect(fs.contentOf(`${CANONICAL}.malformed.bak`)).toBe(truncated);
  });

  it('numbers a second malformed backup rather than replacing the first', async () => {
    const fs = createFixtureLibrary();
    const layout = layoutOf(fs);
    fs.addFile(`${CANONICAL}.malformed.bak`, { content: 'older' });
    fs.addFile(CANONICAL, { content: '<gameList><game><path>./A.gba</path><name>A' });

    const result = await writeSystemGamelist(fs, layout, 'gba', [
      { fileName: 'A.gba', metadata: { name: 'A' } },
    ]);

    expect(result.backupPath).toBe(`${CANONICAL}.malformed-2.bak`);
    expect(fs.contentOf(`${CANONICAL}.malformed.bak`)).toBe('older');
  });

  it('writes where the setting says, not where the default is (task 4.5)', async () => {
    const fs = createFixtureLibrary();
    const location: GamelistLocation = { mode: 'custom', path: 'X:/shared' };

    const result = await writeSystemGamelist(
      fs,
      layoutOf(fs),
      'gba',
      [{ fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'Golden Sun' } }],
      { location },
    );

    expect(result.path).toBe('X:/shared/gba/gamelist.xml');
    // The library's own gamelist is not touched by a write aimed elsewhere.
    expect(fs.contentOf(CANONICAL)).toContain('<scrap-source>skraper</scrap-source>');
  });

  it('reuses a gamelist already read rather than reading it twice', async () => {
    const fs = createFixtureLibrary();
    const layout = layoutOf(fs);
    const existing = await readSystemGamelist(fs, layout, 'gba');
    const reads = () => fs.calls.filter((call) => call === `readTextFile ${CANONICAL}`).length;
    const before = reads();

    await writeSystemGamelist(
      fs,
      layout,
      'gba',
      [{ fileName: 'Golden Sun (USA, Europe).gba', metadata: { name: 'Golden Sun' } }],
      { existing },
    );

    expect(reads()).toBe(before);
  });
});

describe('gameMetadataWrite (review H5)', () => {
  const PSX = `${FIXTURE_ROOT}/gamelists/psx/gamelist.xml`;

  async function discLibrary(): Promise<{ fs: MemoryFs; index: LibraryIndex }> {
    const fs = new MemoryFs()
      .addFile(`${FIXTURE_ROOT}/Roms/psx/Game.cue`, { size: 100, mtimeMs: 1 })
      .addFile(`${FIXTURE_ROOT}/Roms/psx/Game.bin`, { size: 9000, mtimeMs: 1 })
      .addFile(PSX, {
        content: [
          '<?xml version="1.0"?>',
          '<gameList>',
          '\t<game>',
          '\t\t<path>./Game.bin</path>',
          '\t\t<name>Track data</name>',
          '\t\t<hidden>true</hidden>',
          '\t</game>',
          '</gameList>',
          '',
        ].join('\n'),
      });
    const scan = await scanLibrary(fs, { rootPath: FIXTURE_ROOT });
    return { fs, index: mergeScan(undefined, scan, { revision: 'r1' }) };
  }

  it('saves a `.cue`’s edit as its own `<game>`, leaving the `.bin`’s alone', async () => {
    const { fs, index } = await discLibrary();
    const cue = (index.games['psx'] ?? []).find((game) => game.extension === '.cue')!;

    await writeSystemGamelist(fs, layoutOf(fs), 'psx', [
      gameMetadataWrite(index, cue, { name: 'Game', playcount: 1 }),
    ]);

    const games = parseGamelist(fs.contentOf(PSX) ?? '').entries;
    expect(games.map((entry) => [entry.path, entry.metadata.name, entry.metadata.hidden])).toEqual([
      ['./Game.bin', 'Track data', true],
      ['./Game.cue', 'Game', undefined],
    ]);
  });

  it('keeps the basename fallback for a game with no sibling', async () => {
    const fs = createFixtureLibrary();
    const scan = await scanLibrary(fs, { rootPath: FIXTURE_ROOT });
    const index = mergeScan(undefined, scan, { revision: 'r1' });
    const game = (index.games['gba'] ?? [])[0]!;

    expect(gameMetadataWrite(index, game, {}).exact).toBeUndefined();
  });
});
