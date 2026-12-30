// Stages the bundled 7-Zip console (`7z.exe` + `7z.dll`) into `resources/7-Zip/`.
//
// The app spawns these binaries to read `.7z`/`.rar` imports (§8.5.2) and to unpack
// RetroArch's `.7z` build (§11.2), so they end up inside the shipped artifact via
// electron-builder `extraResources`. Which build ends up there must not be an accident:
// before this script, CI copied whatever 7-Zip happened to be on the `windows-latest`
// runner image, so the release was unreproducible, the executable was injected with no
// integrity check, and the LGPL/unRAR obligations could not be discharged because the
// shipped version was unknown.
//
// So: the version, the download URL and three SHA-256 hashes are pinned in
// `resources/7-Zip/7zip.lock.json`, and nothing is copied unless the bytes match.
//
// Extraction uses Windows' own `msiexec /a` (an administrative install, which only
// unpacks — no registry writes, no elevation), deliberately *not* an existing 7-Zip:
// bootstrapping the pinned 7-Zip with an unpinned one would put the same unverified
// binary back in the chain. The only tool involved ships with Windows.
//
// Usage:
//   node scripts/fetch-7zip.mjs           # no-op when the staged files already match
//   node scripts/fetch-7zip.mjs --force   # re-download and re-verify regardless
//   node scripts/fetch-7zip.mjs --check   # verify only; exit 1 if staging is wrong

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const stageDir = join(repoRoot, 'resources', '7-Zip');
const lockPath = join(stageDir, '7zip.lock.json');

const force = process.argv.includes('--force');
const checkOnly = process.argv.includes('--check');

/** The files kept from the extracted MSI, and where each lands in `resources/7-Zip/`. */
const KEEP = [
  { from: '7z.exe', to: '7z.exe', hashed: true },
  { from: '7z.dll', to: '7z.dll', hashed: true },
  // Shipped beside the binaries so the LGPL/unRAR terms travel with what they cover.
  { from: 'License.txt', to: '7-Zip-License.txt', hashed: false },
];

function fail(message) {
  console.error(`[fetch-7zip] ${message}`);
  process.exit(1);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** True when every kept file is present and every hashed one matches the lock. */
function staged(lock) {
  return KEEP.every(({ to, hashed }) => {
    const path = join(stageDir, to);
    if (!existsSync(path)) return false;
    return !hashed || sha256(path) === lock.sha256[to];
  });
}

/** Every file named `name` anywhere under `dir` — the MSI's internal layout is its own business. */
function findAll(dir, name, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) findAll(path, name, found);
    else if (entry.name.toLowerCase() === name.toLowerCase()) found.push(path);
  }
  return found;
}

const lock = JSON.parse(readFileSync(lockPath, 'utf8'));

if (!force && staged(lock)) {
  console.log(
    `[fetch-7zip] 7-Zip ${lock.version} already staged and verified in resources/7-Zip/.`,
  );
  process.exit(0);
}

if (checkOnly) {
  fail(
    `resources/7-Zip/ does not hold the pinned 7-Zip ${lock.version}. Run \`npm run fetch:7zip\`.`,
  );
}

if (process.platform !== 'win32') {
  fail(
    `Staging needs Windows (msiexec) — this is ${process.platform}. The packaged app is Windows-only.`,
  );
}

const work = mkdtempSync(join(tmpdir(), 'rm-7zip-'));
try {
  // 1. Download the pinned MSI.
  const msiName = basename(new URL(lock.url).pathname);
  const msiPath = join(work, msiName);
  console.log(`[fetch-7zip] Downloading ${lock.url}`);
  const response = await fetch(lock.url, { redirect: 'follow' });
  if (!response.ok) fail(`Download failed: HTTP ${response.status} ${response.statusText}`);
  writeFileSync(msiPath, Buffer.from(await response.arrayBuffer()));
  console.log(`[fetch-7zip] Downloaded ${statSync(msiPath).size} bytes`);

  // 2. Refuse to go further unless the bytes are the ones that were reviewed.
  const msiHash = sha256(msiPath);
  if (msiHash !== lock.sha256.msi) {
    fail(
      `SHA-256 mismatch for ${msiName}.\n  expected ${lock.sha256.msi}\n  actual   ${msiHash}\n` +
        `Refusing to stage. Either the download was corrupted or the pinned release changed — ` +
        `verify the new file by hand before touching 7zip.lock.json.`,
    );
  }
  console.log(`[fetch-7zip] SHA-256 verified: ${msiHash}`);

  // 3. Administrative install — unpacks the MSI, writes nothing to the system.
  const extractDir = join(work, 'x');
  mkdirSync(extractDir, { recursive: true });
  // `windowsVerbatimArguments` because msiexec wants TARGETDIR="path", not "TARGETDIR=path",
  // which is exactly what Node's own quoting would produce for a path containing spaces.
  const msi = spawnSync('msiexec.exe', ['/a', `"${msiPath}"`, '/qn', `TARGETDIR="${extractDir}"`], {
    windowsVerbatimArguments: true,
    stdio: 'inherit',
  });
  if (msi.status !== 0) fail(`msiexec /a failed with exit code ${msi.status}.`);

  // 4. Verify what came out, then stage it.
  mkdirSync(stageDir, { recursive: true });
  for (const { from, to, hashed } of KEEP) {
    const matches = findAll(extractDir, from);
    if (matches.length !== 1) {
      fail(`Expected exactly one ${from} in the extracted MSI, found ${matches.length}.`);
    }
    const source = matches[0];
    if (hashed) {
      const actual = sha256(source);
      if (actual !== lock.sha256[to]) {
        fail(`SHA-256 mismatch for ${to}.\n  expected ${lock.sha256[to]}\n  actual   ${actual}`);
      }
    }
    copyFileSync(source, join(stageDir, to));
    console.log(`[fetch-7zip] Staged ${to}${hashed ? ' (hash verified)' : ''}`);
  }

  console.log(`[fetch-7zip] 7-Zip ${lock.version} staged in resources/7-Zip/.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
