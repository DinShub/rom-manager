/**
 * Sprint S6 — the check S5 could not make.
 *
 * S5 shipped a Content-Security-Policy and closed the card with an explicit
 * "not verified in a running window". A CSP is the one defence whose failure is
 * invisible to every test that does not run a browser: too loose and nothing
 * complains, too tight and the app quietly loses a stylesheet, an image or a
 * fetch, with the only evidence in a console nobody is reading.
 *
 * So this runs it. Under **Electron**, with an offscreen `BrowserWindow` (no
 * window appears), it serves the app's **real built** `index.html` through the
 * **real** policy — imported from `src/shared/app/content-security-policy.ts`,
 * the same module `main.ts` installs, so the policy under test and the policy
 * shipped cannot drift — and fails on any CSP violation Chromium reports.
 *
 * What it caught on the first run is in the card: Angular's critical-CSS
 * inliner emits
 *
 *     <link rel="stylesheet" href="styles-*.css" media="print"
 *           onload="this.media='all'">
 *
 * and that `onload` is an inline script. Under `script-src 'self'` it never
 * runs, so the stylesheet stays `media="print"` and the packaged app renders
 * with only the inlined critical CSS — every component style missing.
 *
 * Requires `npm run build:renderer`; without a built renderer the checks skip
 * rather than fail, the same way the other smokes handle a missing dependency.
 */
import { app, BrowserWindow, session } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { contentSecurityPolicy, parseCsp } from '../src/shared/app/content-security-policy';
import { MEDIA_SCHEME } from '../src/shared/media/media-url';

let failures = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function skip(label: string, why: string): void {
  console.log(`  — ${label} (skipped: ${why})`);
}

const RENDERER_INDEX = path.resolve('dist/rom-manager/browser/index.html');

/** A console line Chromium emits for a blocked resource. */
interface Violation {
  readonly level: string;
  readonly message: string;
}

const CSP_MARKERS = [
  'Content Security Policy',
  'Refused to load',
  'Refused to execute',
  'Refused to apply',
  'Refused to connect',
];

function isCspViolation(message: string): boolean {
  return CSP_MARKERS.some((marker) => message.includes(marker));
}

async function loadUnderPolicy(policy: string): Promise<{
  violations: Violation[];
  /** Whether the deferred main stylesheet actually became active. */
  stylesheetActive: boolean;
  /** How many stylesheets the document ended up with. */
  styleSheetCount: number;
  bodyBackground: string;
}> {
  const partition = `s6-csp-${Math.abs(hash(policy))}`;
  const testSession = session.fromPartition(partition);
  testSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy],
      },
    });
  });

  const window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: {
      session: testSession,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  const violations: Violation[] = [];
  window.webContents.on('console-message', (event) => {
    const message = typeof event === 'object' && 'message' in event ? String(event.message) : '';
    const level = typeof event === 'object' && 'level' in event ? String(event.level) : 'info';
    if (isCspViolation(message)) {
      violations.push({ level, message });
    }
  });

  await window.loadFile(RENDERER_INDEX);
  // The app boots asynchronously; give the module script a moment to run and
  // the deferred stylesheet a moment to flip. Short, but not zero — a race here
  // would report a false pass.
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  const probe = (await window.webContents.executeJavaScript(`
    (() => {
      const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
      const main = links.find((link) => link.getAttribute('href')?.includes('styles-'));
      return {
        stylesheetActive: main === undefined ? false : main.media !== 'print',
        styleSheetCount: document.styleSheets.length,
        bodyBackground: getComputedStyle(document.body).backgroundColor,
      };
    })()
  `)) as { stylesheetActive: boolean; styleSheetCount: number; bodyBackground: string };

  window.destroy();
  return { violations, ...probe };
}

function hash(value: string): number {
  let result = 0;
  for (let index = 0; index < value.length; index++) {
    result = (result * 31 + value.charCodeAt(index)) | 0;
  }
  return result;
}

async function main(): Promise<void> {
  console.log('\n1. The policy itself');
  const production = contentSecurityPolicy({ mediaScheme: MEDIA_SCHEME });
  const development = contentSecurityPolicy({ mediaScheme: MEDIA_SCHEME, development: true });
  const directives = parseCsp(production);

  check(
    'production script-src grants neither unsafe-inline nor unsafe-eval',
    !directives.get('script-src')?.includes(`'unsafe-inline'`) &&
      !directives.get('script-src')?.includes(`'unsafe-eval'`),
    directives.get('script-src')?.join(' ') ?? '(absent)',
  );
  check(
    "development's extra grants do not leak into a packaged build",
    development.includes(`'unsafe-eval'`) && !production.includes(`'unsafe-eval'`),
  );
  check(
    'the media scheme is granted to img-src and media-src',
    directives.get('img-src')?.includes(`${MEDIA_SCHEME}:`) === true &&
      directives.get('media-src')?.includes(`${MEDIA_SCHEME}:`) === true,
  );
  check(
    'object-src, frame-src and form-action are all none',
    [`object-src`, `frame-src`, `form-action`].every(
      (name) => directives.get(name)?.[0] === `'none'`,
    ),
  );

  console.log('\n2. The built renderer under that policy (offscreen, real window)');
  if (!existsSync(RENDERER_INDEX)) {
    skip('load the real index.html', 'no built renderer — run `npm run build:renderer`');
    console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — sprint S6 smoke`);
    if (failures > 0) {
      process.exitCode = 1;
    }
    return;
  }

  // The static half of the same question: an inline handler in the built HTML
  // is a violation waiting to happen, and naming it is more useful than the
  // console line it produces.
  const html = readFileSync(RENDERER_INDEX, 'utf8');
  const inlineHandlers = [...html.matchAll(/\son[a-z]+\s*=\s*"/gi)].map((match) => match[0].trim());
  check(
    'the built index.html carries no inline event handlers',
    inlineHandlers.length === 0,
    inlineHandlers.length === 0 ? '' : `found ${inlineHandlers.join(', ')}`,
  );

  const result = await loadUnderPolicy(production);
  check(
    'no CSP violation is reported while the app loads',
    result.violations.length === 0,
    result.violations
      .slice(0, 3)
      .map((violation) => violation.message.split('\n')[0])
      .join(' | '),
  );
  check(
    'the main stylesheet is actually applied, not left at media="print"',
    result.stylesheetActive,
    `${result.styleSheetCount} stylesheets, body background ${result.bodyBackground}`,
  );
  check(
    'the dark theme reached the body (styles really loaded)',
    result.bodyBackground !== 'rgba(0, 0, 0, 0)' && result.bodyBackground !== '',
    result.bodyBackground,
  );

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — sprint S6 smoke`);
  if (failures > 0) {
    process.exitCode = 1;
  }
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (cause) {
    console.error(cause);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
