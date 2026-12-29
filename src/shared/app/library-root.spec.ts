import { admitLibraryRoot, isInsideScope, isVolumeRoot, mediaScopeFor } from './library-root';

/**
 * The one root policy `library:open-root` and `library:read-index` share (M32).
 *
 * The bug was two handlers with two rules: `open-root` armed the media boundary
 * for any folder holding a `Roms/` subfolder and accepted `E:\`, while
 * `read-index` — the startup path — refused drive roots. A dedicated ROM drive
 * opened once and then, after every restart, served a 403 for every tile.
 */
describe('library root policy (M32)', () => {
  describe('isVolumeRoot', () => {
    it('recognises drive, POSIX, device and share roots', () => {
      for (const root of [
        'C:\\',
        'e:',
        'D:/',
        '/',
        '\\\\?\\C:\\',
        '\\\\nas\\roms',
        '//nas/roms/',
      ]) {
        expect(isVolumeRoot(root), root).toBe(true);
      }
      expect(isVolumeRoot('\\\\?\\UNC\\nas\\roms')).toBe(true);
    });

    it('does not mistake a folder for a volume', () => {
      for (const folder of ['D:\\Games', 'E:\\Roms', '\\\\nas\\roms\\Library', '/home/me/roms']) {
        expect(isVolumeRoot(folder), folder).toBe(false);
      }
    });
  });

  describe('admitLibraryRoot', () => {
    const known = { libraryRoot: 'D:\\Games\\Library', recentRoots: ['E:\\', 'F:\\Retro'] };

    it('admits the open root and remembered ones, in their stored spelling', () => {
      expect(admitLibraryRoot('d:/games/library/', known)).toBe('D:\\Games\\Library');
      expect(admitLibraryRoot('  F:\\Retro  ', known)).toBe('F:\\Retro');
    });

    it('admits a drive root the user chose, in both handlers alike', () => {
      // The startup path used to refuse this outright, after `open-root` had
      // accepted it — a 403 on every tile from the second launch on.
      expect(admitLibraryRoot('E:\\', known)).toBe('E:\\');
      expect(admitLibraryRoot('e:', known)).toBe('E:\\');
    });

    it('refuses a folder nobody chose, whatever is inside it', () => {
      // `open-root` used to arm the media boundary for any folder with a
      // `Roms/` subfolder — S6's gate, handed to the caller.
      expect(admitLibraryRoot('C:\\Users\\me', known)).toBeUndefined();
      expect(admitLibraryRoot('D:\\Games', known)).toBeUndefined();
      expect(admitLibraryRoot('D:\\Games\\Library\\..', known)).toBeUndefined();
      expect(admitLibraryRoot('   ', known)).toBeUndefined();
    });

    it('admits the folder the native picker has just returned', () => {
      expect(admitLibraryRoot('G:\\New Library', known)).toBeUndefined();
      expect(admitLibraryRoot('G:\\New Library', known, ['G:\\New Library'])).toBe(
        'G:\\New Library',
      );
    });

    it('works with nothing remembered yet (the first run)', () => {
      expect(admitLibraryRoot('D:\\Lib', { recentRoots: [] }, ['D:\\Lib'])).toBe('D:\\Lib');
      expect(admitLibraryRoot('D:\\Lib', { recentRoots: [] })).toBeUndefined();
    });
  });

  describe('mediaScopeFor', () => {
    it('keeps the whole folder for an ordinary library', () => {
      expect(mediaScopeFor('D:\\Games\\Library')).toEqual(['D:\\Games\\Library']);
    });

    it("narrows a drive root to the library's own folders, never the disk", () => {
      expect(mediaScopeFor('E:\\')).toEqual([
        'E:\\Roms',
        'E:\\Data',
        'E:\\ES-DE\\downloaded_media',
        'E:\\BIOS',
      ]);
      expect(mediaScopeFor('/')).toEqual(['/Roms', '/Data', '/ES-DE/downloaded_media', '/BIOS']);
      expect(mediaScopeFor('\\\\nas\\roms')).toEqual([
        '\\\\nas\\roms\\Roms',
        '\\\\nas\\roms\\Data',
        '\\\\nas\\roms\\ES-DE\\downloaded_media',
        '\\\\nas\\roms\\BIOS',
      ]);
    });

    it('scopes nothing for an empty root', () => {
      expect(mediaScopeFor('  ')).toEqual([]);
    });
  });

  describe('isInsideScope', () => {
    it('serves a drive-root library its media, and nothing else on the disk', () => {
      const scope = mediaScopeFor('E:\\');
      expect(isInsideScope(scope, 'E:\\Data\\snes\\covers\\Mario.png')).toBe(true);
      expect(isInsideScope(scope, 'E:\\ES-DE\\downloaded_media\\snes\\covers\\Mario.png')).toBe(
        true,
      );
      expect(isInsideScope(scope, 'E:\\ES-DE\\settings\\es_settings.xml')).toBe(false);
      expect(isInsideScope(scope, 'e:/roms/snes/Mario.sfc')).toBe(true);
      expect(isInsideScope(scope, 'E:\\BIOS\\scph1001.bin')).toBe(true);
      expect(isInsideScope(scope, 'E:\\Users\\me\\.ssh\\id_rsa')).toBe(false);
      expect(isInsideScope(scope, 'E:\\secrets.txt')).toBe(false);
    });

    it('keeps the separator rule, so a sibling with a longer name is outside', () => {
      expect(isInsideScope(['D:\\Library'], 'D:\\Library Backup\\x.png')).toBe(false);
      expect(isInsideScope(['D:\\Library'], 'D:\\Library\\x.png')).toBe(true);
      expect(isInsideScope(['D:\\Library'], 'D:\\Library')).toBe(true);
    });

    it('refuses an unresolved .. rather than trusting it was resolved', () => {
      expect(isInsideScope(['D:\\Library'], 'D:\\Library\\..\\Other\\x.png')).toBe(false);
      expect(isInsideScope(['D:\\Library'], 'D:\\Library\\..')).toBe(false);
    });

    it('never treats a whole volume as a scope, however one got in', () => {
      expect(isInsideScope(['E:\\'], 'E:\\anything.png')).toBe(false);
      expect(isInsideScope(['/'], '/etc/passwd')).toBe(false);
    });

    it('serves nothing with no library open', () => {
      expect(isInsideScope([], 'D:\\Library\\x.png')).toBe(false);
    });
  });
});
