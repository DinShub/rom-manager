import { runFileTransaction } from './file-transaction';
import { MemoryFs } from './testing/memory-fs';

const ROOT = '/lib';

function library(): MemoryFs {
  return new MemoryFs()
    .addFile(`${ROOT}/Roms/gba/Golden Sun.gba`, { content: 'ROM', mtimeMs: 10 })
    .addFile(`${ROOT}/Data/gba/covers/Golden Sun.png`, { content: 'COVER', mtimeMs: 11 })
    .addFile(`${ROOT}/gamelists/gba/gamelist.xml`, { content: '<gameList/>', mtimeMs: 12 });
}

describe('runFileTransaction (§8.4, task 8.1)', () => {
  it('moves every file and reports what it did', async () => {
    const fs = library();
    const report = await runFileTransaction(fs, async (tx) => {
      await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/Golden Sun 2.gba`);
      await tx.move(
        `${ROOT}/Data/gba/covers/Golden Sun.png`,
        `${ROOT}/Data/gba/covers/Golden Sun 2.png`,
      );
    });

    expect(await fs.stat(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBeUndefined();
    expect(await fs.readTextFile(`${ROOT}/Roms/gba/Golden Sun 2.gba`)).toBe('ROM');
    expect(await fs.readTextFile(`${ROOT}/Data/gba/covers/Golden Sun 2.png`)).toBe('COVER');
    expect(report).toEqual({ moved: 2, deleted: 0, written: 0 });
  });

  it('rolls the earlier moves back when a later one fails', async () => {
    const fs = library();
    // A locked file is the one that will not move — the mid-transaction failure.
    fs.addFile(`${ROOT}/Data/gba/covers/Golden Sun.png`, { content: 'COVER', unreadable: true });

    await expect(
      runFileTransaction(fs, async (tx) => {
        await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/Golden Sun 2.gba`);
        await tx.move(
          `${ROOT}/Data/gba/covers/Golden Sun.png`,
          `${ROOT}/Data/gba/covers/Golden Sun 2.png`,
        );
      }),
    ).rejects.toThrow(/permission denied/);

    // The ROM is back where it started, and nothing landed at the new names.
    expect(await fs.readTextFile(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBe('ROM');
    expect(await fs.stat(`${ROOT}/Roms/gba/Golden Sun 2.gba`)).toBeUndefined();
    expect(await fs.stat(`${ROOT}/Data/gba/covers/Golden Sun 2.png`)).toBeUndefined();
  });

  it('stages a delete so it can be undone, and only removes it on commit', async () => {
    const fs = library();
    const report = await runFileTransaction(fs, async (tx) => {
      await tx.stageDelete(`${ROOT}/Roms/gba/Golden Sun.gba`);
    });

    expect(await fs.stat(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBeUndefined();
    expect(report.deleted).toBe(1);
    // The staging temp is cleaned up — no debris left in the folder.
    const entries = await fs.readDirectory(`${ROOT}/Roms/gba`);
    expect(entries.some((entry) => entry.name.includes('romop'))).toBe(false);
  });

  it('restores a staged delete when a later step throws', async () => {
    const fs = library();
    await expect(
      runFileTransaction(fs, async (tx) => {
        await tx.stageDelete(`${ROOT}/Roms/gba/Golden Sun.gba`);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(await fs.readTextFile(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBe('ROM');
  });

  it('treats deleting an already-missing file as nothing to do', async () => {
    const fs = library();
    const report = await runFileTransaction(fs, async (tx) => {
      await tx.stageDelete(`${ROOT}/Roms/gba/Never Existed.gba`);
    });

    expect(report.deleted).toBe(0);
  });

  it('rewrites a text file, keeping a .bak, and restores it on rollback', async () => {
    const fs = library();
    await expect(
      runFileTransaction(fs, async (tx) => {
        await tx.writeText(`${ROOT}/gamelists/gba/gamelist.xml`, '<gameList><changed/></gameList>');
        // A failure after the write proves the write is undoable.
        await tx.move(`${ROOT}/missing.file`, `${ROOT}/x`);
      }),
    ).rejects.toThrow();

    expect(await fs.readTextFile(`${ROOT}/gamelists/gba/gamelist.xml`)).toBe('<gameList/>');
    // The backup taken before the doomed write survives — a courtesy, not a leak.
    expect(await fs.readTextFile(`${ROOT}/gamelists/gba/gamelist.xml.bak`)).toBe('<gameList/>');
  });

  it('commits a full rename-shaped transaction: moves plus a gamelist write', async () => {
    const fs = library();
    const report = await runFileTransaction(fs, async (tx) => {
      await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/Golden Sun 2.gba`);
      await tx.move(
        `${ROOT}/Data/gba/covers/Golden Sun.png`,
        `${ROOT}/Data/gba/covers/Golden Sun 2.png`,
      );
      await tx.writeText(`${ROOT}/gamelists/gba/gamelist.xml`, '<gameList><renamed/></gameList>');
    });

    expect(report).toEqual({ moved: 2, deleted: 0, written: 1 });
    expect(await fs.readTextFile(`${ROOT}/gamelists/gba/gamelist.xml`)).toBe(
      '<gameList><renamed/></gameList>',
    );
  });
});
