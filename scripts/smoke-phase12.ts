/**
 * Phase 12.9 — BIOS management QA against the real reference `BIOS/` folder.
 *
 * The one path the renderer's vitest cannot reach: real MD5 hashing of the real
 * BIOS images through the real `BiosStore`, and the import/fix/delete writes
 * against a real filesystem. It is non-destructive to the reference library —
 * the real files are *copied* into a throwaway temp library, and every mutation
 * happens only there.
 *
 * What it exercises, mapping to SPEC/TASKS:
 *   1. Scan + identify (§10.3–§10.5, task 12.3) — every real file MD5'd and
 *      resolved: the 11 reference files come back `present`.
 *   2. Coverage (§10.4, task 12.5) — Sega CD group satisfied by any region, the
 *      Dreamcast pair reported 1-of-2 (missing `dc_flash.bin`), GB/GBC/GBA
 *      optional, exactly one unsatisfied system.
 *   3. Name/hash divergence (§10.4) — a misnamed copy recognised, a byte-flipped
 *      copy flagged `bad`.
 *   4. The write actions (§10.6, task 12.6) — import under the canonical name
 *      (refused for an unknown hash), fix a misnamed file, delete an unknown one.
 *   5. Hash cache (§5.5, task 12.3) — an unchanged rescan re-hashes nothing.
 *
 * Bundled and run by `scripts/smoke-phase12.mjs`.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BiosStore } from '../electron/bios/bios-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { SettingsStore } from '../electron/settings-store';
import { deriveBiosCoverage, unsatisfiedBiosSystemCount } from '../src/shared/bios/bios-coverage';
import { identifyInventory } from '../src/shared/bios/bios-inventory';
import type { BiosInventory } from '../src/shared/bios/bios-inventory';
import { mergeScan } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';

const ROOT = process.env['ROM_LIBRARY_ROOT'] ?? 'D:\\Emulators Stuff';
const REAL_BIOS = process.env['ROM_BIOS_PATH'] ?? path.join(ROOT, 'BIOS');

const noopLogger: any = {
  child: () => noopLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  log: () => {},
  filePath: '',
};

let failures = 0;
function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  \u2713 ${label}${detail ? ` \u2014 ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  \u2717 ${label}${detail ? ` \u2014 ${detail}` : ''}`);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function coverage(inventory: BiosInventory | undefined, system: string) {
  const found = deriveBiosCoverage(inventory).find((entry) => entry.system === system);
  if (found === undefined) {
    throw new Error(`no coverage for ${system}`);
  }
  return found;
}

async function main(): Promise<void> {
  if (!(await exists(REAL_BIOS))) {
    // Only a path someone asked for is an error; a machine without the reference
    // files (CI) skips, like the suites that find no Syncthing or RetroArch.
    const asked = process.env['ROM_BIOS_PATH'] !== undefined;
    console.log(
      `${asked ? '' : 'SKIP: '}Reference BIOS folder not found at ${REAL_BIOS}. Set ROM_BIOS_PATH to override.`,
    );
    process.exitCode = asked ? 1 : 0;
    return;
  }
  const realFiles = readdirSync(REAL_BIOS, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  console.log(`Reference BIOS folder: ${REAL_BIOS} (${realFiles.length} files)\n`);

  // A throwaway library: an empty Roms/ so a scan produces a valid index, and a
  // BIOS/ folder seeded with copies of the real images so every mutation below
  // stays off the reference library.
  const root = await mkdtemp(path.join(tmpdir(), 'rommgr-p12-root-'));
  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p12-ud-'));
  const biosDir = path.join(root, 'BIOS');
  await mkdir(path.join(root, 'Roms'), { recursive: true });
  await mkdir(biosDir, { recursive: true });
  for (const name of realFiles) {
    await copyFile(path.join(REAL_BIOS, name), path.join(biosDir, name));
  }

  const indexes = new IndexStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });

  const settings = new SettingsStore(userData, noopLogger);
  const patches: string[] = [];
  const bios = new BiosStore(nodeLibraryFs, indexes, settings, noopLogger, (rootPath) =>
    patches.push(rootPath),
  );

  // ── 1. Scan + identify (§10.3–§10.5) ──────────────────────────────────────
  console.log('scan + identify:');
  const scanned = await bios.scan({ rootPath: root });
  const inv = scanned.inventory;
  const identified = identifyInventory(inv);
  const present = identified.filter((file) => file.state === 'present');
  console.log(
    `  ${inv.files.length} files \u00b7 ${scanned.summary.hashed} hashed \u00b7 ` +
      `${present.length} present, ${scanned.summary.misnamed} misnamed, ` +
      `${scanned.summary.bad} bad, ${scanned.summary.unknown} unknown`,
  );
  check(
    'every reference file is recognised as present',
    present.length === realFiles.length,
    `${present.length}/${realFiles.length}`,
  );
  check('the scan patched the index', patches.length >= 1);

  // ── 2. Coverage (§10.4) ───────────────────────────────────────────────────
  console.log('\ncoverage:');
  check('PlayStation satisfied (a region group)', coverage(inv, 'psx').satisfied);
  check('PlayStation 2 satisfied', coverage(inv, 'ps2').satisfied);
  check('Sega CD satisfied by its region set', coverage(inv, 'segacd').satisfied);
  const dc = coverage(inv, 'dreamcast');
  check(
    'Dreamcast reported 1-of-2 — dc_flash.bin missing',
    !dc.satisfied && dc.missingRequired.map((r) => r.filename).join(',') === 'dc_flash.bin',
    dc.missingRequired.map((r) => r.filename).join(',') || 'none',
  );
  for (const sys of ['gb', 'gbc', 'gba']) {
    check(`${sys} treated as optional`, coverage(inv, sys).satisfied);
  }
  check(
    'exactly one system unsatisfied (Dreamcast)',
    unsatisfiedBiosSystemCount(deriveBiosCoverage(inv)) === 1,
    `${unsatisfiedBiosSystemCount(deriveBiosCoverage(inv))}`,
  );

  // ── 3. Name/hash divergence (§10.4) ───────────────────────────────────────
  console.log('\nname/hash divergence:');
  // A misnamed copy of the PlayStation BIOS.
  await copyFile(path.join(biosDir, 'scph5501.bin'), path.join(biosDir, 'playstation.bin'));
  // A byte-flipped copy under a real requirement name (scph5500.bin), so it is
  // recognised as that BIOS gone wrong.
  const good = await readFile(path.join(biosDir, 'scph5501.bin'));
  const flipped = Buffer.from(good);
  flipped[0] = flipped[0]! ^ 0xff;
  await writeFile(path.join(biosDir, 'scph5500.bin'), flipped);
  // An unrelated file the table cannot know.
  await writeFile(path.join(biosDir, 'notes.txt'), 'not a bios');

  const withOddities = (await bios.scan({ rootPath: root })).inventory;
  const oddId = identifyInventory(withOddities);
  check(
    'a misnamed image is recognised, not called unknown',
    oddId.some((f) => f.name === 'playstation.bin' && f.state === 'misnamed'),
  );
  check(
    'a byte-flipped image under a real name is flagged bad',
    oddId.some((f) => f.name === 'scph5500.bin' && f.state === 'bad'),
  );
  check(
    'an unrelated file is surfaced as unknown',
    oddId.some((f) => f.name === 'notes.txt' && f.state === 'unknown'),
  );

  // ── 4. Write actions (§10.6) ──────────────────────────────────────────────
  console.log('\nwrite actions:');
  // Import: a real image lands under its canonical name. Remove gba_bios with raw
  // fs first — the store deliberately refuses to delete a *recognised* file
  // (checked below) — so the import is a genuine add.
  await rm(path.join(biosDir, 'gba_bios.bin'), { force: true });
  const imported = await bios.import({
    rootPath: root,
    sourcePath: path.join(REAL_BIOS, 'gba_bios.bin'),
  });
  check(
    'import places a recognised file under its canonical name',
    imported.requirement.filename === 'gba_bios.bin' &&
      (await exists(path.join(biosDir, 'gba_bios.bin'))),
  );

  // Import refuses an unknown hash.
  check(
    'import refuses a file matching no known hash',
    await refuses(() =>
      bios.import({ rootPath: root, sourcePath: path.join(biosDir, 'notes.txt') }),
    ),
  );

  // Fix name: make a misnamed image whose canonical name is absent, then fix it.
  await rm(path.join(biosDir, 'scph5501.bin'), { force: true });
  await rm(path.join(biosDir, 'scph5500.bin'), { force: true });
  await bios.scan({ rootPath: root }); // refresh the inventory so fix-name can find it
  const fixed = await bios.fixName({ rootPath: root, path: path.join(biosDir, 'playstation.bin') });
  check(
    'fix-name places a correctly-named copy, keeping the original',
    (await exists(path.join(biosDir, 'scph5501.bin'))) &&
      (await exists(path.join(biosDir, 'playstation.bin'))),
    path.basename(fixed.path),
  );
  check('PlayStation is satisfied again after the fix', coverage(fixed.inventory, 'psx').satisfied);

  // Delete an unknown file, and refuse to delete a recognised one.
  await bios.delete({ rootPath: root, path: path.join(biosDir, 'notes.txt') });
  check('delete removes an unknown file', !(await exists(path.join(biosDir, 'notes.txt'))));
  check(
    'delete is refused for a recognised BIOS',
    await refuses(() => bios.delete({ rootPath: root, path: path.join(biosDir, 'scph5501.bin') })),
  );

  // ── 5. Hash cache (§5.5) ──────────────────────────────────────────────────
  console.log('\nhash cache:');
  await bios.scan({ rootPath: root }); // settle any freshly-written file into the cache
  const again = (await bios.scan({ rootPath: root })).summary;
  check(
    'an unchanged rescan re-hashes nothing (all reused)',
    again.hashed === 0 && again.reused > 0,
    `hashed ${again.hashed}, reused ${again.reused}`,
  );

  await rm(root, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true });

  console.log('');
  if (failures === 0) {
    console.log('Phase 12.9 BIOS QA: all checks passed.');
  } else {
    console.error(`Phase 12.9 BIOS QA: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

async function refuses(operation: () => Promise<unknown>): Promise<boolean> {
  try {
    await operation();
    return false;
  } catch {
    return true;
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
