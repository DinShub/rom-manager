// Builds the Electron main process and preload script.
//
// Both are bundled to single CommonJS files so the preload can run with
// `sandbox: true` (a sandboxed preload cannot `require` relative files).
// Type-checking is a separate `tsc --noEmit` pass; esbuild only transpiles.

import { readFileSync } from 'node:fs';

import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');
const dev = process.argv.includes('--dev');

/**
 * The ScreenScraper *developer* key (§7.1) is the application author's secret, not
 * something a user types in — so it is injected into the bundle at build time and
 * never committed. It comes from `SCREENSCRAPER_DEVID`/`SCREENSCRAPER_DEVPASSWORD`
 * (CI), falling back to a gitignored `screenscraper.dev.json` for local builds. A
 * build with neither simply ships without a key, and the scraper stays disabled.
 */
function readDevKey() {
  let devid = process.env.SCREENSCRAPER_DEVID ?? '';
  let devpassword = process.env.SCREENSCRAPER_DEVPASSWORD ?? '';
  if (devid === '' || devpassword === '') {
    try {
      const local = JSON.parse(
        readFileSync(new URL('../screenscraper.dev.json', import.meta.url), 'utf8'),
      );
      devid = devid || (typeof local.devid === 'string' ? local.devid : '');
      devpassword = devpassword || (typeof local.devpassword === 'string' ? local.devpassword : '');
    } catch {
      // No local key file — a keyless build, which is fine.
    }
  }
  return { devid, devpassword };
}

const devKey = readDevKey();
console.log(
  devKey.devid !== '' && devKey.devpassword !== ''
    ? '[build-electron] ScreenScraper developer key embedded.'
    : '[build-electron] No ScreenScraper developer key found — scraper will be disabled in this build.',
);

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  // External maps are kept for crash triage of a packaged build, but they must never
  // ride along inside it: `main.js.map` alone was 2.17 MB of a 3.70 MB asar (59%), and
  // it carries `sourcesContent` for all 287 sources. `!dist/electron/**/*.map` in
  // package.json's `build.files` is what keeps them out — the two go together.
  sourcemap: dev ? 'inline' : true,
  minify: !dev,
  logLevel: 'info',
  // Replaced with string literals at bundle time; read by electron/scrape/dev-key.ts.
  define: {
    __SS_DEVID__: JSON.stringify(devKey.devid),
    __SS_DEVPASSWORD__: JSON.stringify(devKey.devpassword),
  },
};

/**
 * The first statement in the main bundle, before any module body runs.
 *
 * libuv sizes its thread pool the first time anything uses it and ignores
 * `UV_THREADPOOL_SIZE` from then on, so this has to beat every import — and a
 * top-level statement in `electron/main.ts` does not, because esbuild runs each
 * bundled module's body before the entry point's. A banner does.
 *
 * The default is 4, while this app's heaviest work is exactly what that pool
 * serves: a scan walks tens of thousands of directory entries, and hashing
 * streams whole ROMs off disk four files at a time (§7.2). `??=` so an
 * environment that already pinned a value keeps it.
 */
const threadPoolBanner = `process.env.UV_THREADPOOL_SIZE ??= '16';`;

const targets = [
  {
    entryPoints: ['electron/main.ts'],
    outfile: 'dist/electron/main.js',
    banner: { js: threadPoolBanner },
  },
  { entryPoints: ['electron/preload.ts'], outfile: 'dist/electron/preload.js' },
];

if (watch) {
  const contexts = await Promise.all(targets.map((target) => context({ ...common, ...target })));
  await Promise.all(contexts.map((context) => context.watch()));
} else {
  await Promise.all(targets.map((target) => build({ ...common, ...target })));
}
