// Bundles and runs the sprint S3 "survive a real library" QA pass.
//
// Launches **Electron**, not node: the images go through `nativeImage`, which
// does not exist outside it.
//
// One check reads `dist/electron/main.js` to confirm the `UV_THREADPOOL_SIZE`
// banner is the bundle's first statement, so run `npm run build:electron`
// first; without it that check skips rather than fails.
import { build } from 'esbuild';
import electronPath from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-s3.cjs');

await build({
  entryPoints: ['scripts/smoke-s3.ts'],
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
