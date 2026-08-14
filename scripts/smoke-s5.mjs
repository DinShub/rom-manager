// Bundles and runs the sprint S5 "harden & cover" QA pass.
//
// Plain node. It reads `electron/ipc.ts` as text rather than importing it — the
// handler-completeness check needs the registrations, and importing that module
// would pull in `electron` itself.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-s5.cjs');

await build({
  entryPoints: ['scripts/smoke-s5.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

// Run from the repo root, so the `electron/ipc.ts` the check reads is this one.
execFileSync(process.execPath, [outfile], { stdio: 'inherit', cwd: process.cwd() });
