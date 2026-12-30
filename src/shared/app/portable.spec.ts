import { PORTABLE_DATA_DIRNAME, resolveUserDataDir } from './portable';

describe('portable-mode data resolver (§17, task 15.1)', () => {
  const defaultUserData = 'C:\\Users\\Din\\AppData\\Roaming\\rom-manager';
  const alwaysWritable = (): boolean => true;
  const neverWritable = (): boolean => false;

  it('uses %APPDATA% and reports installed when there is no portable dir', () => {
    const probed: string[] = [];
    const resolved = resolveUserDataDir({
      defaultUserData,
      dataDirName: PORTABLE_DATA_DIRNAME,
      probeWritable: (dir) => {
        probed.push(dir);
        return true;
      },
    });
    expect(resolved).toEqual({ dir: defaultUserData, mode: 'installed' });
    // An absent portable dir must not even probe — there is nothing to write to.
    expect(probed).toEqual([]);
  });

  it('treats an empty or whitespace portable dir as absent', () => {
    for (const portableDir of ['', '   ']) {
      expect(
        resolveUserDataDir({
          portableDir,
          defaultUserData,
          dataDirName: PORTABLE_DATA_DIRNAME,
          probeWritable: alwaysWritable,
        }),
      ).toEqual({
        dir: defaultUserData,
        mode: 'installed',
      });
    }
  });

  it('goes portable beside the exe when the folder is writable', () => {
    const resolved = resolveUserDataDir({
      portableDir: 'E:\\Portable Apps\\ROM Manager',
      defaultUserData,
      dataDirName: PORTABLE_DATA_DIRNAME,
      probeWritable: alwaysWritable,
    });
    expect(resolved).toEqual({
      dir: 'E:\\Portable Apps\\ROM Manager\\ROM Manager Data',
      mode: 'portable',
    });
  });

  it('probes the exact directory it would use', () => {
    const probed: string[] = [];
    resolveUserDataDir({
      portableDir: 'E:\\Portable Apps\\ROM Manager',
      defaultUserData,
      dataDirName: PORTABLE_DATA_DIRNAME,
      probeWritable: (dir) => {
        probed.push(dir);
        return true;
      },
    });
    expect(probed).toEqual(['E:\\Portable Apps\\ROM Manager\\ROM Manager Data']);
  });

  it('falls back to %APPDATA% when the exe folder is not writable (§17.2)', () => {
    const resolved = resolveUserDataDir({
      portableDir: 'C:\\Program Files\\ROM Manager',
      defaultUserData,
      dataDirName: PORTABLE_DATA_DIRNAME,
      probeWritable: neverWritable,
    });
    expect(resolved).toEqual({ dir: defaultUserData, mode: 'portable-fallback' });
  });

  it('collapses a trailing separator on the portable dir', () => {
    expect(
      resolveUserDataDir({
        portableDir: 'E:\\Stick\\',
        defaultUserData,
        dataDirName: PORTABLE_DATA_DIRNAME,
        probeWritable: alwaysWritable,
      }).dir,
    ).toBe('E:\\Stick\\ROM Manager Data');
  });

  it('honours a POSIX-style portable dir with a forward slash (test only)', () => {
    expect(
      resolveUserDataDir({
        portableDir: '/media/usb/rom-manager',
        defaultUserData,
        dataDirName: PORTABLE_DATA_DIRNAME,
        probeWritable: alwaysWritable,
      }).dir,
    ).toBe('/media/usb/rom-manager/ROM Manager Data');
  });
});
