import { isDownloadableUrl, redirectRefusal } from './download-policy';

describe('download policy (§11.2, review 2026-12)', () => {
  const BUILDBOT = 'https://buildbot.libretro.com/stable/1.21.0/windows/x86_64/RetroArch.7z';

  describe('isDownloadableUrl', () => {
    it('accepts HTTPS, and plain HTTP only on loopback', () => {
      expect(isDownloadableUrl(BUILDBOT)).toBe(true);
      expect(isDownloadableUrl('http://127.0.0.1:5000/core.zip')).toBe(true);
      expect(isDownloadableUrl('http://localhost/core.zip')).toBe(true);
      expect(isDownloadableUrl('http://[::1]:8080/core.zip')).toBe(true);
    });

    it('refuses plain HTTP elsewhere, other schemes and non-URLs', () => {
      expect(isDownloadableUrl('http://buildbot.libretro.com/RetroArch.7z')).toBe(false);
      expect(isDownloadableUrl('ftp://buildbot.libretro.com/RetroArch.7z')).toBe(false);
      expect(isDownloadableUrl('file:///C:/RetroArch.7z')).toBe(false);
      expect(isDownloadableUrl('not a url')).toBe(false);
    });
  });

  describe('redirectRefusal — the final URL gets the full check', () => {
    it('refuses a redirect down to plain HTTP on the very same host', () => {
      // The old check compared hosts only, so this downgrade was accepted.
      const refusal = redirectRefusal(BUILDBOT, 'http://buildbot.libretro.com/stable/RetroArch.7z');
      expect(refusal).toMatch(/untrusted address \(http\)/);
    });

    it('refuses a redirect to another host', () => {
      expect(redirectRefusal(BUILDBOT, 'https://evil.example/RetroArch.7z')).toBe(
        'Refused a redirect from buildbot.libretro.com to evil.example',
      );
    });

    it('accepts the same host over HTTPS, loopback from loopback, and a transport that reports nothing', () => {
      expect(
        redirectRefusal(BUILDBOT, 'https://BUILDBOT.libretro.com/mirror/RetroArch.7z'),
      ).toBeUndefined();
      expect(
        redirectRefusal('http://127.0.0.1:9000/a.7z', 'http://127.0.0.1:9001/b.7z'),
      ).toBeUndefined();
      expect(redirectRefusal(BUILDBOT, 'http://127.0.0.1:9000/RetroArch.7z')).toMatch(/Refused/);
      expect(redirectRefusal(BUILDBOT, undefined)).toBeUndefined();
      expect(redirectRefusal(BUILDBOT, '')).toBeUndefined();
    });

    it('refuses a final URL in a scheme that is never downloadable', () => {
      expect(redirectRefusal(BUILDBOT, 'file:///C:/Windows/System32/cmd.exe')).toMatch(/untrusted/);
    });
  });
});
