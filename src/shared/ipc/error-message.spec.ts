import { humaniseErrorMessage, shortenPath, shortenPathsIn } from './error-message';

describe('shortenPath', () => {
  it('keeps the tail, which is the part that identifies the file', () => {
    expect(shortenPath('D:\\Emulators Stuff\\Roms\\gba\\Golden Sun (USA, Europe).gba')).toBe(
      '…\\gba\\Golden Sun (USA, Europe).gba',
    );
    expect(shortenPath('/home/din/roms/gba/Golden Sun.gba')).toBe('…/gba/Golden Sun.gba');
  });

  it('leaves a path that is already short alone', () => {
    expect(shortenPath('D:\\Roms')).toBe('D:\\Roms');
    expect(shortenPath('gamelist.xml')).toBe('gamelist.xml');
  });
});

describe('humaniseErrorMessage', () => {
  it('turns the one users actually saw into a sentence', () => {
    // Verbatim from the review: this is what reached the toast.
    expect(
      humaniseErrorMessage(
        "ENOENT: no such file or directory, open 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba'",
      ),
    ).toBe('…\\gba\\Golden Sun.gba is no longer there.');
  });

  it('distinguishes the failures that call for different actions', () => {
    const locked = humaniseErrorMessage("EBUSY: resource busy or locked, unlink 'D:\\a\\b\\c.srm'");
    const denied = humaniseErrorMessage("EACCES: permission denied, open 'D:\\a\\b\\c.srm'");
    const full = humaniseErrorMessage("ENOSPC: no space left on device, write 'E:\\card\\x.gba'");

    expect(locked).toMatch(/open in another program/);
    expect(denied).toMatch(/would not allow access/);
    expect(full).toBe('The disk is full.');
    // Three different problems must not read as one generic failure.
    expect(new Set([locked, denied, full]).size).toBe(3);
  });

  it('names where a move was going, not where it came from', () => {
    // A rename reads `'from' -> 'to'`, and the destination is what the user is
    // waiting on.
    expect(
      humaniseErrorMessage(
        "EPERM: operation not permitted, rename 'D:\\a\\old.gba' -> 'D:\\b\\new.gba'",
      ),
    ).toContain('…\\b\\new.gba');
  });

  it('still works when the errno message carries no path', () => {
    expect(humaniseErrorMessage('EBUSY: resource busy or locked')).toBe(
      'That file is open in another program.',
    );
    expect(humaniseErrorMessage('ENOENT: no such file or directory')).toBe(
      'That file or folder is no longer there.',
    );
  });

  it('leaves a sentence the app wrote itself alone', () => {
    const written = 'Advance Wars (USA) already exists in gba. Turn on “Overwrite” to replace it.';
    expect(humaniseErrorMessage(written)).toBe(written);
  });

  it('shortens paths in a message it does not otherwise understand', () => {
    // An errno with no mapping, and an app message that embeds a full path.
    expect(
      humaniseErrorMessage("EIO: i/o error, read 'D:\\Emulators Stuff\\Roms\\gba\\x.gba'"),
    ).toBe("i/o error, read '…\\gba\\x.gba'");
    expect(humaniseErrorMessage('Could not write to D:\\Roms\\Data\\gba\\covers')).toBe(
      'Could not write to …\\gba\\covers',
    );
  });

  it('leaves an unquoted path containing spaces alone, because it has no end', () => {
    // `D:\Emulators Stuff\Roms\gba` and `because the disk is full` are the same
    // sequence of characters to a regex. Node quotes its paths, which is the
    // case that matters; guessing at the unquoted ones would eat the sentence.
    const spaced = 'Could not write to D:\\Emulators Stuff\\Data because the disk is full';
    expect(humaniseErrorMessage(spaced)).toBe(spaced);
  });

  it('answers something for an empty message rather than an empty toast', () => {
    expect(humaniseErrorMessage('')).toBe('Something went wrong.');
    expect(humaniseErrorMessage('   ')).toBe('Something went wrong.');
  });
});

describe('shortenPathsIn', () => {
  it('leaves ordinary prose with slashes in it alone', () => {
    expect(shortenPathsIn('Use the cue/bin pair.')).toBe('Use the cue/bin pair.');
    expect(shortenPathsIn('a 50/50 chance')).toBe('a 50/50 chance');
  });

  it('shortens more than one path in the same sentence', () => {
    expect(shortenPathsIn('Moved D:\\Roms\\gba\\a.gba to E:\\Card\\Roms\\gba\\a.gba')).toBe(
      'Moved …\\gba\\a.gba to …\\gba\\a.gba',
    );
  });
});
