// Bundles and runs the Phase 8 real-filesystem smoke test.
//
// The smoke entry imports the main-process ROM file store and drives it against
// a temp library on the real disk. esbuild transpiles (types are stripped, so no
// separate type-check is needed) and externalises `electron` — which the bundled
// modules only ever import as types, never at runtime.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase8.cjs');

await build({
  entryPoints: ['scripts/smoke-phase8.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
