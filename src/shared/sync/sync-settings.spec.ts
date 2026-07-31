import {
  DEFAULT_SAVES_FOLDER_ID,
  applySyncPatch,
  defaultSyncSettings,
  normaliseSyncSettings,
  savesFolderId,
  sharedSavesPathFor,
  usesDefaultSavesPath,
} from './sync-settings';

describe('the sync settings block (§23.14, task 27.3)', () => {
  it('defaults to everything on and nothing configured', () => {
    expect(defaultSyncSettings()).toEqual({
      deviceIds: [],
      syncSavestates: true,
      scanAfterPlay: true,
      warnOnOutstanding: true,
    });
  });

  it('absorbs an added block on an older settings.json', () => {
    for (const junk of [undefined, null, 'nonsense', 42, []]) {
      expect(normaliseSyncSettings(junk)).toEqual(defaultSyncSettings());
    }
  });

  it('only turns a switch off when the file says so explicitly', () => {
    expect(normaliseSyncSettings({ syncSavestates: false }).syncSavestates).toBe(false);
    expect(normaliseSyncSettings({ syncSavestates: 'no' }).syncSavestates).toBe(true);
  });

  it('keeps an absolute shared folder and drops anything else', () => {
    expect(normaliseSyncSettings({ sharedSavesPath: 'E:\\Saves' }).sharedSavesPath).toBe('E:\\Saves');
    for (const bad of ['', 'Saves', 42, null]) {
      expect(normaliseSyncSettings({ sharedSavesPath: bad }).sharedSavesPath).toBeUndefined();
    }
  });

  it('defaults the folder to <library>/Saves and leaves a chosen one exactly as typed', () => {
    const settings = defaultSyncSettings();
    expect(sharedSavesPathFor(settings, 'D:\\Emulators Stuff')).toBe('D:/Emulators Stuff/Saves');
    expect(usesDefaultSavesPath(settings)).toBe(true);

    // Q17's rule matters most here: this path is one half of a folder pair
    // another program is syncing, so it is never rewritten behind the user.
    const chosen = applySyncPatch(settings, { sharedSavesPath: 'E:\\Shared\\Saves' });
    expect(sharedSavesPathFor(chosen, 'D:\\Emulators Stuff')).toBe('E:\\Shared\\Saves');
    expect(usesDefaultSavesPath(chosen)).toBe(false);
  });

  it('clears the shared folder with an empty string, as every other path setting does', () => {
    const chosen = applySyncPatch(defaultSyncSettings(), { sharedSavesPath: 'E:\\Saves' });
    expect(applySyncPatch(chosen, { sharedSavesPath: '' }).sharedSavesPath).toBeUndefined();
  });

  it('rejects a folder id that would need escaping in a query string', () => {
    expect(normaliseSyncSettings({ folderId: 'rommanager-saves' }).folderId).toBe(
      'rommanager-saves',
    );
    for (const bad of ['a folder', 'a/b', '?x=1', '', 'x'.repeat(65)]) {
      expect(normaliseSyncSettings({ folderId: bad }).folderId).toBeUndefined();
    }
    expect(savesFolderId(defaultSyncSettings())).toBe(DEFAULT_SAVES_FOLDER_ID);
  });

  it('normalises a manual endpoint to scheme and host, and drops the rest', () => {
    expect(normaliseSyncSettings({ manualEndpoint: 'http://192.168.1.9:8384/' }).manualEndpoint).toBe(
      'http://192.168.1.9:8384',
    );
    for (const bad of ['file:///etc/passwd', 'not a url', '', 42]) {
      expect(normaliseSyncSettings({ manualEndpoint: bad }).manualEndpoint).toBeUndefined();
    }
  });

  it('upper-cases and dedupes device ids without pretending to validate them', () => {
    expect(
      normaliseSyncSettings({ deviceIds: ['abc-def', 'ABC-DEF', 42, '', 'ghi'] }).deviceIds,
    ).toEqual(['ABC-DEF', 'GHI']);
  });

  it('merges a partial patch rather than replacing the block', () => {
    const before = applySyncPatch(defaultSyncSettings(), {
      folderId: 'my-saves',
      sharedSavesPath: 'E:\\Saves',
    });
    const after = applySyncPatch(before, { scanAfterPlay: false });
    expect(after).toEqual({
      folderId: 'my-saves',
      sharedSavesPath: 'E:\\Saves',
      deviceIds: [],
      syncSavestates: true,
      scanAfterPlay: false,
      warnOnOutstanding: true,
    });
  });
});
