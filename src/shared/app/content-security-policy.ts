/**
 * The renderer's Content-Security-Policy (S5 security card), as a value.
 *
 * Pure and here rather than inline in `main.ts` for one reason: a policy that a
 * test writes its own copy of is not the policy the app ships. The smoke that
 * loads the real built `index.html` under this policy imports *this*, so the
 * thing being verified and the thing being served cannot drift apart.
 *
 * A CSP is the rare defence whose failure mode is invisible to every test that
 * does not run a browser: too loose and nothing complains, too tight and the app
 * quietly loses a stylesheet. `scripts/smoke-s6.ts` runs it for real.
 */

export interface CspOptions {
  /** The custom scheme media is served over — `img-src`/`media-src` need it. */
  readonly mediaScheme: string;
  /**
   * Development loads from the Angular dev server over http and needs a live
   * websocket for HMR, plus `'unsafe-eval'` for the dev build's source maps.
   * None of that is granted to a packaged build.
   */
  readonly development?: boolean;
}

/**
 * `script-src` deliberately does **not** carry `'unsafe-inline'`, which is the
 * whole point of having a policy — and it is why the Angular build must not
 * emit inline event handlers. It does today unless `inlineCritical` is off:
 * the critical-CSS inliner rewrites the stylesheet link as
 * `<link media="print" onload="this.media='all'">`, and that `onload` is an
 * inline script. Under this policy it never runs, so the app renders with only
 * the inlined critical CSS and never applies `styles-*.css` — a blank-looking
 * app with no error anywhere except the console.
 *
 * The fix is `"inlineCritical": false` in `angular.json`, not `'unsafe-hashes'`
 * here: a desktop app loading from `file://` has no network round-trip for
 * critical CSS to save, so the optimisation buys nothing and costs the policy.
 */
export function contentSecurityPolicy({ mediaScheme, development = false }: CspOptions): string {
  return [
    `default-src 'self'`,
    `script-src 'self'${development ? " 'unsafe-eval'" : ''}`,
    // Angular writes component styles into <style> elements at runtime, so
    // inline styles cannot be refused without refusing the framework.
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob: ${mediaScheme}:`,
    `media-src 'self' ${mediaScheme}:`,
    `font-src 'self' data:`,
    // The renderer makes no network calls of its own: ScreenScraper, Syncthing
    // and the update feed are all reached from the main process over IPC. So
    // `https:` — any host on the internet — was a grant nothing used, and the
    // one place a later injection would have reached out from.
    `connect-src 'self' ${mediaScheme}:${development ? ' ws: http://localhost:4200' : ''}`,
    `object-src 'none'`,
    `frame-src 'none'`,
    `base-uri 'self'`,
    `form-action 'none'`,
  ].join('; ');
}

/** The directives, split for assertions that care about one of them. */
export function parseCsp(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const name = tokens.shift();
    if (name !== undefined) {
      directives.set(name.toLowerCase(), tokens);
    }
  }
  return directives;
}
