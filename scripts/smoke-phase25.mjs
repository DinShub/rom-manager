// Bundles and runs the Phase 25 QA pass (task 25.6).
//
// Plain node: the gamelist store, the play-history store and the pure
// collections module all run outside Electron. It copies the smallest real
// gamelist into a throwaway library — the real one is only ever read.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase25.cjs');

await build({
  entryPoints: ['scripts/smoke-phase25.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
