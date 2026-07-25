// Bundles and runs the Phase 10.7 performance pass.
//
// The perf entry imports the real main-process scan/index pipeline (scanLibrary
// on nodeLibraryFs, mergeScan, diffIndexes, IndexStore) and drives it against a
// synthetic library it generates on the real disk. esbuild transpiles (types are
// stripped, so no separate type-check is needed) and externalises `electron` —
// which the bundled modules only ever import as types, never at runtime.
//
// Scale is configurable; pass args straight through, e.g.
//   node scripts/perf-phase10.mjs --roms=1000 --systems=2
// or via env: P10_ROMS, P10_SYSTEMS, P10_MEDIA_FRACTION, P10_GAMELIST_FRACTION.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'perf-phase10.cjs');

await build({
  entryPoints: ['scripts/perf-phase10.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit' });
