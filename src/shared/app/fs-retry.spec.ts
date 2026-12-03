import { isTransientFsError, retryTransient } from './fs-retry';

function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: resource busy or locked`), { code });
}

/**
 * One `EBUSY` from a virus scanner at startup used to send `settings.json` to the
 * backup or to defaults, and the first save made that permanent.
 */
describe('retryTransient', () => {
  const noWait = (waits: number[]) => (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };

  it('rides out a file that is busy for a moment', async () => {
    const waits: number[] = [];
    let calls = 0;
    const text = await retryTransient(
      async () => {
        calls++;
        if (calls < 3) {
          throw fsError('EBUSY');
        }
        return '{"libraryRoot":"D:\\\\Roms"}';
      },
      { sleep: noWait(waits) },
    );

    expect(text).toContain('libraryRoot');
    expect(calls).toBe(3);
    // Backing off, not hammering.
    expect(waits).toEqual([50, 100]);
  });

  it('retries EPERM and EACCES too — what Windows says for a held-open file', async () => {
    for (const code of ['EPERM', 'EACCES']) {
      let calls = 0;
      await retryTransient(
        async () => {
          if (++calls === 1) {
            throw fsError(code);
          }
          return 'ok';
        },
        { sleep: noWait([]) },
      );
      expect(calls, code).toBe(2);
    }
  });

  it('throws a missing file at once — absence is an answer, not a blip', async () => {
    let calls = 0;
    await expect(
      retryTransient(
        async () => {
          calls++;
          throw fsError('ENOENT');
        },
        { sleep: noWait([]) },
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toBe(1);
  });

  it('gives up after the attempts and throws the last error unchanged', async () => {
    let calls = 0;
    await expect(
      retryTransient(
        async () => {
          calls++;
          throw fsError('EBUSY');
        },
        { attempts: 4, sleep: noWait([]) },
      ),
    ).rejects.toMatchObject({ code: 'EBUSY' });
    expect(calls).toBe(4);
  });
});

describe('isTransientFsError', () => {
  it('knows the held-open codes and nothing else', () => {
    expect(isTransientFsError(fsError('EBUSY'))).toBe(true);
    expect(isTransientFsError(fsError('ENOENT'))).toBe(false);
    expect(isTransientFsError(fsError('EISDIR'))).toBe(false);
    expect(isTransientFsError(new Error('plain'))).toBe(false);
    expect(isTransientFsError(undefined)).toBe(false);
  });
});
