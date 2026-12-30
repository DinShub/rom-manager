import {
  RETROARCH_VERSION_SKEW_FLOOR,
  parseRetroArchVersion,
  verifyRetroArch,
  versionSkewNote,
} from './retroarch-probe';
import type { RetroArchFacts } from './retroarch-probe';

describe('verifying an existing RetroArch install (§21.2, task 21.1)', () => {
  const facts = (overrides: Partial<RetroArchFacts> = {}): RetroArchFacts => ({
    exePath: 'C:\\Games\\RetroArch\\retroarch.exe',
    exists: true,
    fileName: 'retroarch.exe',
    hasCoresFolder: true,
    writable: true,
    version: '1.22.2',
    ...overrides,
  });

  it('accepts a normal install and takes the exe folder as the install root', () => {
    const verdict = verifyRetroArch(facts());
    expect(verdict.code).toBe('ok');
    expect(verdict.accepted).toBe(true);
    expect(verdict.installDir).toBe('C:\\Games\\RetroArch');
    expect(verdict.canInstallCores).toBe(true);
    expect(verdict.notes).toEqual([]);
  });

  it('keeps the separator of an install at the top of a drive', () => {
    // `C:` alone means the drive's current folder, not its root.
    expect(verifyRetroArch(facts({ exePath: 'C:\\retroarch.exe' })).installDir).toBe('C:\\');
  });

  it('refuses when there is no cores folder — nowhere to put a core (§21.2)', () => {
    const verdict = verifyRetroArch(facts({ hasCoresFolder: false }));
    expect(verdict.code).toBe('no-cores-folder');
    expect(verdict.accepted).toBe(false);
    expect(verdict.canInstallCores).toBe(false);
    expect(verdict.reason).toContain('cores folder');
  });

  it('refuses a file that is not there', () => {
    const verdict = verifyRetroArch(facts({ exists: false }));
    expect(verdict.code).toBe('not-found');
    expect(verdict.accepted).toBe(false);
  });

  it('warns but does not refuse a renamed or forked exe (§18.2: warn, never filter)', () => {
    const verdict = verifyRetroArch(facts({ fileName: 'retroarch-nightly.exe' }));
    expect(verdict.code).toBe('unnamed');
    expect(verdict.accepted).toBe(true);
    expect(verdict.canInstallCores).toBe(true);
    expect(verdict.notes.map((note) => note.kind)).toContain('renamed');
  });

  it('refuses a batch file \u2014 it could never be spawned, so storing it is a trap (M22)', () => {
    for (const fileName of ['retroarch.bat', 'START.CMD']) {
      const verdict = verifyRetroArch(
        facts({ fileName, exePath: `C:\\Games\\RetroArch\\${fileName}` }),
      );
      expect(verdict.code, fileName).toBe('script');
      expect(verdict.accepted).toBe(false);
      expect(verdict.reason).toMatch(/batch file/i);
    }
  });

  it('is indifferent to the exe name\u2019s case', () => {
    expect(verifyRetroArch(facts({ fileName: 'RetroArch.exe' })).code).toBe('ok');
  });

  it('accepts a read-only install, and says cores cannot be written into it (§21.4)', () => {
    const verdict = verifyRetroArch(
      facts({ writable: false, exePath: 'C:\\Program Files\\RetroArch\\retroarch.exe' }),
    );
    expect(verdict.code).toBe('ok');
    expect(verdict.accepted).toBe(true);
    // Launching works; only downloading into it does not.
    expect(verdict.canInstallCores).toBe(false);
    expect(verdict.notes.map((note) => note.kind)).toContain('read-only');
  });

  it('carries both notes when a renamed install is also read-only', () => {
    const verdict = verifyRetroArch(facts({ fileName: 'ra.exe', writable: false }));
    expect(verdict.notes.map((note) => note.kind)).toEqual(['renamed', 'read-only']);
    expect(verdict.accepted).toBe(true);
  });

  it('handles a POSIX-style path (tests, and a hand-typed setting)', () => {
    expect(verifyRetroArch(facts({ exePath: '/opt/retroarch/retroarch.exe' })).installDir).toBe(
      '/opt/retroarch',
    );
  });
});

describe('version skew — stated, not policed (§21.6)', () => {
  it('says nothing about a current install', () => {
    expect(versionSkewNote('1.22.2')).toBeUndefined();
    expect(versionSkewNote(RETROARCH_VERSION_SKEW_FLOOR)).toBeUndefined();
    expect(versionSkewNote('2.0.0')).toBeUndefined();
  });

  it('notes an old install, naming the version it reported', () => {
    const note = versionSkewNote('1.9.0');
    expect(note?.kind).toBe('version-skew');
    expect(note?.message).toContain('1.9.0');
  });

  it('treats a silent --version as unknown, not as an error', () => {
    for (const value of [undefined, '', '   ']) {
      expect(versionSkewNote(value)?.kind).toBe('unknown-version');
    }
  });

  it('is a note on an otherwise fine install, never a refusal', () => {
    const verdict = verifyRetroArch({
      exePath: 'D:\\RA\\retroarch.exe',
      exists: true,
      fileName: 'retroarch.exe',
      hasCoresFolder: true,
      writable: true,
      version: '1.9.0',
    });
    expect(verdict.code).toBe('ok');
    expect(verdict.accepted).toBe(true);
    expect(verdict.notes.map((note) => note.kind)).toEqual(['version-skew']);
  });
});

describe('parsing what --version printed', () => {
  it('picks the version out of the usual banner', () => {
    expect(parseRetroArchVersion('RetroArch 1.19.1 (Git 3f2a1b4)')).toBe('1.19.1');
    expect(parseRetroArchVersion('1.16.0')).toBe('1.16.0');
    expect(parseRetroArchVersion('RetroArch 1.9 -- built on Jan 1 2021')).toBe('1.9');
  });

  it('is undefined when there is no version in the output at all', () => {
    expect(parseRetroArchVersion('')).toBeUndefined();
    expect(parseRetroArchVersion('command not found')).toBeUndefined();
  });
});
