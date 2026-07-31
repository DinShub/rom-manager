// Bundles and runs the Phase 22.7 metered-connection QA pass.
//
// Launches **Electron** rather than node, for the same reason `smoke-phase20`
// does: half the pass drives the real `electron-updater` chain, which reads
// `app.isPackaged` and the Electron net stack. The other half — a real
// `powershell.exe` spawn and the ways it can fail — would run under bare node,
// but there is no sense in two runners for one phase.
import { build } from 'esbuild';
import electronPath from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase22.cjs');

await build({
  entryPoints: ['scripts/smoke-phase22.ts'],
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
