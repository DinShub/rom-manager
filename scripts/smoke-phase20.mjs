// Bundles and runs the Phase 20.13 auto-update QA pass.
//
// Unlike the other smoke runners this one launches **Electron**, not node:
// `electron-updater` reads `app.isPackaged`, `app.getPath('userData')` and the
// Electron net stack, so there is no honest way to drive the real chain from a
// bare node process. `electron` stays external (the Electron runtime provides it)
// and everything else — our updater, the settings store, electron-updater itself
// — is bundled, which also proves esbuild can bundle electron-updater at all
// (§20.12's first checklist item).
import { build } from 'esbuild';
import electronPath from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const outDir = path.join(process.env.CLAUDE_JOB_DIR ?? '.', 'tmp');
mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'smoke-phase20.cjs');

await build({
  entryPoints: ['scripts/smoke-phase20.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
  // `__dirname` in the entry must still resolve to `scripts/`, since the checks
  // read package.json and the release workflow relative to it.
  define: { __dirname: JSON.stringify(path.resolve('scripts')) },
});

execFileSync(electronPath, [outfile], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
});
