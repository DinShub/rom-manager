// Bundles and runs the Phase 26 muOS-polish QA pass (task 26.4).
//
// Launches **Electron** rather than node, because the downscale half runs
// through `nativeImage` — the same decode/resize/re-encode the exporter uses,
// which is what keeps §18's zero-image-dependency rule true.
import { build } from 'esbuild';
import electronPath from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase26.cjs');

await build({
  entryPoints: ['scripts/smoke-phase26.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
  define: { __dirname: JSON.stringify(path.resolve('scripts')) },
});

execFileSync(electronPath, [outfile], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
});
