import { MemoryFs } from './memory-fs';

/**
 * The fixture's own contract.
 *
 * `failOn` exists so the Windows failure modes a torn rollback turns on — EBUSY
 * on a locked file, a move that fails in one direction only — are constructible
 * at all. Specs across the library now lean on it to prove recovery paths, so
 * the levers themselves are pinned here rather than only implied by their users.
 */
describe('MemoryFs failure injection', () => {
  function fs(): MemoryFs {
    return new MemoryFs().addFile('/lib/a.gba', { content: 'A' }).addFile('/lib/b.gba', {
      content: 'B',
    });
  }

  it('throws a Node-shaped errno error, with the code the caller asked for', async () => {
    const memory = fs().failOn('/lib/a.gba', 'EBUSY', { onDelete: true });

    await expect(memory.deleteFile('/lib/a.gba')).rejects.toThrow(
      /EBUSY: resource busy or locked, unlink '\/lib\/a\.gba'/,
    );
    await expect(memory.deleteFile('/lib/a.gba')).rejects.toMatchObject({ code: 'EBUSY' });
    // Still there: the delete failed, it did not half-happen.
    expect(memory.contentOf('/lib/a.gba')).toBe('A');
  });

  it('breaks only the operations named, leaving the rest of the file usable', async () => {
    const memory = fs().failOn('/lib/a.gba', 'EPERM', { onDelete: true });

    expect(await memory.stat('/lib/a.gba')).toMatchObject({ kind: 'file' });
    expect(await memory.readTextFile('/lib/a.gba')).toBe('A');
    await expect(memory.deleteFile('/lib/a.gba')).rejects.toThrow(/EPERM/);
  });

  it('fails a move in one direction only', async () => {
    const memory = fs().failOn('/lib/moved.gba', 'EBUSY', { onMove: 'from' });

    // Moving *to* the armed path is allowed…
    await memory.moveFile('/lib/a.gba', '/lib/moved.gba');
    expect(memory.contentOf('/lib/moved.gba')).toBe('A');
    // …moving back out of it is not. This is the rollback that cannot undo.
    await expect(memory.moveFile('/lib/moved.gba', '/lib/a.gba')).rejects.toThrow(
      /EBUSY: .*rename '\/lib\/moved\.gba' -> '\/lib\/a\.gba'/,
    );
    expect(memory.contentOf('/lib/moved.gba')).toBe('A');
  });

  it('expires after `times`, so a transient lock can be retried', async () => {
    const memory = fs().failOn('/lib/a.gba', 'EBUSY', { onDelete: true, times: 1 });

    await expect(memory.deleteFile('/lib/a.gba')).rejects.toThrow(/EBUSY/);
    await memory.deleteFile('/lib/a.gba');
    expect(memory.contentOf('/lib/a.gba')).toBeUndefined();
  });

  it('makes a stat throw rather than answer "absent" — the two are not the same', async () => {
    const memory = fs().failOn('/lib/a.gba', 'EPERM', { onStat: true });

    await expect(memory.stat('/lib/a.gba')).rejects.toThrow(/EPERM/);
    // The distinction the fixture exists to draw: a missing path still answers.
    expect(await memory.stat('/lib/never-existed.gba')).toBeUndefined();
  });

  it('lifts every rule on clearFailures', async () => {
    const memory = fs().failOn('/lib/a.gba', 'EBUSY', { onDelete: true, onStat: true });

    memory.clearFailures();
    expect(await memory.stat('/lib/a.gba')).toMatchObject({ kind: 'file' });
    await memory.deleteFile('/lib/a.gba');
    expect(memory.paths()).toEqual(['/lib/b.gba']);
  });
});
