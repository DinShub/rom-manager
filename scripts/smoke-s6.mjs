// Bundles and runs the sprint S6 "finish the tail" QA pass.
//
// Launches **Electron**, not node: it creates a real (offscreen) BrowserWindow
// and serves the built renderer through the real Content-Security-Policy, which
// is the only way to find out whether a directive is too tight.
//
// Needs `npm run build:renderer` for the second half; without it those checks
// skip rather than fail.
import { build } from 'esbuild';
import electronPath from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-s6.cjs');

await build({
  entryPoints: ['scripts/smoke-s6.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(electronPath, [outfile], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
});
