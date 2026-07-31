// Bundles and runs the Phase 23 QA pass (task 23.5).
//
// Plain node, like smoke-phase21: the modules it drives — the installer, the
// config and info parsers, the elevated-move seam — only import `electron` as
// types, so esbuild externalises it and nothing needs an Electron runtime. The
// one thing that genuinely needs Windows is PowerShell, which the elevated
// section runs **unelevated** on purpose.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase23.cjs');

await build({
  entryPoints: ['scripts/smoke-phase23.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
