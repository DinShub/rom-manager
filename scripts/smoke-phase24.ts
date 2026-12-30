/**
 * Phase 24 — BIOS provenance and per-system subfolders (task 24.5).
 *
 * Phase 12 proved the flat `BIOS/` folder against the real reference images.
 * This re-runs that ground truth and then does the thing §22.6 actually asks
 * for: **the same set, arranged into `BIOS/<system>/` subfolders, must produce
 * identical coverage.** If a folder can change what a BIOS *is*, the content-is-
 * identity promise (§10.3) was never true.
 *
 * It also drives what a script can see of 24.1's safeguard (every shipped row is
 * `verified`, so today's `bad` verdicts are unchanged) and of 24.3's write rules
 * — *fix name* landing beside the file it fixed rather than relocating it, and a
 * duplicate across both layouts being reported rather than resolved.
 *
 * Non-destructive: the real images are copied into a throwaway library and every
 * mutation happens there. Bundled and run by `scripts/smoke-phase24.mjs`.
 */
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BiosStore } from '../electron/bios/bios-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { SettingsStore } from '../electron/settings-store';
import { deriveBiosCoverage, unsatisfiedBiosSystemCount } from '../src/shared/bios/bios-coverage';
import { duplicateBiosFiles, identifyInventory } from '../src/shared/bios/bios-inventory';
import type { BiosInventory } from '../src/shared/bios/bios-inventory';
import { BIOS_TABLE, biosRequirementByHash } from '../src/shared/bios/bios-table';
import { planBiosFiles } from '../src/shared/library/export-plan';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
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
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** Coverage as a comparable string: system → satisfied, in a stable order. */
function coverageShape(inventory: BiosInventory | undefined): string {
  return deriveBiosCoverage(inventory)
    .map((entry) => `${entry.system}:${entry.satisfied ? 'ok' : 'gap'}:${entry.entries.length}`)
    .sort()
    .join(' | ');
}

/** A throwaway library with a BIOS folder laid out by the caller. */
async function makeLibrary(
  label: string,
  place: (biosDir: string) => Promise<void>,
): Promise<{ root: string; bios: BiosStore; indexes: IndexStore; biosDir: string }> {
  const root = await mkdtemp(path.join(tmpdir(), `rommgr-p24-${label}-`));
  const userData = await mkdtemp(path.join(tmpdir(), `rommgr-p24-${label}-ud-`));
  const biosDir = path.join(root, 'BIOS');
  await mkdir(path.join(root, 'Roms'), { recursive: true });
  await mkdir(biosDir, { recursive: true });
  await place(biosDir);

  const indexes = new IndexStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });
  const settings = new SettingsStore(userData, noopLogger);
  const bios = new BiosStore(nodeLibraryFs, indexes, settings, noopLogger, () => {});
  return { root, bios, indexes, biosDir };
}

/** Which system a real image belongs to, per the table — the subfolder to use. */
async function systemOf(file: string): Promise<string | undefined> {
  const { createHash } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(file);
  const md5 = createHash('md5').update(bytes).digest('hex');
  return biosRequirementByHash(md5, bytes.length)?.system;
}

async function main(): Promise<void> {
  if (!existsSync(REAL_BIOS)) {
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
  console.log(
    `Phase 24 — BIOS breadth safeguards\n\nReference BIOS folder: ${REAL_BIOS} (${realFiles.length} files)`,
  );

  // ── 1. Provenance (24.1) ──────────────────────────────────────────────────
  console.log('\nprovenance (§22.5, task 24.1):');
  check(
    'every shipped row says where it came from, and today all are verified',
    BIOS_TABLE.every((entry) => entry.provenance === 'verified'),
    `${BIOS_TABLE.length} rows`,
  );

  // ── 2. The flat folder, as Phase 12 left it ───────────────────────────────
  console.log('\nflat layout (§10.2) — Phase 12’s ground truth:');
  const flat = await makeLibrary('flat', async (dir) => {
    for (const name of realFiles) {
      await copyFile(path.join(REAL_BIOS, name), path.join(dir, name));
    }
  });
  const flatScan = await flat.bios.scan({ rootPath: flat.root });
  const flatIdentified = identifyInventory(flatScan.inventory);
  const flatPresent = flatIdentified.filter((file) => file.state === 'present');
  check(
    'every real image is recognised by content',
    flatPresent.length === realFiles.length,
    `${flatPresent.length}/${realFiles.length} present`,
  );
  const flatShape = coverageShape(flatScan.inventory);
  console.log(
    `  · coverage: ${unsatisfiedBiosSystemCount(deriveBiosCoverage(flatScan.inventory))} unsatisfied`,
  );

  // ── 3. The same set, in per-system subfolders (24.3) ──────────────────────
  console.log('\nsubfolder layout (§22.6, task 24.3) — the same images, one level down:');
  const placed = new Map<string, string>();
  const nested = await makeLibrary('nested', async (dir) => {
    for (const name of realFiles) {
      const source = path.join(REAL_BIOS, name);
      const system = (await systemOf(source)) ?? 'unknown';
      await mkdir(path.join(dir, system), { recursive: true });
      await copyFile(source, path.join(dir, system, name));
      placed.set(name, system);
    }
  });
  const nestedScan = await nested.bios.scan({ rootPath: nested.root });
  check(
    'the scan finds every file one level down',
    nestedScan.inventory.files.length === realFiles.length,
    `${nestedScan.inventory.files.length} files in ${new Set(placed.values()).size} folders`,
  );
  check(
    'each is recognised exactly as it was when flat',
    identifyInventory(nestedScan.inventory).filter((file) => file.state === 'present').length ===
      flatPresent.length,
  );
  check(
    'and coverage is identical — a folder cannot change what a BIOS is',
    coverageShape(nestedScan.inventory) === flatShape,
    coverageShape(nestedScan.inventory) === flatShape ? 'byte-for-byte the same shape' : 'DIFFERS',
  );
  check(
    'the inventory records where each file really sits',
    nestedScan.inventory.files.every((file) => path.dirname(file.path) !== nestedScan.biosPath),
  );

  // ── 4. Both layouts at once: a duplicate to report, not resolve ───────────
  console.log('\nboth layouts at once (§22.6 — warn, never filter):');
  const sample = realFiles[0]!;
  const both = await makeLibrary('both', async (dir) => {
    const source = path.join(REAL_BIOS, sample);
    const system = (await systemOf(source)) ?? 'unknown';
    await copyFile(source, path.join(dir, sample));
    await mkdir(path.join(dir, system), { recursive: true });
    await copyFile(source, path.join(dir, system, sample));
  });
  const bothScan = await both.bios.scan({ rootPath: both.root });
  const duplicates = duplicateBiosFiles(identifyInventory(bothScan.inventory));
  check('the same image in both places is one duplicate', duplicates.length === 1, sample);
  check('reported with both paths', duplicates[0]?.paths.length === 2);
  check(
    'and both files are still on disk — nothing was resolved for the user',
    bothScan.inventory.files.length === 2 &&
      bothScan.inventory.files.every((file) => existsSync(file.path)),
  );
  check(
    'coverage counts it once, not twice',
    coverageShape(bothScan.inventory) ===
      coverageShape({
        ...bothScan.inventory,
        files: [bothScan.inventory.files[0]!],
      }),
  );

  // ── 5. Fix name writes beside the file, not into the root (24.3) ──────────
  console.log('\nfix name stays where the file lives (§22.6):');
  const misnamedSource = flatPresent[0]!;
  const canonical = misnamedSource.requirement!.filename;
  const system = misnamedSource.requirement!.system;
  const fixing = await makeLibrary('fix', async (dir) => {
    await mkdir(path.join(dir, system), { recursive: true });
    await copyFile(misnamedSource.file.path, path.join(dir, system, 'wrong-name.bin'));
  });
  await fixing.bios.scan({ rootPath: fixing.root });
  const fixed = await fixing.bios.fixName({
    rootPath: fixing.root,
    path: path.join(fixing.biosDir, system, 'wrong-name.bin'),
  });
  check(
    'the corrected copy lands in the same subfolder',
    fixed.path === path.join(fixing.biosDir, system, canonical),
    fixed.path,
  );
  check('and not in the BIOS root', !existsSync(path.join(fixing.biosDir, canonical)));
  check(
    'the original is kept (copy-and-keep, §10.6)',
    existsSync(path.join(fixing.biosDir, system, 'wrong-name.bin')),
  );

  // ── 6. Export still emits a flat folder (24.4) ────────────────────────────
  console.log('\nexport stays flat (§10.6, task 24.4):');
  const index = nested.indexes.current(nested.root) as LibraryIndex;
  const exported = planBiosFiles(index, new Set<string>(), true, { includeBios: true });
  check(
    'every exported BIOS path is BIOS/<name>, one level, no system folder',
    exported.length > 0 && exported.every((file) => /^BIOS\/[^/]+$/.test(file.path)),
    `${exported.length} files, e.g. ${exported[0]?.path}`,
  );
  check(
    'even though every source file came out of a subfolder',
    exported.every((file) => path.dirname(file.from) !== nestedScan.biosPath),
  );

  for (const dir of [flat.root, nested.root, both.root, fixing.root]) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  console.log(
    failures === 0 ? '\nPhase 24 BIOS QA: all checks passed.' : `\n${failures} check(s) FAILED.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((cause) => {
  console.error('smoke-phase24 crashed:', cause);
  process.exit(1);
});
