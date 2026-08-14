// Bundles and runs the sprint S2 "stop losing data" QA pass.
//
// Plain node: every store it drives works outside Electron. Everything it
// writes goes into a temp directory that is removed at the end, except the
// cross-volume step, which needs a directory on the *other* volume and cleans
// up after itself. The one thing it reads outside that is this machine's own
// retroarch.cfg, and it only reads it.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-s2.cjs');

await build({
  entryPoints: ['scripts/smoke-s2.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
