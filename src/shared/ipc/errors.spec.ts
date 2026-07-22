import { IpcCallError, ipcFail, ipcOk, isIpcError, toIpcError } from './errors';

describe('IPC error envelope', () => {
  it('wraps success and failure distinguishably', () => {
    expect(ipcOk(42)).toEqual({ ok: true, value: 42 });
    expect(ipcFail({ code: 'io', message: 'nope' })).toEqual({
      ok: false,
      error: { code: 'io', message: 'nope' },
    });
  });

  it('maps node errno codes onto contract codes', () => {
    const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });
    expect(toIpcError(missing).code).toBe('not-found');

    const busy = Object.assign(new Error('locked'), { code: 'EBUSY' });
    expect(toIpcError(busy).code).toBe('io');
  });

  it('maps aborts to cancelled', () => {
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    expect(toIpcError(aborted).code).toBe('cancelled');
  });

  it('passes an already-shaped error through untouched', () => {
    const error = { code: 'unsupported', message: 'nope' } as const;
    expect(toIpcError(error)).toBe(error);
    expect(isIpcError(error)).toBe(true);
    expect(isIpcError({ code: 'bogus', message: 'x' })).toBe(false);
  });

  it('never loses a message for non-error throws', () => {
    expect(toIpcError('bare string').message).toBe('bare string');
    expect(toIpcError(undefined).message).toBeTruthy();
  });

  it('IpcCallError keeps the channel and round-trips the wire shape', () => {
    const error = new IpcCallError('app:info', { code: 'io', message: 'disk', details: 'stack' });
    expect(error.channel).toBe('app:info');
    expect(error.message).toBe('disk');
    expect(error.toIpcError()).toEqual({ code: 'io', message: 'disk', details: 'stack' });
  });
});
