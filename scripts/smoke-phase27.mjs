// Bundles and runs the Phase 27 save-sync QA pass (task 27.10).
//
// Plain node: the locator, the client and every pure module run outside
// Electron. It reads whatever Syncthing is installed on this machine and — apart
// from asking the daemon to rescan a folder it already has — writes nothing to
// it. On a machine with no Syncthing the daemon checks skip and the run still
// passes, because *not installed* is a normal answer (§23.1).
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase27.cjs');

await build({
  entryPoints: ['scripts/smoke-phase27.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
