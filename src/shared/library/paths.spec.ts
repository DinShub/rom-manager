import { compareNames, extensionOf, fileNameOf, pathKey, samePath, stemOf } from './paths';

describe('path helpers', () => {
  it('splits Windows and POSIX paths alike', () => {
    expect(fileNameOf('D:\\Roms\\gba\\Golden Sun (USA).gba')).toBe('Golden Sun (USA).gba');
    expect(fileNameOf('/mnt/roms/gba/Golden Sun (USA).gba')).toBe('Golden Sun (USA).gba');
    expect(fileNameOf('gba')).toBe('gba');
    expect(fileNameOf('D:\\Roms\\gba\\')).toBe('gba');
  });

  it('extracts the join key and the extension', () => {
    expect(stemOf('Legend of Zelda, The - A Link to the Past & Four Swords.gba')).toBe(
      'Legend of Zelda, The - A Link to the Past & Four Swords',
    );
    expect(extensionOf('Golden Sun (USA, Europe).GBA')).toBe('.gba');
    // A dotfile is a name, not an extension — matching `path.extname`.
    expect(extensionOf('.nomedia')).toBe('');
    expect(stemOf('.nomedia')).toBe('.nomedia');
    expect(extensionOf('no-extension')).toBe('');
  });

  it('compares paths the way Windows does', () => {
    expect(samePath('D:\\Emulators Stuff', 'd:/emulators stuff/')).toBe(true);
    expect(samePath('D:\\A', 'D:\\B')).toBe(false);
    expect(pathKey('D:\\Emulators Stuff\\')).toBe('d:/emulators stuff');
  });

  it('orders names naturally', () => {
    expect(['Mega Man 10', 'Mega Man 2', 'mega man 1'].sort(compareNames)).toEqual([
      'mega man 1',
      'Mega Man 2',
      'Mega Man 10',
    ]);
  });
});
