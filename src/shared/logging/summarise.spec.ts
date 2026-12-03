import { summariseForLog } from './summarise';

/**
 * A failed IPC handler logged its whole request — megabytes for a batch write,
 * in a log that rotates at 2 MB. The summary keeps the channel's shape and the
 * library it named, and drops the bulk.
 */
describe('summariseForLog', () => {
  it('keeps a small request exactly as it was', () => {
    const request = {
      rootPath: 'D:\\Library',
      system: 'snes',
      romPath: 'D:\\Library\\Roms\\a.sfc',
    };
    expect(summariseForLog(request)).toEqual(request);
  });

  it('reduces a batch write to its length and a first few entries', () => {
    const edits = Array.from({ length: 20_000 }, (_, index) => ({
      system: 'snes',
      romPath: `D:\\Library\\Roms\\snes\\Game ${index}.sfc`,
      metadata: { name: `Game ${index}`, desc: 'x'.repeat(2_000) },
    }));
    const summary = summariseForLog({ rootPath: 'D:\\Library', edits });

    const serialised = JSON.stringify(summary);
    expect(serialised.length).toBeLessThan(2_000);
    expect(summary).toMatchObject({
      rootPath: 'D:\\Library',
      edits: { length: 20_000 },
    });
    expect(JSON.stringify(edits).length).toBeGreaterThan(40_000_000);
  });

  it('cuts a long string and says how much was dropped', () => {
    const summary = summariseForLog({ text: 'a'.repeat(1_000) }, { maxString: 10 }) as {
      text: string;
    };
    expect(summary.text).toBe(`${'a'.repeat(10)}… (+990 chars)`);
  });

  it('bounds depth and key count, so no shape can grow the line', () => {
    const deep = { a: { b: { c: { d: { e: 1 } } } } };
    expect(summariseForLog(deep, { maxDepth: 2 })).toEqual({ a: { b: '[object]' } });

    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`k${index}`, index]));
    const summary = summariseForLog(wide, { maxKeys: 4 }) as Record<string, unknown>;
    expect(Object.keys(summary)).toEqual(['k0', 'k1', 'k2', 'k3', '…']);
    expect(summary['…']).toBe('36 more keys');
  });

  it('describes bytes rather than listing them', () => {
    expect(summariseForLog({ data: new Uint8Array(4096) })).toEqual({ data: '[4096 bytes]' });
  });

  it('passes primitives through', () => {
    expect(summariseForLog(undefined)).toBeUndefined();
    expect(summariseForLog(null)).toBeNull();
    expect(summariseForLog(42)).toBe(42);
    expect(summariseForLog(true)).toBe(true);
  });
});
