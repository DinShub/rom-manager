import { defaultUpdateSettings } from '../app/update';
import { defaultLaunchSettings } from '../launch/launch-settings';
import { DEFAULT_GAMELIST_LOCATION } from '../library/layout';
import { defaultSyncSettings } from '../sync/sync-settings';
import {
  MAX_RECENT_ROOTS,
  SETTINGS_SCHEMA_VERSION,
  applySettingsPatch,
  defaultSettings,
  forgetRoot,
  normaliseSettings,
  recoverSettings,
  rememberRoot,
  setGamelistLocation,
  settingsRecoveryMessage,
  unusablePrimaryName,
} from './settings';
import type { SettingsSource } from './settings';

describe('normaliseSettings', () => {
  it('turns anything unusable into defaults', () => {
    for (const junk of [undefined, null, 42, 'nope', [], { recentRoots: 'D:\\x' }]) {
      expect(normaliseSettings(junk)).toEqual(defaultSettings());
    }
  });

  it('keeps the valid parts of a partly-broken file', () => {
    expect(
      normaliseSettings({
        schemaVersion: 99,
        libraryRoot: '  D:\\Emulators Stuff  ',
        recentRoots: ['D:\\Old', 7, null, '', 'D:\\Older'],
      }),
    ).toEqual({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      libraryRoot: 'D:\\Emulators Stuff',
      recentRoots: ['D:\\Emulators Stuff', 'D:\\Old', 'D:\\Older'],
      watchLibrary: true,
      gamelistLocation: DEFAULT_GAMELIST_LOCATION,
      scraperRegionChain: [],
      launch: defaultLaunchSettings(),
      updates: defaultUpdateSettings(),
      sync: defaultSyncSettings(),
    });
  });

  it('leaves out libraryRoot entirely when there is none', () => {
    expect(normaliseSettings({ recentRoots: ['D:\\Old'] })).toEqual({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      recentRoots: ['D:\\Old'],
      watchLibrary: true,
      gamelistLocation: DEFAULT_GAMELIST_LOCATION,
      scraperRegionChain: [],
      launch: defaultLaunchSettings(),
      updates: defaultUpdateSettings(),
      sync: defaultSyncSettings(),
    });
  });

  it('only turns library watching off when the file says so explicitly', () => {
    expect(normaliseSettings({ watchLibrary: false }).watchLibrary).toBe(false);
    expect(normaliseSettings({ watchLibrary: 'yes please' }).watchLibrary).toBe(true);
  });
});

describe('gamelistLocation (task 4.5)', () => {
  it('defaults to the ES-DE gamelists folder', () => {
    expect(defaultSettings().gamelistLocation).toEqual({ mode: 'gamelists' });
  });

  it('accepts the legacy in-library locations', () => {
    for (const mode of ['roms', 'data', 'gamelists'] as const) {
      expect(normaliseSettings({ gamelistLocation: { mode } }).gamelistLocation).toEqual({ mode });
    }
  });

  it('keeps a custom folder, and drops the path for every other mode', () => {
    expect(
      normaliseSettings({ gamelistLocation: { mode: 'custom', path: 'D:\\Gamelists' } })
        .gamelistLocation,
    ).toEqual({ mode: 'custom', path: 'D:\\Gamelists' });
    expect(
      normaliseSettings({ gamelistLocation: { mode: 'roms', path: 'D:\\Gamelists' } })
        .gamelistLocation,
    ).toEqual({ mode: 'roms' });
  });

  it('falls back to the default rather than build paths from a bad custom folder', () => {
    for (const location of [
      { mode: 'custom' },
      { mode: 'custom', path: '   ' },
      { mode: 'custom', path: 'gamelists' },
      { mode: 'nonsense' },
      'gamelists',
    ]) {
      expect(normaliseSettings({ gamelistLocation: location }).gamelistLocation).toEqual(
        DEFAULT_GAMELIST_LOCATION,
      );
    }
  });

  it('normalises what it is given when the setting is changed', () => {
    expect(setGamelistLocation(defaultSettings(), { mode: 'custom' }).gamelistLocation).toEqual(
      DEFAULT_GAMELIST_LOCATION,
    );
    expect(setGamelistLocation(defaultSettings(), { mode: 'data' }).gamelistLocation).toEqual({
      mode: 'data',
    });
  });
});

describe('scraperRegionChain (task 10.1)', () => {
  it('defaults to an empty chain', () => {
    expect(defaultSettings().scraperRegionChain).toEqual([]);
  });

  it('keeps known region codes, in order, deduped and lower-cased', () => {
    expect(
      normaliseSettings({ scraperRegionChain: ['EU', 'jp', 'eu', 'nonsense', 'us'] })
        .scraperRegionChain,
    ).toEqual(['eu', 'jp', 'us']);
  });

  it('drops a chain that is not a list of strings', () => {
    for (const junk of ['eu', 42, { 0: 'eu' }, null]) {
      expect(normaliseSettings({ scraperRegionChain: junk }).scraperRegionChain).toEqual([]);
    }
  });
});

describe('thumbnailCacheDir (task 10.1)', () => {
  it('is absent by default', () => {
    expect(defaultSettings().thumbnailCacheDir).toBeUndefined();
  });

  it('keeps an absolute folder and drops anything that is not one', () => {
    expect(normaliseSettings({ thumbnailCacheDir: 'D:\\Thumbs' }).thumbnailCacheDir).toBe(
      'D:\\Thumbs',
    );
    for (const bad of ['', '   ', 'thumbs', 42, null]) {
      expect(normaliseSettings({ thumbnailCacheDir: bad }).thumbnailCacheDir).toBeUndefined();
    }
  });
});

describe('biosPath (task 12.2)', () => {
  it('is absent by default', () => {
    expect(defaultSettings().biosPath).toBeUndefined();
  });

  it('keeps an absolute folder — inside or outside the library root — and drops the rest', () => {
    expect(normaliseSettings({ biosPath: 'E:\\Shared\\BIOS' }).biosPath).toBe('E:\\Shared\\BIOS');
    for (const bad of ['', '   ', 'BIOS', 42, null]) {
      expect(normaliseSettings({ biosPath: bad }).biosPath).toBeUndefined();
    }
  });

  it('applies and clears through applySettingsPatch, like the other path settings', () => {
    const set = applySettingsPatch(defaultSettings(), { biosPath: 'E:\\Shared\\BIOS' });
    expect(set.biosPath).toBe('E:\\Shared\\BIOS');
    expect(applySettingsPatch(set, { biosPath: '' }).biosPath).toBeUndefined();
  });
});

describe('applySettingsPatch (task 10.1)', () => {
  it('changes only the fields the patch names', () => {
    const before = { ...defaultSettings(), libraryRoot: 'D:\\Lib', recentRoots: ['D:\\Lib'] };
    const after = applySettingsPatch(before, { watchLibrary: false });
    expect(after.watchLibrary).toBe(false);
    expect(after.libraryRoot).toBe('D:\\Lib');
    expect(after.scraperRegionChain).toEqual([]);
  });

  it('normalises a region chain and a cache folder as it applies them', () => {
    const after = applySettingsPatch(defaultSettings(), {
      scraperRegionChain: ['jp', 'bogus', 'jp'],
      thumbnailCacheDir: 'D:\\Cache',
    });
    expect(after.scraperRegionChain).toEqual(['jp']);
    expect(after.thumbnailCacheDir).toBe('D:\\Cache');
  });

  it('clears the cache-folder override when handed an empty string', () => {
    const before = { ...defaultSettings(), thumbnailCacheDir: 'D:\\Cache' };
    expect(applySettingsPatch(before, { thumbnailCacheDir: '' }).thumbnailCacheDir).toBeUndefined();
  });
});

describe('updates (§20.3, task 20.3)', () => {
  it('defaults to automatic checking, with nothing checked or skipped yet', () => {
    expect(defaultSettings().updates).toEqual({ automatic: true, skipOnMetered: true });
  });

  it('absorbs an added block on an older settings.json without a schema bump', () => {
    // A file written before Phase 20 simply has no `updates` key at all.
    expect(normaliseSettings({ schemaVersion: SETTINGS_SCHEMA_VERSION }).updates).toEqual({
      automatic: true,
      skipOnMetered: true,
    });
    expect(normaliseSettings({ updates: 'nonsense' }).updates).toEqual({
      automatic: true,
      skipOnMetered: true,
    });
  });

  it('merges a partial patch rather than replacing the whole block', () => {
    const before = applySettingsPatch(defaultSettings(), {
      updates: { skippedVersion: '1.3.0', lastCheckedAt: '2026-07-31T09:00:00.000Z' },
    });
    const after = applySettingsPatch(before, { updates: { automatic: false } });
    expect(after.updates).toEqual({
      automatic: false,
      skipOnMetered: true,
      lastCheckedAt: '2026-07-31T09:00:00.000Z',
      skippedVersion: '1.3.0',
    });
  });

  it('leaves the block alone when the patch does not name it', () => {
    const before = applySettingsPatch(defaultSettings(), { updates: { automatic: false } });
    expect(applySettingsPatch(before, { watchLibrary: false }).updates.automatic).toBe(false);
  });
});

describe('rememberRoot', () => {
  it('makes the root current and moves it to the front', () => {
    const settings = rememberRoot(
      {
        schemaVersion: 1,
        libraryRoot: 'D:\\A',
        recentRoots: ['D:\\A', 'D:\\B'],
        watchLibrary: true,
        gamelistLocation: DEFAULT_GAMELIST_LOCATION,
        scraperRegionChain: [],
        launch: defaultLaunchSettings(),
        updates: defaultUpdateSettings(),
        sync: defaultSyncSettings(),
      },
      'D:\\B',
    );

    expect(settings.libraryRoot).toBe('D:\\B');
    expect(settings.recentRoots).toEqual(['D:\\B', 'D:\\A']);
  });

  it('treats differently-cased Windows paths as the same library', () => {
    const settings = rememberRoot(
      {
        schemaVersion: 1,
        recentRoots: ['D:\\Emulators Stuff'],
        watchLibrary: true,
        gamelistLocation: DEFAULT_GAMELIST_LOCATION,
        scraperRegionChain: [],
        launch: defaultLaunchSettings(),
        updates: defaultUpdateSettings(),
        sync: defaultSyncSettings(),
      },
      'd:\\emulators stuff\\',
    );

    // One entry, not two — and stored exactly as the caller spelled it, since
    // that is the resolved path the main process will be handed back.
    expect(settings.recentRoots).toEqual(['d:\\emulators stuff\\']);
  });

  it('caps the list, dropping the least recent', () => {
    let settings = defaultSettings();
    for (let index = 0; index <= MAX_RECENT_ROOTS; index++) {
      settings = rememberRoot(settings, `D:\\lib${index}`);
    }

    expect(settings.recentRoots).toHaveLength(MAX_RECENT_ROOTS);
    expect(settings.recentRoots[0]).toBe(`D:\\lib${MAX_RECENT_ROOTS}`);
    expect(settings.recentRoots).not.toContain('D:\\lib0');
  });
});

describe('forgetRoot', () => {
  it('removes it from the recents', () => {
    const settings = forgetRoot(
      {
        schemaVersion: 1,
        libraryRoot: 'D:\\A',
        recentRoots: ['D:\\A', 'D:\\B'],
        watchLibrary: true,
        gamelistLocation: DEFAULT_GAMELIST_LOCATION,
        scraperRegionChain: [],
        launch: defaultLaunchSettings(),
        updates: defaultUpdateSettings(),
        sync: defaultSyncSettings(),
      },
      'D:\\B',
    );

    expect(settings.recentRoots).toEqual(['D:\\A']);
    expect(settings.libraryRoot).toBe('D:\\A');
  });

  it('leaves no library open rather than silently opening a different one', () => {
    const settings = forgetRoot(
      {
        schemaVersion: 1,
        libraryRoot: 'D:\\A',
        recentRoots: ['D:\\A', 'D:\\B'],
        watchLibrary: true,
        gamelistLocation: DEFAULT_GAMELIST_LOCATION,
        scraperRegionChain: [],
        launch: defaultLaunchSettings(),
        updates: defaultUpdateSettings(),
        sync: defaultSyncSettings(),
      },
      'd:\\a\\',
    );

    expect(settings.libraryRoot).toBeUndefined();
    expect(settings.recentRoots).toEqual(['D:\\B']);
  });
});

describe('recoverSettings', () => {
  const GOOD = JSON.stringify({ libraryRoot: 'D:\\Roms', recentRoots: ['D:\\Roms'] });
  const OLDER = JSON.stringify({ libraryRoot: 'D:\\Older', recentRoots: ['D:\\Older'] });
  const text = (value: string): SettingsSource => ({ kind: 'text', text: value });
  const absent: SettingsSource = { kind: 'absent' };
  const unreadable: SettingsSource = {
    kind: 'error',
    detail: "EBUSY: locked, open 'settings.json'",
  };

  it('uses the file when it parses, and says nothing', () => {
    const recovery = recoverSettings(text(GOOD), text(OLDER));

    expect(recovery.source).toBe('file');
    expect(recovery.settings.libraryRoot).toBe('D:\\Roms');
    expect(settingsRecoveryMessage(recovery)).toBeUndefined();
  });

  it('treats nothing-at-all as a first run, quietly', () => {
    const recovery = recoverSettings(absent, absent);

    expect(recovery).toMatchObject({ source: 'first-run', settings: defaultSettings() });
    expect(recovery.failure).toBeUndefined();
    expect(settingsRecoveryMessage(recovery)).toBeUndefined();
  });

  it('falls back to the backup when the file is not valid JSON', () => {
    const recovery = recoverSettings(text('{"libraryRoot": "D:\\\\Roms"'), text(OLDER));

    expect(recovery.source).toBe('backup');
    expect(recovery.failure).toBe('invalid');
    expect(recovery.settings.libraryRoot).toBe('D:\\Older');
    expect(settingsRecoveryMessage(recovery)).toMatch(/restored the last good copy/i);
  });

  it('falls back to the backup when the file exists but will not read', () => {
    const recovery = recoverSettings(unreadable, text(OLDER));

    expect(recovery).toMatchObject({ source: 'backup', failure: 'unreadable' });
    expect(recovery.settings.libraryRoot).toBe('D:\\Older');
    // The syscall detail survives for the log, but is not the user's message.
    expect(recovery.detail).toContain('EBUSY');
  });

  it('reaches defaults only when the backup is no good either — and says so', () => {
    const recovery = recoverSettings(text('not json at all'), text('nor is this'));

    expect(recovery).toMatchObject({ source: 'defaults', failure: 'invalid' });
    expect(recovery.settings).toEqual(defaultSettings());
    expect(settingsRecoveryMessage(recovery)).toMatch(/no usable backup/i);
  });

  it('does not mistake a vanished settings file for a first run when a backup exists', () => {
    // Deleted, or on a drive that was not mounted yet. Defaults here would show
    // the onboarding screen to someone with a configured library.
    const recovery = recoverSettings(absent, text(OLDER));

    expect(recovery).toMatchObject({ source: 'backup', failure: 'missing' });
    expect(recovery.settings.libraryRoot).toBe('D:\\Older');
    expect(settingsRecoveryMessage(recovery)).toMatch(/gone missing/i);
  });

  it('rejects JSON that is valid but is not an object', () => {
    // `normaliseSettings` would coerce each of these into defaults, making a
    // mangled file indistinguishable from an empty one.
    for (const junk of ['null', '42', '"nope"', '[]']) {
      expect(recoverSettings(text(junk), text(OLDER)).source).toBe('backup');
    }
  });

  it('keeps what it can of a file that is valid JSON but partly nonsense', () => {
    // Not a failure: `normaliseSettings` exists precisely to salvage this.
    const recovery = recoverSettings(text('{"libraryRoot": 7, "watchLibrary": false}'), absent);

    expect(recovery.source).toBe('file');
    expect(recovery.settings.watchLibrary).toBe(false);
    expect(recovery.settings.libraryRoot).toBeUndefined();
  });
});

describe('unusablePrimaryName', () => {
  const now = new Date('2026-12-03T20:15:30.123Z');
  const OLDER = JSON.stringify({ libraryRoot: 'D:\\Older' });

  it('keeps a file that would not read, rather than saving over it', () => {
    // A transient lock at startup fell back to the backup, and the first save
    // wrote the fallback over the real file — making a blip permanent.
    const recovery = recoverSettings(
      { kind: 'error', detail: 'EBUSY: locked' },
      { kind: 'text', text: OLDER },
    );
    expect(unusablePrimaryName(recovery, now)).toBe(
      'settings.json.unreadable-2026-12-03T20-15-30-123Z',
    );
  });

  it('keeps a damaged file too — it may be one stray comma from a hand edit', () => {
    const recovery = recoverSettings({ kind: 'text', text: '{"a": 1,' }, { kind: 'absent' });
    expect(unusablePrimaryName(recovery, now)).toBe(
      'settings.json.damaged-2026-12-03T20-15-30-123Z',
    );
  });

  it('has nothing to keep after a clean load, a first run or a missing file', () => {
    const clean = recoverSettings({ kind: 'text', text: OLDER }, { kind: 'absent' });
    const firstRun = recoverSettings({ kind: 'absent' }, { kind: 'absent' });
    const missing = recoverSettings({ kind: 'absent' }, { kind: 'text', text: OLDER });
    for (const recovery of [clean, firstRun, missing]) {
      expect(unusablePrimaryName(recovery, now), recovery.source).toBeUndefined();
    }
  });

  it('names a file Windows can hold — no colons', () => {
    const recovery = recoverSettings({ kind: 'error', detail: 'EPERM' }, { kind: 'absent' });
    expect(unusablePrimaryName(recovery, now)).not.toContain(':');
  });
});
