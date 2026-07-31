// Bundles and runs the Phase 24 QA pass (task 24.5).
//
// Plain node, like smoke-phase12, which it extends: the BIOS store, the hasher
// and the pure table all run outside Electron. It reads the real reference BIOS
// folder and copies it into throwaway libraries — the reference set itself is
// never written to.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase24.cjs');

await build({
  entryPoints: ['scripts/smoke-phase24.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
