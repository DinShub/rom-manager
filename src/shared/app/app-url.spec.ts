import { isAppUrl } from './app-url';

/**
 * `isAppUrl` gates `will-navigate` and every IPC handler's sender. It used to
 * accept any `file:` URL at all, so a page loaded from anywhere on disk kept the
 * full preload bridge.
 */
describe('isAppUrl', () => {
  const rendererIndexUrl =
    'file:///C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/browser/index.html';
  const packaged = { rendererIndexUrl };
  const development = { rendererIndexUrl, devServerUrl: 'http://localhost:4200' };

  it('accepts the renderer entry point, whatever its hash or query', () => {
    expect(isAppUrl(rendererIndexUrl, packaged)).toBe(true);
    expect(isAppUrl(`${rendererIndexUrl}#/library`, packaged)).toBe(true);
    expect(isAppUrl(`${rendererIndexUrl}?x=1`, packaged)).toBe(true);
  });

  it("accepts the router's own paths beneath the bundle", () => {
    // Angular's `''` → `library` redirect rewrites the address in place, so an
    // IPC sender frame reports this, not `index.html`.
    const routed =
      'file:///C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/browser/library';
    expect(isAppUrl(routed, packaged)).toBe(true);
    expect(isAppUrl(routed.replace('file:///C:', 'file:///c:'), packaged)).toBe(true);
  });

  it('refuses any other file on disk', () => {
    for (const url of [
      'file:///C:/Users/me/Downloads/evil.html',
      'file:///C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/other.html',
      'file:///C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/browser-evil/x.html',
      'file:///C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/',
    ]) {
      expect(isAppUrl(url, packaged), url).toBe(false);
    }
  });

  it('refuses a path that only looks inside the bundle', () => {
    const bundle =
      'file:///C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/browser';
    // Encoded separators decode into new segments; `..` escapes the folder.
    expect(isAppUrl(`${bundle}/..%2F..%2Fevil.html`, packaged)).toBe(false);
    expect(isAppUrl(`${bundle}/%2e%2e/evil.html`, packaged)).toBe(false);
    expect(isAppUrl(`${bundle}/..%5Cevil.html`, packaged)).toBe(false);
    // A UNC host is a different machine's share, never the bundle.
    expect(
      isAppUrl(
        'file://server/C:/Program%20Files/ROM%20Manager/resources/app.asar/dist/rom-manager/browser/index.html',
        packaged,
      ),
    ).toBe(false);
  });

  it('accepts the dev server only in development', () => {
    expect(isAppUrl('http://localhost:4200/library', development)).toBe(true);
    expect(isAppUrl('http://localhost:4200/library', packaged)).toBe(false);
    expect(isAppUrl('http://localhost:4201/', development)).toBe(false);
    expect(isAppUrl('http://evil.example/', development)).toBe(false);
  });

  it('refuses everything else', () => {
    for (const url of [
      'https://example.com/',
      'data:text/html,hi',
      'about:blank',
      'not a url',
      '',
    ]) {
      expect(isAppUrl(url, development), url).toBe(false);
    }
  });

  it('refuses everything when the entry point is not a file URL', () => {
    expect(isAppUrl(rendererIndexUrl, { rendererIndexUrl: 'http://localhost:4200/' })).toBe(false);
    expect(isAppUrl(rendererIndexUrl, { rendererIndexUrl: 'nonsense' })).toBe(false);
  });
});
