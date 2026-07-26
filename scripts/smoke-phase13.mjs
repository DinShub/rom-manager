// Bundles and runs the Phase 13.12 game-launching QA pass.
//
// Like the other smoke runners, esbuild transpiles the TS entry (stripping types,
// so no separate type-check is needed) and externalises `electron` — the bundled
// main-process modules only import it as types, never at runtime. The entry drives
// the real LaunchStore / installer / extractors / downloader against a throwaway
// temp library, downloading nothing from the internet.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase13.cjs');

await build({
  entryPoints: ['scripts/smoke-phase13.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

execFileSync(process.execPath, [outfile], { stdio: 'inherit' });
