// Bundles and runs the Syncthing tab's check against real daemons.
//
// Needs a Syncthing binary: set SYNCTHING_BIN, or have `syncthing` on the PATH.
// Without one it skips. It starts two daemons of its own in a temporary folder
// and never goes near the Syncthing already on this machine.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-syncthing-tab.cjs');

await build({
  entryPoints: ['scripts/smoke-syncthing-tab.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
