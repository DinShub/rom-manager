import {
  SYNC_ARTEFACT_DIRECTORIES,
  describeSyncConflict,
  describeSyncConflicts,
  isSyncArtefact,
  isSyncArtefactDirectory,
  isSyncArtefactFile,
  isSyncConflictFile,
  isSyncTempFile,
} from './sync-artefacts';

describe("Syncthing's own files (§23.13, task 27.2)", () => {
  it('excludes a conflict copy that kept a real ROM extension', () => {
    // The defect this exists for: the extension is `.gba`, so `selectRomFiles`
    // accepted it and the library grew a second, near-identical Sonic.
    const name = 'Sonic.sync-conflict-20260731-101112-ABCD123.gba';
    expect(isSyncConflictFile(name)).toBe(true);
    expect(isSyncArtefactFile(name)).toBe(true);
  });

  it('leaves a game that merely contains the word conflict alone', () => {
    for (const name of ['Conflict Zone (Europe).gba', 'Sync Conflict.nes', 'conflict.md']) {
      expect(isSyncArtefactFile(name)).toBe(false);
    }
  });

  it('matches both temp spellings, since the version that writes each is unproven', () => {
    expect(isSyncTempFile('~syncthing~Game.gba.tmp')).toBe(true);
    expect(isSyncTempFile('.syncthing.Game.gba.tmp')).toBe(true);
    // A prefix without the suffix, or the other way round, is somebody's file.
    expect(isSyncTempFile('~syncthing~notes.txt')).toBe(false);
    expect(isSyncTempFile('Game.tmp')).toBe(false);
  });

  it('names the directories a walk must stop at', () => {
    expect([...SYNC_ARTEFACT_DIRECTORIES].sort()).toEqual(['.stfolder', '.stversions', '.trashed']);
    expect(isSyncArtefactDirectory('.stVersions')).toBe(true);
    expect(isSyncArtefactDirectory('psx')).toBe(false);
  });

  it('treats .stfolder as an artefact whichever kind it turns out to be', () => {
    // A directory on current versions, a file on older ones.
    expect(isSyncArtefactDirectory('.stfolder')).toBe(true);
    expect(isSyncArtefactFile('.stfolder')).toBe(true);
    expect(isSyncArtefact('.stignore')).toBe(true);
  });

  it('reassembles the original name, device and time from a conflict copy', () => {
    expect(describeSyncConflict('Sonic.sync-conflict-20260731-101112-ABCD123.gba')).toEqual({
      originalName: 'Sonic.gba',
      device: 'ABCD123',
      writtenAt: '2026-07-31T10:11:12Z',
    });
  });

  it('claims only the original name when the shape is unfamiliar', () => {
    // Matching is loose so a changed timestamp format still excludes the file;
    // the report then says less rather than inventing a device.
    const described = describeSyncConflict('Sonic.sync-conflict-tomorrow.gba');
    expect(described).toEqual({ originalName: 'Sonic.gba' });
  });

  it('is not a conflict at all for an ordinary file', () => {
    expect(describeSyncConflict('Sonic.gba')).toBeUndefined();
  });

  it('names three paths and counts the rest', () => {
    const message = describeSyncConflicts([
      'A.sync-conflict-20260731-101112-ABCD123.gba',
      'B.sync-conflict-20260731-101112-ABCD123.gba',
      'C.sync-conflict-20260731-101112-ABCD123.gba',
      'D.sync-conflict-20260731-101112-ABCD123.gba',
      'E.sync-conflict-20260731-101112-ABCD123.gba',
    ]);
    expect(message).toContain('5 Syncthing conflict copies');
    expect(message).toContain('and 2 more');
    expect(message).toContain('not indexed');
  });

  it('says "copy" for one', () => {
    expect(describeSyncConflicts(['A.sync-conflict-20260731-101112-ABCD123.gba'])).toContain(
      '1 Syncthing conflict copy',
    );
  });
});
