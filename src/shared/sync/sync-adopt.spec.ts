import { proposeAdoption } from './sync-adopt';
import type { AdoptionInput } from './sync-adopt';
import type { SyncthingFolderConfig } from './syncthing-config';

/**
 * The real setup this was written for (task 27.12): two folders under a
 * third-party RetroArch install, both `sendreceive`, both already shared with a
 * handheld — and neither of them at the path the app would have proposed.
 */
const folder = (over: Partial<SyncthingFolderConfig>): SyncthingFolderConfig => ({
  id: 'f',
  label: '',
  path: 'C:\\x',
  type: 'sendreceive',
  paused: false,
  fsWatcherEnabled: true,
  deviceIds: [],
  ...over,
});

const RA_SAVES = folder({
  id: '2wmkx-ego2r',
  label: 'ra-saves',
  path: 'C:\\RetroArch-Win64\\saves',
  deviceIds: ['HANDHELD', 'THIS-PC'],
});
const RA_STATES = folder({
  id: 'wej6g-dr7sb',
  label: 'ra-states',
  path: 'C:\\RetroArch-Win64\\states',
  deviceIds: ['HANDHELD', 'THIS-PC'],
});
const UNRELATED = folder({
  id: 'kkjxp-wqean',
  label: 'memory',
  path: 'D:\\DuckStation\\memory',
  deviceIds: ['HANDHELD', 'THIS-PC'],
});

const REAL: AdoptionInput = {
  folders: [RA_SAVES, UNRELATED, RA_STATES],
  retroarchSaveDir: 'C:/RetroArch-Win64/saves',
  retroarchStateDir: 'C:/RetroArch-Win64/states',
  myId: 'THIS-PC',
};

describe('adopting the Syncthing setup a user already has (task 27.12)', () => {
  it('matches the two folders RetroArch actually writes to', () => {
    const proposal = proposeAdoption(REAL);
    expect(proposal?.saves.folderId).toBe('2wmkx-ego2r');
    expect(proposal?.states.folderId).toBe('wej6g-dr7sb');
    expect(proposal?.combined).toBe(false);
    // The point of adopting: the user's files do not move.
    expect(proposal?.keepsCurrentSaves).toBe(true);
  });

  it('does not offer an unrelated synced folder', () => {
    const proposal = proposeAdoption(REAL);
    expect([proposal?.saves.folderId, proposal?.states.folderId]).not.toContain('kkjxp-wqean');
  });

  it('notices the device is already paired, so nothing asks again', () => {
    const proposal = proposeAdoption(REAL);
    expect(proposal?.pairedDeviceIds).toEqual(['HANDHELD']);
    // This machine is not a peer of itself.
    expect(proposal?.pairedDeviceIds).not.toContain('THIS-PC');
  });

  it('leads with the fact that decides it — nothing moves', () => {
    const summary = proposeAdoption(REAL)!.summary;
    expect(summary).toContain('already syncing your saves');
    expect(summary).toContain('moves nothing');
    expect(summary).toContain('ra-saves');
    expect(summary).toContain('stays paired');
  });

  it('adopts a folder that contains the save directory, preferring the deepest', () => {
    const proposal = proposeAdoption({
      ...REAL,
      folders: [
        folder({ id: 'broad', label: 'everything', path: 'C:\\' }),
        folder({ id: 'narrow', label: 'retroarch', path: 'C:\\RetroArch-Win64' }),
      ],
    });
    expect(proposal?.saves.folderId).toBe('narrow');
    // The directory the app writes to is still the save folder, not the share.
    expect(proposal?.saves.directory).toBe('C:/RetroArch-Win64/saves');
    expect(proposal?.saves.reason).toContain('contains it');
  });

  it("recognises the app's own one-folder shape and adopts it back", () => {
    const proposal = proposeAdoption({
      folders: [
        folder({ id: 'rommanager-saves', label: 'ROM Manager saves', path: 'D:\\Games\\Saves' }),
      ],
      retroarchSaveDir: 'D:/Games/Saves/file',
      retroarchStateDir: 'D:/Games/Saves/state',
    });
    expect(proposal?.combined).toBe(true);
    expect(proposal?.saves.folderId).toBe('rommanager-saves');
    // One Syncthing *folder*, two **directories** — the same rule the
    // two-folder case above states: "the directory the app writes to is still
    // the save folder, not the share". This assertion used to read
    // `D:\Games\Saves`, the share root, which is where RetroArch writes
    // neither: it holds `file/` and `state/` and nothing else, so a launch
    // pinned to it put saves one level above the folder being synced.
    //
    // The user's own spelling is kept verbatim either way — it becomes a stored
    // path, and Q17's rule is that a path they chose is never rewritten.
    expect(proposal?.saves.directory).toBe('D:/Games/Saves/file');
    expect(proposal?.states.directory).toBe('D:/Games/Saves/state');
    // Still one folder, and still nothing to move.
    expect(proposal?.states.folderId).toBe('rommanager-saves');
    expect(proposal?.summary).toContain('moves nothing');
  });

  it('offers nothing when only one of the two is synced', () => {
    // Half a setup is not a setup: adopting the save folder while states went
    // somewhere unsynced would look configured and silently carry half the data.
    expect(proposeAdoption({ ...REAL, folders: [RA_SAVES] })).toBeUndefined();
  });

  it('offers nothing when Syncthing has no folder near the saves', () => {
    expect(proposeAdoption({ ...REAL, folders: [UNRELATED] })).toBeUndefined();
    expect(proposeAdoption({ ...REAL, folders: [] })).toBeUndefined();
  });

  it('never matches on a folder merely called "saves"', () => {
    // A wrong match points the app's launches into somebody's unrelated folder,
    // which is worse than asking them to set it up.
    const proposal = proposeAdoption({
      ...REAL,
      folders: [folder({ id: 'other', label: 'saves', path: 'E:\\Some Other Game\\saves' })],
    });
    expect(proposal).toBeUndefined();
  });

  it('needs to know where RetroArch writes before it can match anything', () => {
    expect(proposeAdoption({ ...REAL, retroarchSaveDir: undefined })).toBeUndefined();
  });

  it('reports what is wrong with the adopted folder without changing it', () => {
    const proposal = proposeAdoption({
      ...REAL,
      problemsFor: (entry) => (entry.id === '2wmkx-ego2r' ? ['file versioning is off'] : []),
    });
    expect(proposal?.saves.problems).toEqual(['file versioning is off']);
    expect(proposal?.states.problems).toEqual([]);
  });

  it('tolerates either separator and a trailing slash', () => {
    const proposal = proposeAdoption({
      ...REAL,
      retroarchSaveDir: 'C:\\RetroArch-Win64\\saves\\',
      retroarchStateDir: 'C:\\RetroArch-Win64\\states',
    });
    expect(proposal?.saves.folderId).toBe('2wmkx-ego2r');
  });
});
