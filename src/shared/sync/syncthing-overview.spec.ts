import {
  buildOverview,
  changedFields,
  changedShareList,
  describeDevice,
  describeFolder,
  folderPatch,
  parseSyncthingAction,
} from './syncthing-overview';
import type { OverviewAnswers, SyncthingOverview } from './syncthing-overview';

const PC = 'PC';
const HANDHELD = 'HANDHELD';

function overview(answers: Partial<OverviewAnswers> = {}): SyncthingOverview {
  return buildOverview({
    presence: { status: 'ready', baseUrl: 'http://127.0.0.1:8384', myId: PC },
    config: {
      devices: [
        { deviceID: PC, name: 'Desk' },
        { deviceID: HANDHELD, name: 'Handheld', addresses: ['dynamic'] },
      ],
      folders: [
        {
          id: 'saves',
          label: 'Saves',
          path: 'D:\\Saves',
          type: 'sendreceive',
          devices: [{ deviceID: PC }, { deviceID: HANDHELD }],
          versioning: { type: 'simple', params: { keep: '5' } },
        },
      ],
      options: {},
    },
    folderStatus: { saves: { state: 'idle' } },
    folderErrors: {},
    completion: {},
    saves: { folderIds: [], directories: [] },
    ...answers,
  });
}

const online = { connections: { [HANDHELD]: { connected: true } } };

describe('the Syncthing overview', () => {
  it('keeps this PC out of its own device and share lists', () => {
    const view = overview();
    expect(view.devices.map((device) => device.id)).toEqual([HANDHELD]);
    expect(view.folders[0]?.deviceIds).toEqual([HANDHELD]);
    expect(view.pc?.name).toBe('Desk');
  });

  it('marks the folder the saves go to, however its path is written', () => {
    expect(overview().folders[0]?.carriesSaves).toBe(false);
    const view = overview({ saves: { folderIds: [], directories: ['d:/saves'] } });
    expect(view.folders[0]?.carriesSaves).toBe(true);
  });

  it('does not mark the app’s own folder id when it syncs somewhere else', () => {
    const view = overview({ saves: { folderIds: ['saves'], directories: ['E:/Elsewhere'] } });
    expect(view.folders[0]?.carriesSaves).toBe(false);
  });

  it('marks the folder above the save directory', () => {
    const view = overview({ saves: { folderIds: [], directories: ['D:/saves/file'] } });
    expect(view.folders[0]?.carriesSaves).toBe(true);
  });

  it('survives answers that never came', () => {
    const view = overview({ config: undefined, folderStatus: {} });
    expect(view.folders).toEqual([]);
    expect(view.devices).toEqual([]);
  });

  it('never rounds a device up to finished', () => {
    const view = overview({
      connections: online,
      completion: { [HANDHELD]: { saves: { globalBytes: 1_000_000, needBytes: 1 } } },
    });
    expect(view.devices[0]?.percent).toBe(99);
  });

  it('counts a pending deletion as unfinished', () => {
    const view = overview({
      connections: online,
      completion: { [HANDHELD]: { saves: { globalBytes: 10, needBytes: 0, needDeletes: 1 } } },
    });
    expect(view.devices[0]?.percent).toBe(99);
  });

  it('names a folder the device has not accepted instead of calling it behind', () => {
    const view = overview({
      connections: online,
      completion: { [HANDHELD]: { saves: { needBytes: 50, remoteState: 'notSharing' } } },
    });
    expect(view.devices[0]?.notAccepted).toEqual(['Saves']);
    expect(view.devices[0]?.percent).toBeUndefined();
  });

  it("reads Syncthing's epoch as never seen", () => {
    const view = overview({ stats: { [HANDHELD]: { lastSeen: '1970-01-01T00:00:00Z' } } });
    expect(describeDevice(view.devices[0]!).text).toBe('Offline, never connected');
  });

  it('leaves out nearby devices that are already known', () => {
    const view = overview({ discovery: { [PC]: {}, [HANDHELD]: {}, NEW: {} } });
    expect(view.nearbyIds).toEqual(['NEW']);
  });

  it('puts a folder that cannot run ahead of one that is merely behind', () => {
    const view = overview({
      folderStatus: { saves: { state: 'error', error: 'folder path missing', needFiles: 3 } },
    });
    expect(describeFolder(view.folders[0]!)).toEqual({
      tone: 'problem',
      text: 'folder path missing',
    });
  });
});

describe('actions arriving over IPC', () => {
  it('refuses an incomplete one', () => {
    expect(parseSyncthingAction({ kind: 'remove-folder', folderId: ' ' })).toBeUndefined();
    expect(parseSyncthingAction({ kind: 'pause-device', deviceId: 'A' })).toBeUndefined();
    expect(parseSyncthingAction({ kind: 'restart' })).toBeUndefined();
  });

  it('refuses a folder at a relative path', () => {
    const folder = { kind: 'add-folder', type: 'sendreceive', label: 'x' };
    expect(parseSyncthingAction({ ...folder, path: 'Saves' })).toBeUndefined();
    expect(parseSyncthingAction({ ...folder, path: 'D:\\Saves' })).toBeDefined();
  });

  it('refuses the whole edit when one value is not allowed', () => {
    const edit = (change: unknown) =>
      parseSyncthingAction({ kind: 'edit-folder', folderId: 'f', change });
    expect(edit({ label: 'ok', rescanSeconds: -1 })).toBeUndefined();
    expect(edit({ type: 'receiveencrypted' })).toBeUndefined();
    // Zero copies would keep none while saying it keeps some.
    expect(edit({ versioning: { kind: 'simple', keep: 0, days: 0 } })).toBeUndefined();
    expect(edit({ label: 'ok' })).toMatchObject({ change: { label: 'ok' } });
  });

  it('drops fields it does not know rather than passing them on', () => {
    expect(
      parseSyncthingAction({ kind: 'edit-pc', change: { relays: false, guiPassword: 'x' } }),
    ).toEqual({ kind: 'edit-pc', change: { relays: false } });
  });
});

describe('what an edit writes', () => {
  it('is only what changed', () => {
    const settings = overview().folders[0]!.settings;
    const change = changedFields(settings, { ...settings, rescanSeconds: 60 });
    expect(folderPatch(change)).toEqual({ rescanIntervalS: 60 });
  });

  it('writes versioning the way Syncthing stores it', () => {
    expect(folderPatch({ versioning: { kind: 'staggered', keep: 10, days: 30 } })).toEqual({
      versioning: { type: 'staggered', params: { maxAge: '2592000' } },
    });
  });
});

describe('changing who a folder is shared with', () => {
  const encrypted = { deviceID: 'B', encryptionPassword: 'secret' };
  const config = { folders: [{ id: 'f', devices: [{ deviceID: 'A' }, encrypted] }] };

  it('leaves the other entries exactly as they were', () => {
    expect(changedShareList(config, 'f', 'A', false)).toEqual([encrypted]);
    expect(changedShareList(config, 'f', 'C', true)).toContain(encrypted);
  });

  it('does not replace an entry that is already there', () => {
    expect(changedShareList(config, 'f', 'B', true)).toEqual([{ deviceID: 'A' }, encrypted]);
  });

  it('has no answer for a folder it could not read', () => {
    expect(changedShareList({}, 'f', 'A', true)).toBeUndefined();
  });
});
