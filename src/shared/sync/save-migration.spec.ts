import { describeSaveMigration, planSaveMigration } from './save-migration';
import type { LegacySaveFile, SaveMigrationInput } from './save-migration';

describe('migrating the saves made before §23.3 (Q31, task 27.3)', () => {
  const base: Omit<SaveMigrationInput, 'files'> = {
    legacySaveDir: 'C:\\Users\\Din\\AppData\\Roaming\\rom-manager\\retroarch-saves',
    legacyStateDir: 'C:\\Users\\Din\\AppData\\Roaming\\rom-manager\\retroarch-states',
    // The two directories, not a root: an adopted setup has them nowhere near
    // each other (task 27.12).
    saveDir: 'D:\\Emulators Stuff\\Saves\\file',
    stateDir: 'D:\\Emulators Stuff\\Saves\\state',
  };

  const file = (over: Partial<LegacySaveFile>): LegacySaveFile => ({
    kind: 'save',
    relativePath: 'mGBA/Advance Wars (USA).srm',
    sizeBytes: 65_536,
    ...over,
  });

  it('preserves the relative path exactly rather than re-deriving the layout', () => {
    // The old folders may be flat or already sorted per core, depending on what
    // the user's own retroarch.cfg said at the time. Re-deriving would put a
    // save where RetroArch will not look for it.
    const plan = planSaveMigration({
      ...base,
      files: [file({}), file({ relativePath: 'Flat.srm' })],
    });
    expect(plan.moves.map((move) => move.to)).toEqual([
      'D:/Emulators Stuff/Saves/file/Flat.srm',
      'D:/Emulators Stuff/Saves/file/mGBA/Advance Wars (USA).srm',
    ]);
    expect(plan.moves[1]?.from).toBe(
      'C:/Users/Din/AppData/Roaming/rom-manager/retroarch-saves/mGBA/Advance Wars (USA).srm',
    );
  });

  it('sends states to state/ and saves to file/', () => {
    const plan = planSaveMigration({
      ...base,
      files: [file({ kind: 'state', relativePath: 'mGBA/Advance Wars (USA).state' })],
    });
    expect(plan.moves[0]?.to).toBe('D:/Emulators Stuff/Saves/state/mGBA/Advance Wars (USA).state');
  });

  it('skips rather than overwrites a save that is already there', () => {
    const plan = planSaveMigration({
      ...base,
      files: [file({})],
      existing: ['D:/Emulators Stuff/Saves/file/mGBA/Advance Wars (USA).srm'],
    });
    expect(plan.moves).toEqual([]);
    expect(plan.skipped).toEqual([
      {
        kind: 'save',
        from: 'C:/Users/Din/AppData/Roaming/rom-manager/retroarch-saves/mGBA/Advance Wars (USA).srm',
        to: 'D:/Emulators Stuff/Saves/file/mGBA/Advance Wars (USA).srm',
        reason: 'already-there',
      },
    ]);
  });

  it('totals the bytes so the preview can say how much moves', () => {
    const plan = planSaveMigration({
      ...base,
      files: [file({}), file({ relativePath: 'mGBA/Golden Sun (USA).srm', sizeBytes: 32_768 })],
    });
    expect(plan.bytes).toBe(98_304);
    expect(plan.empty).toBe(false);
  });

  it('is empty for a fresh install, and says so plainly', () => {
    const plan = planSaveMigration({ ...base, files: [] });
    expect(plan).toMatchObject({ moves: [], skipped: [], bytes: 0, empty: true });
    expect(describeSaveMigration(plan, base.saveDir)).toBe(
      'There are no saves in the old folder to move.',
    );
  });

  it('counts both kinds in the offer, and names what it will leave alone', () => {
    const plan = planSaveMigration({
      ...base,
      files: [
        file({}),
        file({ kind: 'state', relativePath: 'mGBA/A.state' }),
        file({ relativePath: 'mGBA/B.srm' }),
      ],
      existing: ['D:/Emulators Stuff/Saves/file/mGBA/B.srm'],
    });
    const sentence = describeSaveMigration(plan, base.saveDir);
    expect(sentence).toContain('1 save file and 1 savestate');
    expect(sentence).toContain('D:\\Emulators Stuff\\Saves');
    expect(sentence).toContain('left alone rather than overwritten');
  });
});
