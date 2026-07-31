import {
  DEFAULT_SAVES_FOLDER_ID,
  applySyncPatch,
  defaultSyncSettings,
  normaliseSyncSettings,
  isSyncConfigured,
  proposedSavesPath,
  resolveSaveDirs,
  savesFolderId,
  usesAdoptedFolders,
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

  it('overrides nothing until save syncing is actually configured', () => {
    // The defect this replaced: every library defaulted to <library>/Saves and
    // pinned the sorting flags, which moved saves for someone who had never
    // asked for save syncing — in the worst case out of a folder they were
    // already synchronising by hand.
    const settings = defaultSyncSettings();
    expect(resolveSaveDirs(settings)).toBeUndefined();
    expect(isSyncConfigured(settings)).toBe(false);
    // `<library>/Saves` is what the setup action *proposes*, not a default.
    expect(proposedSavesPath(settings, 'D:\\Emulators Stuff')).toBe('D:/Emulators Stuff/Saves');
    expect(usesDefaultSavesPath(settings)).toBe(true);
  });

  it('splits a created folder into muOS’s file/ and state/', () => {
    const chosen = applySyncPatch(defaultSyncSettings(), { sharedSavesPath: 'E:\\Shared\\Saves' });
    expect(resolveSaveDirs(chosen)).toMatchObject({
      saveDir: 'E:/Shared/Saves/file',
      stateDir: 'E:/Shared/Saves/state',
    });
    expect(isSyncConfigured(chosen)).toBe(true);
    expect(usesDefaultSavesPath(chosen)).toBe(false);
  });

  it('keeps an adopted pair exactly where the user already had it', () => {
    // Q17's rule matters most here: these are halves of folder pairs another
    // program is synchronising, so they are never rewritten behind the user.
    const adopted = applySyncPatch(defaultSyncSettings(), {
      saveDir: 'C:\\RetroArch-Win64\\saves',
      stateDir: 'C:\\RetroArch-Win64\\states',
    });
    expect(resolveSaveDirs(adopted)).toEqual({
      saveDir: 'C:\\RetroArch-Win64\\saves',
      stateDir: 'C:\\RetroArch-Win64\\states',
    });
    expect(usesAdoptedFolders(adopted)).toBe(true);
  });

  it('takes an adopted pair as both or neither', () => {
    // Half a pair would put saves and states in unrelated places.
    const half = normaliseSyncSettings({ saveDir: 'C:\\only\\saves' });
    expect(half.saveDir).toBeUndefined();
    expect(resolveSaveDirs(half)).toBeUndefined();
  });

  it('prefers an adopted pair over a created folder, when both are somehow set', () => {
    const both = applySyncPatch(defaultSyncSettings(), {
      sharedSavesPath: 'E:\\Shared\\Saves',
      saveDir: 'C:\\RA\\saves',
      stateDir: 'C:\\RA\\states',
    });
    expect(resolveSaveDirs(both)?.saveDir).toBe('C:\\RA\\saves');
  });

  it('re-points one half of a pair without dropping the other', () => {
    // The pair is both-or-neither, so a patch naming one alone would clear both
    // — which would look like the app forgetting where the saves went.
    const adopted = applySyncPatch(defaultSyncSettings(), {
      saveDir: 'C:\\RA\\saves',
      stateDir: 'C:\\RA\\states',
    });
    const moved = applySyncPatch(adopted, { saveDir: 'D:\\Elsewhere\\saves' });
    expect(resolveSaveDirs(moved)).toEqual({
      saveDir: 'D:\\Elsewhere\\saves',
      stateDir: 'C:\\RA\\states',
    });
  });

  it('stops overriding entirely when both halves and the folder are cleared', () => {
    const adopted = applySyncPatch(defaultSyncSettings(), {
      saveDir: 'C:\\RA\\saves',
      stateDir: 'C:\\RA\\states',
    });
    const cleared = applySyncPatch(adopted, { saveDir: '', stateDir: '', sharedSavesPath: '' });
    expect(resolveSaveDirs(cleared)).toBeUndefined();
    expect(isSyncConfigured(cleared)).toBe(false);
  });

  it('clears the shared folder with an empty string, and stops overriding', () => {
    const chosen = applySyncPatch(defaultSyncSettings(), { sharedSavesPath: 'E:\\Saves' });
    const cleared = applySyncPatch(chosen, { sharedSavesPath: '' });
    expect(cleared.sharedSavesPath).toBeUndefined();
    expect(resolveSaveDirs(cleared)).toBeUndefined();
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
