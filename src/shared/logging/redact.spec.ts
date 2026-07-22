import { REDACTED, isSecretKey, redact, redactString } from './redact';

describe('redact', () => {
  it('flags every ScreenScraper credential field as secret', () => {
    for (const key of ['devid', 'devpassword', 'ssid', 'sspassword']) {
      expect(isSecretKey(key)).toBe(true);
    }
    expect(isSecretKey('SSPassword')).toBe(true);
    expect(isSecretKey('romPath')).toBe(false);
  });

  it('replaces secret values but keeps the surrounding structure', () => {
    expect(
      redact({ devid: 'abc', sspassword: 'hunter2', system: 'snes', nested: { token: 't' } }),
    ).toEqual({
      devid: REDACTED,
      sspassword: REDACTED,
      system: 'snes',
      nested: { token: REDACTED },
    });
  });

  it('redacts secrets embedded in message strings', () => {
    expect(redactString('GET /jeuInfos?devid=me&devpassword=hunter2&crc=ABC')).toBe(
      `GET /jeuInfos?devid=${REDACTED}&devpassword=${REDACTED}&crc=ABC`,
    );
    expect(redactString('{"sspassword": "hunter2"}')).toContain(REDACTED);
    expect(redactString('GET /jeuInfos?devid=me&devpassword=hunter2&crc=ABC')).not.toContain(
      'hunter2',
    );
  });

  it('keeps arrays, errors and primitives usable', () => {
    expect(redact([1, 'two', null])).toEqual([1, 'two', null]);
    const redacted = redact(new Error('boom')) as { name: string; message: string };
    expect(redacted.name).toBe('Error');
    expect(redacted.message).toBe('boom');
  });

  it('survives circular references', () => {
    const node: Record<string, unknown> = { name: 'root' };
    node['self'] = node;
    expect(redact(node)).toEqual({ name: 'root', self: '[circular]' });
  });
});
