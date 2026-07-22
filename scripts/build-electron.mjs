// Builds the Electron main process and preload script.
//
// Both are bundled to single CommonJS files so the preload can run with
// `sandbox: true` (a sandboxed preload cannot `require` relative files).
// Type-checking is a separate `tsc --noEmit` pass; esbuild only transpiles.

import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');
const dev = process.argv.includes('--dev');

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  sourcemap: dev ? 'inline' : true,
  minify: !dev,
  logLevel: 'info',
};

const targets = [
  { entryPoints: ['electron/main.ts'], outfile: 'dist/electron/main.js' },
  { entryPoints: ['electron/preload.ts'], outfile: 'dist/electron/preload.js' },
];

if (watch) {
  const contexts = await Promise.all(targets.map((target) => context({ ...common, ...target })));
  await Promise.all(contexts.map((context) => context.watch()));
} else {
  await Promise.all(targets.map((target) => build({ ...common, ...target })));
}
