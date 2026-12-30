/**
 * Where a RetroArch or core download may come from (§11.2, review 2026-12).
 *
 * What arrives is extracted and then *executed*, and libretro publishes no
 * per-file hashes, so the only things that can be checked are that the bytes
 * came from where they were meant to and that all of them arrived. This is the
 * first half, pure so it is unit-tested; `electron/launch/downloader.ts`
 * applies it to the requested URL and again to where the transport ended up.
 */

/**
 * Whether a URL may be downloaded from: HTTPS everywhere, with one exception —
 * loopback, so a smoke test can serve a fixture over `http://127.0.0.1` without
 * the app trusting plain HTTP in general. The buildbot URLs are constructed in
 * code and are all HTTPS, so this only ever refuses something that has gone
 * wrong or been tampered with.
 */
export function isDownloadableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  return parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
}

/**
 * Why the response's final URL — after the transport followed any redirects —
 * is refused, or `undefined` when it is fine.
 *
 * It must pass {@link isDownloadableUrl} in full: the earlier check compared
 * hosts only, so `https://buildbot…` redirected to `http://buildbot…` (same
 * host, plain HTTP) was accepted, and the executable then travelled in the
 * clear. Past that, it must stay on the requested host. Loopback may only follow
 * from loopback (the smokes' fixture server), never from a remote address. An absent final URL is a
 * stub transport that cannot report one, and is not second-guessed.
 */
export function redirectRefusal(requested: string, final: string | undefined): string | undefined {
  if (final === undefined || final === '') {
    return undefined;
  }
  if (!isDownloadableUrl(final)) {
    return `Refused a redirect from ${hostOf(requested)} to an untrusted address (${schemeOf(final)}).`;
  }
  if (
    (isLoopbackUrl(requested) && isLoopbackUrl(final)) ||
    hostOf(requested).toLowerCase() === hostOf(final).toLowerCase()
  ) {
    return undefined;
  }
  return `Refused a redirect from ${hostOf(requested)} to ${hostOf(final)}`;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function schemeOf(url: string): string {
  try {
    return new URL(url).protocol.replace(/:$/, '');
  } catch {
    return 'not a URL';
  }
}

function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}
