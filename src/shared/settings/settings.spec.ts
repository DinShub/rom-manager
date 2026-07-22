import { DEFAULT_GAMELIST_LOCATION } from '../library/layout';
import {
  MAX_RECENT_ROOTS,
  SETTINGS_SCHEMA_VERSION,
  defaultSettings,
  forgetRoot,
  normaliseSettings,
  rememberRoot,
  setGamelistLocation,
} from './settings';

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
    });
  });

  it('leaves out libraryRoot entirely when there is none', () => {
    expect(normaliseSettings({ recentRoots: ['D:\\Old'] })).toEqual({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      recentRoots: ['D:\\Old'],
      watchLibrary: true,
      gamelistLocation: DEFAULT_GAMELIST_LOCATION,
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

describe('rememberRoot', () => {
  it('makes the root current and moves it to the front', () => {
    const settings = rememberRoot(
      {
        schemaVersion: 1,
        libraryRoot: 'D:\\A',
        recentRoots: ['D:\\A', 'D:\\B'],
        watchLibrary: true,
        gamelistLocation: DEFAULT_GAMELIST_LOCATION,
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
      },
      'd:\\a\\',
    );

    expect(settings.libraryRoot).toBeUndefined();
    expect(settings.recentRoots).toEqual(['D:\\B']);
  });
});
