// Runs the smoke suites.
//
// `electron/**` has no spec files and cannot have any — `tsconfig.spec.json`
// includes only `src/**/*.spec.ts`, which is the boundary that keeps the pure
// logic testable and the Electron layer thin. What covers `electron/**` is
// these scripts, and until this existed nothing ran them as a set: each had to
// be remembered and invoked by name, so the most maintained test asset in the
// repo was also the easiest to forget.
//
// Two sets, because they need different runtimes:
//
//   npm run smoke            every suite that runs under plain node
//   npm run smoke:electron   the three that need `nativeImage` / an app instance
//
// Each wrapper already tracks its own failures and exits non-zero, and each
// self-skips what it cannot reach (no Syncthing daemon, no RetroArch install),
// so a machine missing those still passes.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

/** These need an Electron runtime; everything else runs under node. */
const ELECTRON_ONLY = new Set([
  'smoke-phase20.mjs',
  'smoke-phase22.mjs',
  'smoke-phase26.mjs',
  'smoke-s3.mjs',
  // Creates a real (offscreen) BrowserWindow and loads the built renderer
  // through the real CSP — there is no way to ask that question without one.
  'smoke-s6.mjs',
]);

const wantElectron = process.argv.includes('--electron');
const here = path.resolve('scripts');

const all = readdirSync(here)
  .filter((name) => name.startsWith('smoke-') && name.endsWith('.mjs'))
  .sort(byPhaseThenName);

const chosen = all.filter((name) => ELECTRON_ONLY.has(name) === wantElectron);
if (chosen.length === 0) {
  console.error('No smoke suites matched.');
  process.exit(1);
}

console.log(
  `Running ${chosen.length} smoke suite${chosen.length === 1 ? '' : 's'} ` +
    `(${wantElectron ? 'Electron runtime' : 'plain node'}).\n`,
);

const failed = [];
let skippedCount = 0;
for (const name of chosen) {
  process.stdout.write(`${name.padEnd(24)} `);
  try {
    const output = execFileSync(process.execPath, [path.join(here, name)], { stdio: 'pipe' });
    const skipped = String(output).startsWith('SKIP: ');
    skippedCount += skipped ? 1 : 0;
    console.log(skipped ? 'SKIP' : 'PASS');
  } catch (cause) {
    console.log('FAIL');
    failed.push({ name, output: `${cause.stdout ?? ''}${cause.stderr ?? ''}` });
  }
}

if (failed.length > 0) {
  for (const { name, output } of failed) {
    console.error(`\n${'='.repeat(70)}\n${name}\n${'='.repeat(70)}`);
    // Only the failing lines and the tail — a whole passing suite's output is
    // noise around the two lines that matter.
    const lines = String(output).split('\n');
    const marked = lines.filter((line) => line.includes('✗'));
    console.error([...marked, ...lines.slice(-60)].join('\n'));
  }
  console.error(`\n${failed.length} of ${chosen.length} suites FAILED.`);
  process.exit(1);
}

console.log(
  `\n${chosen.length - skippedCount} suites passed` +
    `${skippedCount === 0 ? '' : `, ${skippedCount} skipped`}.`,
);

/** `smoke-phase8` before `smoke-phase11`, and the sprint suites last. */
function byPhaseThenName(a, b) {
  const phase = (name) => {
    const match = /^smoke-phase(\d+)\.mjs$/.exec(name);
    return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
  };
  return phase(a) - phase(b) || a.localeCompare(b);
}
