import { placeStagedFiles, runFileTransaction } from './file-transaction';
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

  it('renames a file to a different case of its own name (review, Low)', async () => {
    // MemoryFs folds case the way Windows does: `golden sun.gba` *is* the source.
    const fs = library();

    const report = await runFileTransaction(fs, async (tx) => {
      await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/golden sun.gba`);
    });

    expect(report.moved).toBe(1);
    expect(await fs.readTextFile(`${ROOT}/Roms/gba/golden sun.gba`)).toBe('ROM');
    expect(fs.paths()).toContain(`${ROOT}/Roms/gba/golden sun.gba`);
    expect(fs.paths()).not.toContain(`${ROOT}/Roms/gba/Golden Sun.gba`);
    expect(fs.paths().filter((path) => path.endsWith('.tmp'))).toEqual([]);
  });

  it('rolls a case-only rename back to the original spelling', async () => {
    const fs = library();
    fs.addFile(`${ROOT}/Data/gba/covers/Golden Sun.png`, { content: 'COVER', unreadable: true });

    await expect(
      runFileTransaction(fs, async (tx) => {
        await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/golden sun.gba`);
        await tx.move(
          `${ROOT}/Data/gba/covers/Golden Sun.png`,
          `${ROOT}/Data/gba/covers/golden sun.png`,
        );
      }),
    ).rejects.toThrow(/permission denied/);

    expect(fs.paths()).toContain(`${ROOT}/Roms/gba/Golden Sun.gba`);
    expect(await fs.readTextFile(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBe('ROM');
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

  it('fails the transaction when a file to delete cannot be stat-ed', async () => {
    const fs = library();
    // A Windows lock: the file is there, we simply cannot look at it. Read as
    // absence, this reported a successful delete having done nothing at all.
    fs.failOn(`${ROOT}/Roms/gba/Golden Sun.gba`, 'EBUSY', { onStat: true });

    await expect(
      runFileTransaction(fs, async (tx) => {
        await tx.stageDelete(`${ROOT}/Roms/gba/Golden Sun.gba`);
      }),
    ).rejects.toThrow(/EBUSY/);

    expect(fs.contentOf(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBe('ROM');
  });

  describe('a move that replaces an existing file', () => {
    it('restores the file it replaced when a later step fails', async () => {
      const fs = library().addFile(`${ROOT}/Roms/gba/Golden Sun 2.gba`, { content: 'SEQUEL' });

      await expect(
        runFileTransaction(fs, async (tx) => {
          await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/Golden Sun 2.gba`);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      // Both files are back, with their own bytes — the replaced one was
      // staged aside, not overwritten.
      expect(fs.contentOf(`${ROOT}/Roms/gba/Golden Sun.gba`)).toBe('ROM');
      expect(fs.contentOf(`${ROOT}/Roms/gba/Golden Sun 2.gba`)).toBe('SEQUEL');
    });

    it('drops the replaced file only once the transaction commits', async () => {
      const fs = library().addFile(`${ROOT}/Roms/gba/Golden Sun 2.gba`, { content: 'SEQUEL' });

      const report = await runFileTransaction(fs, async (tx) => {
        await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/Golden Sun 2.gba`);
      });

      expect(report.moved).toBe(1);
      expect(fs.contentOf(`${ROOT}/Roms/gba/Golden Sun 2.gba`)).toBe('ROM');
      // No staging debris survives a commit.
      expect(fs.paths().filter((path) => path.includes('romop'))).toEqual([]);
    });

    it('leaves the staged copy on disk rather than overwrite an undo that failed', async () => {
      const fs = library().addFile(`${ROOT}/Roms/gba/Golden Sun 2.gba`, { content: 'SEQUEL' });
      // The move goes through, then cannot be undone: nothing can be written
      // back to the ROM's old name, so `Golden Sun 2.gba → Golden Sun.gba`
      // fails while the file it displaced is still staged aside.
      fs.failOn(`${ROOT}/Roms/gba/Golden Sun.gba`, 'EBUSY', { onMove: 'to' });

      await expect(
        runFileTransaction(fs, async (tx) => {
          await tx.move(`${ROOT}/Roms/gba/Golden Sun.gba`, `${ROOT}/Roms/gba/Golden Sun 2.gba`);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      // Rollback could not put the ROM back, so restoring the sequel over it
      // would have destroyed the ROM as well. Both sets of bytes still exist:
      // the ROM at the new name, the sequel under its staging name.
      expect(fs.contentOf(`${ROOT}/Roms/gba/Golden Sun 2.gba`)).toBe('ROM');
      const staged = fs.paths().filter((path) => path.includes('romop'));
      expect(staged).toHaveLength(1);
      expect(fs.contentOf(staged[0]!)).toBe('SEQUEL');
    });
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

describe('placeStagedFiles — an Overwrite import of a multi-file game (review M9)', () => {
  function discLibrary(): MemoryFs {
    return new MemoryFs()
      .addFile(`${ROOT}/Roms/psx/Game.cue`, { content: 'OLD CUE' })
      .addFile(`${ROOT}/Roms/psx/Game (Track 1).bin`, { content: 'OLD TRACK 1' })
      .addFile(`${ROOT}/Roms/psx/Game (Track 2).bin`, { content: 'OLD TRACK 2' });
  }

  function copyOf(fs: MemoryFs, content: string) {
    return async (temporary: string): Promise<void> => fs.writeTextFile(temporary, content);
  }

  it('puts the new files in place over the old ones', async () => {
    const fs = discLibrary();

    await placeStagedFiles(fs, [
      { to: `${ROOT}/Roms/psx/Game.cue`, stage: copyOf(fs, 'NEW CUE') },
      { to: `${ROOT}/Roms/psx/Game (Track 1).bin`, stage: copyOf(fs, 'NEW TRACK 1') },
    ]);

    expect(fs.contentOf(`${ROOT}/Roms/psx/Game.cue`)).toBe('NEW CUE');
    expect(fs.contentOf(`${ROOT}/Roms/psx/Game (Track 1).bin`)).toBe('NEW TRACK 1');
    expect(fs.paths().filter((path) => path.endsWith('.tmp'))).toEqual([]);
  });

  it('gives back the originals when a later copy fails, instead of deleting them', async () => {
    const fs = discLibrary();

    await expect(
      placeStagedFiles(fs, [
        { to: `${ROOT}/Roms/psx/Game.cue`, stage: copyOf(fs, 'NEW CUE') },
        { to: `${ROOT}/Roms/psx/Game (Track 1).bin`, stage: copyOf(fs, 'NEW TRACK 1') },
        {
          to: `${ROOT}/Roms/psx/Game (Track 2).bin`,
          stage: () => Promise.reject(new Error('ENOSPC: no space left on device')),
        },
      ]),
    ).rejects.toThrow('ENOSPC');

    // The files the first two copies replaced are back, byte for byte — the
    // old rollback deleted the copies, and with them the only originals.
    expect(fs.contentOf(`${ROOT}/Roms/psx/Game.cue`)).toBe('OLD CUE');
    expect(fs.contentOf(`${ROOT}/Roms/psx/Game (Track 1).bin`)).toBe('OLD TRACK 1');
    expect(fs.contentOf(`${ROOT}/Roms/psx/Game (Track 2).bin`)).toBe('OLD TRACK 2');
    expect(fs.paths().filter((path) => path.endsWith('.tmp'))).toEqual([]);
  });
});
