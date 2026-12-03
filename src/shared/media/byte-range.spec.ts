import { contentRange, parseRangeHeader } from './byte-range';

/**
 * Video seeking did not work: the media protocol ignored `Range`, and the file
 * loader behind it answers a range with a `200` and no `Content-Range`. The
 * handler now answers ranges itself; these pin what it answers.
 */
describe('parseRangeHeader', () => {
  const size = 1000;

  it('serves a closed range, inclusive at both ends', () => {
    expect(parseRangeHeader('bytes=10-19', size)).toEqual({ kind: 'range', start: 10, end: 19 });
  });

  it("serves an open range to the end — a media element's first request", () => {
    expect(parseRangeHeader('bytes=0-', size)).toEqual({ kind: 'range', start: 0, end: 999 });
    expect(parseRangeHeader('bytes=500-', size)).toEqual({ kind: 'range', start: 500, end: 999 });
  });

  it('serves a suffix range — the last n bytes, where an mp4 often keeps its index', () => {
    expect(parseRangeHeader('bytes=-100', size)).toEqual({ kind: 'range', start: 900, end: 999 });
    expect(parseRangeHeader('bytes=-5000', size)).toEqual({ kind: 'range', start: 0, end: 999 });
  });

  it('clamps an end past the file to its last byte', () => {
    expect(parseRangeHeader('bytes=990-5000', size)).toEqual({
      kind: 'range',
      start: 990,
      end: 999,
    });
  });

  it('refuses a range that starts past the end, with 416', () => {
    expect(parseRangeHeader('bytes=1000-', size)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRangeHeader('bytes=-0', size)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRangeHeader('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' });
  });

  it('ignores what it does not do, and serves the whole file instead', () => {
    for (const header of [
      undefined,
      null,
      '',
      'bytes=0-1,5-6',
      'items=0-5',
      'bytes=abc',
      'bytes=-',
      'bytes=20-10',
    ]) {
      expect(parseRangeHeader(header, size), String(header)).toEqual({ kind: 'none' });
    }
  });

  it('tolerates spacing and case', () => {
    expect(parseRangeHeader(' Bytes = 1 - 2 ', size)).toEqual({ kind: 'range', start: 1, end: 2 });
  });
});

describe('contentRange', () => {
  it('describes the served bytes and the whole', () => {
    expect(contentRange(10, 19, 1000)).toBe('bytes 10-19/1000');
  });
});
