// Bundles and runs the Phase 14 ROM-import QA pass (§8.5, task 14.8).
//
// Drives the real ImportStore / archive-reader / zip-extract against a throwaway
// temp library, exercising the paths that are fully self-contained: bare files,
// `.zip` archives (the in-process zlib path), disc-set grouping, archive-native
// verbatim copies, CRC-duplicate and name-collision handling, a bulk folder
// import, the zip-slip guard, and the "never modify the source" rule. `.7z`/`.rar`
// need the bundled 7-Zip console (§8.5.2) and stay the manual residue, like Phase
// 13's real launch. Nothing is downloaded and no `electron` runtime is needed —
// esbuild externalises it (the imported modules only use it as types).

import { createWriteStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { ImportStore } from '../electron/library/import-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { SettingsStore } from '../electron/settings-store';
import { ZipWriter } from '../electron/zip/zip-writer';
import type { LibraryDiff } from '../src/shared/library/diff';
import { findGame, mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { crc32Hex } from '../src/shared/zip/crc32';
import { scanLibrary } from '../src/shared/library/scanner';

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

/** Builds a real `.zip` with one or more entries, via the project's ZipWriter. */
async function buildZip(
  zipPath: string,
  entries: { name: string; bytes: Buffer }[],
): Promise<void> {
  const out = createWriteStream(zipPath);
  const writer = new ZipWriter(out);
  for (const entry of entries) {
    await writer.addFile(
      entry.name,
      Readable.from(entry.bytes),
      entry.bytes.length,
      1_700_000_000_000,
      {
        signal: new AbortController().signal,
      },
    );
  }
  await writer.finish();
  out.end();
  await once(out, 'close');
}

function bytes(seed: string, size = 4096): Buffer {
  const head = Buffer.from(seed);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), head[0] ?? 0x20)]);
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p14-'));
  const root = path.join(work, 'lib');
  const roms = path.join(root, 'Roms');
  const src = path.join(work, 'src');
  await mkdir(src, { recursive: true });

  // A library that already has gba, snes and mame (archive-native) systems, each
  // seeded with one ROM so the fallback system table lists them (§2.4).
  for (const [system, name] of [
    ['gba', 'Seed (USA).gba'],
    ['snes', 'Seed (USA).sfc'],
    ['mame', 'seed.zip'],
  ] as const) {
    await mkdir(path.join(roms, system), { recursive: true });
    await writeFile(path.join(roms, system, name), bytes(`seed-${system}`));
  }

  const userData = path.join(work, 'userData');
  await mkdir(userData, { recursive: true });
  const settings = new SettingsStore(userData, noopLogger);
  const indexes = new IndexStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });

  let patches = 0;
  const onPatched = (_root: string, _diff: LibraryDiff): void => {
    patches++;
  };
  const store = new ImportStore(nodeLibraryFs, indexes, settings, noopLogger, onPatched);

  const current = (): LibraryIndex => {
    const index = indexes.current(root);
    if (index === undefined) {
      throw new Error('no index');
    }
    return index;
  };
  const gameAt = (system: string, romName: string) =>
    findGame(current(), system, path.join(roms, system, romName));

  // ── A. A bare ROM file (§8.5.1) ───────────────────────────────────────────
  console.log('bare ROM import:');
  const bareSource = path.join(src, 'Advance Wars (USA).gba');
  await writeFile(bareSource, bytes('advance-wars', 8192));
  const barePlan = await store.plan({ rootPath: root, paths: [bareSource] });
  check(
    'plan resolves a .gba to gba, ready',
    barePlan.summary.ready === 1 && barePlan.items[0]?.system === 'gba',
  );
  const bareResult = await store.import({ rootPath: root, paths: [bareSource] });
  check('imports one game', bareResult.added === 1, `systems: ${bareResult.systems.join(', ')}`);
  const bareGame = gameAt('gba', 'Advance Wars (USA).gba');
  check('the game is indexed under gba, unscraped', bareGame?.scrapeState === 'unscraped');
  check('the source file is copied, not moved', existsSync(bareSource));
  check('the index was patched (library:patched)', patches >= 1);

  // ── B. A .zip of a SNES ROM — in-process zlib path (§8.5.2) ────────────────
  console.log('\n.zip import (in-process zlib):');
  const smwBytes = bytes('super-mario-world', 16384);
  const smwZip = path.join(src, 'smw.zip');
  await buildZip(smwZip, [{ name: 'Super Mario World (USA).sfc', bytes: smwBytes }]);
  const smwResult = await store.import({ rootPath: root, paths: [smwZip] });
  check('extracts and imports the inner ROM', smwResult.added === 1);
  const smw = gameAt('snes', 'Super Mario World (USA).sfc');
  check('inner ROM placed under its own name', smw !== undefined);
  check(
    'the CRC from the archive directory is stored (§7.9)',
    smw?.hashes?.crc32 === crc32Hex(smwBytes),
    smw?.hashes?.crc32 ?? '(none)',
  );

  // ── C. A .cue + .bin disc set kept together (§8.5.3) ───────────────────────
  console.log('\ndisc set (.cue + .bin kept together):');
  const ff7Zip = path.join(src, 'ff7.zip');
  await buildZip(ff7Zip, [
    { name: 'Final Fantasy VII (USA).cue', bytes: bytes('ff7-cue', 200) },
    { name: 'Final Fantasy VII (USA).bin', bytes: bytes('ff7-bin', 24000) },
  ]);
  // A .cue is ambiguous, so the user picks the system — here psx, which is new.
  const ff7Plan = await store.plan({
    rootPath: root,
    paths: [ff7Zip],
    overrides: [{ path: ff7Zip, system: 'psx' }],
  });
  check(
    'the set is one game, not two',
    ff7Plan.items.length === 1 && ff7Plan.items[0]?.files.length === 2,
  );
  const ff7Result = await store.import({
    rootPath: root,
    paths: [ff7Zip],
    overrides: [{ path: ff7Zip, system: 'psx' }],
  });
  check(
    'imports the set into a new psx system',
    ff7Result.added === 1 && ff7Result.systems.includes('psx'),
  );
  check(
    'both cue and bin land in Roms/psx',
    existsSync(path.join(roms, 'psx', 'Final Fantasy VII (USA).cue')) &&
      existsSync(path.join(roms, 'psx', 'Final Fantasy VII (USA).bin')),
  );
  check(
    'the new psx system is in the index',
    current().systems.some((s) => s.key === 'psx'),
  );
  check('the disc set is a single indexed game', (current().games['psx'] ?? []).length === 1);

  // ── D. Archive-native system copied verbatim (§8.5.2) ──────────────────────
  console.log('\narchive-native (mame) verbatim copy:');
  const sf2Zip = path.join(src, 'sf2.zip');
  await buildZip(sf2Zip, [
    { name: 'sf2.01', bytes: bytes('sf2-01', 500) },
    { name: 'sf2.02', bytes: bytes('sf2-02', 500) },
  ]);
  const sf2Result = await store.import({
    rootPath: root,
    paths: [sf2Zip],
    overrides: [{ path: sf2Zip, system: 'mame' }],
  });
  check('imports the archive as one mame game', sf2Result.added === 1);
  const copiedZip = path.join(roms, 'mame', 'sf2.zip');
  check('the whole .zip is copied verbatim', existsSync(copiedZip));
  check(
    'the copied archive is byte-identical to the source',
    existsSync(copiedZip) && (await readFile(copiedZip)).equals(await readFile(sf2Zip)),
  );

  // ── E. CRC duplicate skipped under a different name (§8.5.4) ───────────────
  console.log('\nre-import — CRC duplicate:');
  const dupZip = path.join(src, 'smw-rebrand.zip');
  await buildZip(dupZip, [{ name: 'SMW Rebrand.sfc', bytes: smwBytes }]); // same bytes as B
  const dupPlan = await store.plan({ rootPath: root, paths: [dupZip] });
  check('same bytes, different name → duplicate', dupPlan.summary.duplicates === 1);
  const dupResult = await store.import({ rootPath: root, paths: [dupZip] });
  check(
    'a duplicate re-import adds nothing',
    dupResult.added === 0 && dupResult.skippedDuplicate === 1,
  );

  // ── F. Name collision — skip, then rename (§8.5.4) ─────────────────────────
  console.log('\nre-import — name collision:');
  const clashZip = path.join(src, 'smw-v2.zip');
  await buildZip(clashZip, [
    { name: 'Super Mario World (USA).sfc', bytes: bytes('smw-v2', 16384) },
  ]); // same name, new bytes
  const skipResult = await store.import({ rootPath: root, paths: [clashZip] });
  check(
    'a name clash is skipped by default',
    skipResult.added === 0 && skipResult.skippedCollision === 1,
  );
  const renameResult = await store.import({
    rootPath: root,
    paths: [clashZip],
    defaultCollision: 'rename',
  });
  check('rename mode imports as “(2)”', renameResult.added === 1);
  check(
    'the renamed file exists',
    existsSync(path.join(roms, 'snes', 'Super Mario World (USA) (2).sfc')),
  );

  // ── G. Zip-slip guard (§8.5.2 phase 4) ─────────────────────────────────────
  console.log('\nzip-slip guard:');
  const evilZip = path.join(src, 'evil.zip');
  await buildZip(evilZip, [{ name: '../escape.gba', bytes: bytes('evil') }]);
  const evilPlan = await store.plan({ rootPath: root, paths: [evilZip] });
  check(
    'an escaping archive is refused',
    evilPlan.summary.failed === 1 && evilPlan.items[0]?.status === 'failed',
  );
  check('nothing was written outside Roms', !existsSync(path.join(work, 'escape.gba')));

  // ── H. Bulk folder import, index filled live (§8.5.5) ──────────────────────
  console.log('\nbulk folder import:');
  const bulk = path.join(src, 'bulk');
  await mkdir(bulk, { recursive: true });
  for (let i = 1; i <= 12; i++) {
    await writeFile(path.join(bulk, `Kirby ${i} (USA).gba`), bytes(`kirby-${i}`, 2048));
  }
  const bulkBefore = (current().games['gba'] ?? []).length;
  const bulkResult = await store.import({ rootPath: root, paths: [bulk] });
  check('a folder of 12 ROMs all import', bulkResult.added === 12);
  check(
    'each landed in the gba grid (index grew by 12)',
    (current().games['gba'] ?? []).length === bulkBefore + 12,
  );

  // ── I. Cancellation stops a run mid-way ────────────────────────────────────
  console.log('\ncancellation:');
  const cancelDir = path.join(src, 'cancel');
  await mkdir(cancelDir, { recursive: true });
  for (let i = 1; i <= 8; i++) {
    await writeFile(path.join(cancelDir, `Zelda ${i} (USA).gba`), bytes(`zelda-${i}`, 2048));
  }
  const controller = new AbortController();
  controller.abort(); // aborted before it starts — nothing should import
  let cancelled = false;
  try {
    await store.import({ rootPath: root, paths: [cancelDir] }, { signal: controller.signal });
  } catch {
    cancelled = true;
  }
  check('a pre-aborted import throws and imports nothing', cancelled);
  check(
    'no Zelda game was added',
    (current().games['gba'] ?? []).every((g) => !g.basename.startsWith('Zelda')),
  );

  console.log(
    `\n${failures === 0 ? '✓ all Phase 14 checks passed' : `✗ ${failures} check(s) failed`}`,
  );
  console.log(`  (${patches} index patches broadcast; work dir ${work})`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((cause) => {
  console.error('smoke-phase14 crashed:', cause);
  process.exit(1);
});
