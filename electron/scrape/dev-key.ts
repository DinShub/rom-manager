/**
 * The application's ScreenScraper **developer** key (§7.1, task 7.2).
 *
 * `devid`/`devpassword` identify ROM Manager itself to ScreenScraper — they are
 * the app author's secret, not a user credential, so they are **injected at build
 * time** (esbuild `define`, from `scripts/build-electron.mjs`) rather than typed
 * into a settings form or committed to the repo. The end user supplies only their
 * own member account, which is optional and merely raises their quota.
 *
 * The two `__SS_*__` identifiers are replaced with string literals when the main
 * process is bundled. `typeof` guards the case where the bundle was built without
 * the `define` (or the key was absent): `typeof` on an undeclared name is safe and
 * yields `'undefined'`, so a keyless build reports no key and disables the scraper
 * rather than crashing.
 */

declare const __SS_DEVID__: string;
declare const __SS_DEVPASSWORD__: string;

export const EMBEDDED_DEV_ID: string = typeof __SS_DEVID__ === 'string' ? __SS_DEVID__ : '';
export const EMBEDDED_DEV_PASSWORD: string =
  typeof __SS_DEVPASSWORD__ === 'string' ? __SS_DEVPASSWORD__ : '';

/** True when this build carries a developer key — the gate on scraping at all (§7.3). */
export function hasEmbeddedDevKey(): boolean {
  return EMBEDDED_DEV_ID !== '' && EMBEDDED_DEV_PASSWORD !== '';
}
