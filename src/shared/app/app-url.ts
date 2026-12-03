/**
 * Whether a URL is the app itself (review 2026-12, defence in depth).
 *
 * Two gates ask it: `will-navigate`, which cancels a navigation away from the
 * bundle, and every IPC handler, which refuses a sender frame that is not the
 * app. Both used to accept *any* `file:` URL — and a page that loads keeps the
 * whole preload bridge, where `launch:configure` + `launch:play` is "run any
 * exe". Nothing in the app can reach such a page today (`navigateOnDragDrop` is
 * off by default), which is why this is a tightening and not a fix.
 *
 * **Why a folder and not one file.** The renderer is loaded from
 * `…/browser/index.html`, but Angular's router then rewrites the address with
 * `history.replaceState` — the `''` → `library` redirect leaves the frame at
 * `…/browser/library`, against `<base href="./">`. That is an in-page change
 * (no `will-navigate`), but it *is* the URL an IPC sender frame reports, so
 * equality with `index.html` would refuse the app's own calls. What is accepted
 * is therefore the renderer bundle's own directory: the files the build ships,
 * and the router's paths beneath it. Never a sibling folder, never a parent.
 *
 * Pure and Node-free: the caller hands in `pathToFileURL(RENDERER_INDEX)` as a
 * string, and `URL` is the same parser on both sides of the comparison.
 */

export interface AppUrlOptions {
  /** `pathToFileURL(<renderer>/index.html)` — the packaged entry point. */
  readonly rendererIndexUrl: string;
  /** The Angular dev server, accepted **only** when this is set (development). */
  readonly devServerUrl?: string;
}

export function isAppUrl(url: string, options: AppUrlOptions): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol === 'file:') {
    const bundle = bundleDirectory(options.rendererIndexUrl);
    const candidate = filePathOf(parsed);
    return (
      bundle !== undefined &&
      candidate !== undefined &&
      (candidate === bundle || candidate.startsWith(`${bundle}/`))
    );
  }

  if (options.devServerUrl === undefined) {
    return false;
  }
  try {
    return parsed.origin === new URL(options.devServerUrl).origin;
  } catch {
    return false;
  }
}

/** The renderer's folder as a comparison key: `…/rom-manager/browser`. */
function bundleDirectory(rendererIndexUrl: string): string | undefined {
  let index: URL;
  try {
    index = new URL(rendererIndexUrl);
  } catch {
    return undefined;
  }
  if (index.protocol !== 'file:') {
    return undefined;
  }
  const file = filePathOf(index);
  if (file === undefined) {
    return undefined;
  }
  const slash = file.lastIndexOf('/');
  return slash <= 0 ? undefined : file.slice(0, slash);
}

/**
 * A `file:` URL's path as a comparison key — host, query and hash ignored,
 * percent-decoded, case folded (Windows is the target and its filesystem is
 * case-insensitive).
 *
 * `undefined` for anything that could make two keys agree about different files:
 * an encoded separator (`%2F`, `%5C`) that decodes into a new segment, a `..`
 * the parser did not resolve, a host (`file://server/share` is a UNC path, never
 * the bundle), or text that does not decode.
 */
function filePathOf(url: URL): string | undefined {
  if (url.host !== '') {
    return undefined;
  }
  const raw = url.pathname;
  if (/%2f|%5c/i.test(raw)) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (decoded.includes('\\') || decoded.split('/').some((segment) => segment === '..')) {
    return undefined;
  }
  return decoded.replace(/\/+$/, '').toLowerCase();
}
