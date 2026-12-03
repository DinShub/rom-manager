import { contentSecurityPolicy, parseCsp } from './content-security-policy';

/**
 * The policy is a string, so the only thing unit tests can hold is its shape —
 * whether it *works* is `scripts/smoke-s6.ts`, which loads the real built
 * renderer through it in a real window. These pin the parts a later edit could
 * quietly relax without any page failing to render, which is exactly the kind
 * of regression a CSP suffers: loosening it never breaks anything.
 */
describe('contentSecurityPolicy', () => {
  const production = contentSecurityPolicy({ mediaScheme: 'rom-media' });
  const development = contentSecurityPolicy({ mediaScheme: 'rom-media', development: true });

  it('never grants inline or eval scripting to a packaged build', () => {
    const scriptSrc = parseCsp(production).get('script-src');
    expect(scriptSrc).toEqual([`'self'`]);
  });

  it('grants eval only in development, and never carries it into production', () => {
    expect(parseCsp(development).get('script-src')).toContain(`'unsafe-eval'`);
    expect(production).not.toContain(`'unsafe-eval'`);
  });

  it('allows the dev server and its websocket only in development', () => {
    expect(parseCsp(development).get('connect-src')).toEqual(
      expect.arrayContaining(['ws:', 'http://localhost:4200']),
    );
    expect(production).not.toContain('localhost');
    expect(production).not.toContain('ws:');
  });

  it('lets a packaged renderer connect only to itself and the media scheme', () => {
    // ScreenScraper, Syncthing and the update feed are all reached from main
    // over IPC; `https:` here was a grant to every host on the internet.
    expect(parseCsp(production).get('connect-src')).toEqual([`'self'`, 'rom-media:']);
    expect(parseCsp(development).get('connect-src')).not.toContain('https:');
  });

  it('lets Angular write component styles, which it does at runtime', () => {
    // Refusing this would refuse the framework, so it is a deliberate grant
    // rather than an oversight — pinned so it reads as one.
    expect(parseCsp(production).get('style-src')).toContain(`'unsafe-inline'`);
  });

  it('carries the media scheme wherever media is actually loaded', () => {
    const directives = parseCsp(contentSecurityPolicy({ mediaScheme: 'custom-scheme' }));
    expect(directives.get('img-src')).toContain('custom-scheme:');
    expect(directives.get('media-src')).toContain('custom-scheme:');
    expect(directives.get('connect-src')).toContain('custom-scheme:');
  });

  it('shuts the doors nothing in this app uses', () => {
    const directives = parseCsp(production);
    expect(directives.get('object-src')).toEqual([`'none'`]);
    expect(directives.get('frame-src')).toEqual([`'none'`]);
    expect(directives.get('form-action')).toEqual([`'none'`]);
    expect(directives.get('base-uri')).toEqual([`'self'`]);
  });

  it('has a default-src to fall back on, so a new directive is not a hole', () => {
    expect(parseCsp(production).get('default-src')).toEqual([`'self'`]);
  });
});

describe('parseCsp', () => {
  it('splits directives and lowercases their names', () => {
    const parsed = parseCsp(`Default-Src 'self';  img-src 'self' data:  ; object-src 'none'`);
    expect([...parsed.keys()]).toEqual(['default-src', 'img-src', 'object-src']);
    expect(parsed.get('img-src')).toEqual([`'self'`, 'data:']);
  });

  it('ignores an empty trailing segment rather than inventing a directive', () => {
    expect([...parseCsp(`default-src 'self';`).keys()]).toEqual(['default-src']);
  });
});
