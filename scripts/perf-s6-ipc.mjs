// Bundles and runs the S6 index-over-IPC measurement.
//
// Same shape as perf-phase10.mjs: esbuild transpiles the entry (types stripped,
// so no separate type-check) and externalises `electron`, which the bundled
// modules only import as types.
//
// Scale is configurable; pass args straight through, e.g.
//   node scripts/perf-s6-ipc.mjs --roms=8000 --systems=5
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'perf-s6-ipc.cjs');

await build({
  entryPoints: ['scripts/perf-s6-ipc.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit' });
