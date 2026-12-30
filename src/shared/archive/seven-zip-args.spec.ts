import { sevenZipExtractArgs, sevenZipListArgs, tarExtractArgs } from './seven-zip-args';

describe('7-Zip / tar args (§8.5.2, §16.8)', () => {
  it('extracts with full paths, -o glued to the folder, and quiet output', () => {
    expect(sevenZipExtractArgs('C:\\dl\\RetroArch.7z', 'C:\\RA')).toEqual([
      'x',
      'C:\\dl\\RetroArch.7z',
      '-oC:\\RA',
      '-y',
      '-p',
      '-bso0',
      '-bsp0',
    ]);
  });

  it('gives an empty password up front, so an encrypted archive fails instead of prompting (M24)', () => {
    // Without `-p`, 7-Zip waits on "Enter password" forever. The bare switch —
    // nothing glued to it — is the empty password.
    expect(sevenZipExtractArgs('a.7z', 'out')).toContain('-p');
    expect(sevenZipListArgs('a.7z')).toContain('-p');
    expect(sevenZipListArgs('a.7z').at(-1)).toBe('a.7z');
  });

  it('keeps a path with spaces as one argument (no shell quoting)', () => {
    const args = sevenZipExtractArgs('C:\\my dl\\a.7z', 'D:\\My Games\\RA');
    expect(args).toContain('C:\\my dl\\a.7z');
    expect(args).toContain('-oD:\\My Games\\RA');
  });

  it('lists technically for the import parser', () => {
    expect(sevenZipListArgs('a.7z')).toEqual(['l', '-slt', '-p', 'a.7z']);
  });

  it('builds the bsdtar fallback (extracts into the working directory, no -C)', () => {
    // The caller runs tar from the destination and passes a colon-free relative
    // archive path, so a Windows drive letter never reaches bsdtar's host:path parser.
    expect(tarExtractArgs('..\\dl\\RetroArch.7z')).toEqual(['-x', '-f', '..\\dl\\RetroArch.7z']);
  });
});
