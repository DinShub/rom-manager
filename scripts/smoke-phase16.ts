/**
 * Real-filesystem smoke test for Phase 16 (§18 — export to muOS).
 *
 * The unit tests drive the pure `planMuosExport`; this drives the export *engine*
 * against a temp library on the real disk, so the paths vitest cannot reach are
 * exercised: the muOS tree laid on a real filesystem, the **exact-case media
 * rename** verified by reading the actual directory entry back, the `name/*.json`
 * **merge that reads the destination file** (a name typed "on the device" must
 * survive), the **collision** the planner reports when two systems share a folder,
 * the favourites **FNV hash** in each `.cfg` name, BIOS routed to `MUOS/bios/`, and
 * a zip of the same tree inflating byte-for-byte.
 *
 * Bundled and run by `scripts/smoke-phase16.mjs`.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { runExport } from '../electron/library/exporter';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import type { ExportTarget } from '../src/shared/library/export-plan';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
import { fnv1a32Hex, planMuosExport } from '../src/shared/muos/muos-plan';
import type { MuosExportOptions } from '../src/shared/muos/muos-plan';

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
function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}`);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    return false;
  }
}

/** True only when the directory holds a file with exactly this name (case included). */
async function hasExactEntry(dir: string, name: string): Promise<boolean> {
  try {
    return (await readdir(dir)).includes(name);
  } catch {
    return false;
  }
}

const GBA_GAMELIST = [
  '<?xml version="1.0"?>',
  '<gameList>',
  '\t<game>',
  '\t\t<path>./Golden Sun (USA, Europe).gba</path>',
  '\t\t<name>Golden Sun</name>',
  '\t\t<desc>Isaac &amp; his friends set out.</desc>',
  '\t\t<favorite>true</favorite>',
  '\t</game>',
  '\t<game>',
  '\t\t<path>./Advance Wars (USA).gba</path>',
  '\t\t<name>Advance Wars</name>',
  '\t</game>',
  '</gameList>',
  '',
].join('\r\n');

function systeminfo(key: string, full: string, exts: string): string {
  return `System name:\n${key}\n\nFull system name:\n${full}\n\nSupported file extensions:\n${exts}\n\nPlatform (for scraping):\n${key}\n`;
}

async function buildLibrary(root: string): Promise<void> {
  const write = async (rel: string, contents: string): Promise<void> => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  };
  // gba — the artwork/text/name/favourites surface.
  await write('Roms/gba/systeminfo.txt', systeminfo('gba', 'Nintendo Game Boy Advance', '.gba'));
  await write('Roms/gba/Golden Sun (USA, Europe).gba', 'ROM-GOLDEN-SUN');
  await write('Roms/gba/Advance Wars (USA).gba', 'ROM-ADVANCE-WARS');
  await write('gamelists/gba/gamelist.xml', GBA_GAMELIST);
  await write('Data/gba/covers/Golden Sun (USA, Europe).png', 'COVER-GOLDEN-SUN');
  // A lower-cased titlescreen — the preview set falls back to it; muOS matches
  // case-sensitively, so the export must rename it to the ROM's exact case.
  await write('Data/gba/titlescreens/golden sun (usa, europe).png', 'TITLE-GOLDEN-SUN');
  await write('Data/gba/videos/Golden Sun (USA, Europe).mp4', 'VIDEO-GOLDEN-SUN');
  await write('Data/gba/covers/Advance Wars (USA).png', 'COVER-ADVANCE-WARS');

  // mame + fbneo — both hold the same basename, so ROMS/arcade collides.
  await write('Roms/mame/systeminfo.txt', systeminfo('mame', 'Arcade (MAME)', '.zip'));
  await write('Roms/mame/Street Fighter.zip', 'ROM-SF-MAME');
  await write('Roms/fbneo/systeminfo.txt', systeminfo('fbneo', 'Arcade (FinalBurn)', '.zip'));
  await write('Roms/fbneo/Street Fighter.zip', 'ROM-SF-FBNEO');

  // weirdsystem — muOS has no core for it; exported as a plain folder anyway.
  await write('Roms/weirdsystem/Mystery Game.bin', 'ROM-MYSTERY');

  // A BIOS, so the MUOS/bios routing is exercised end to end.
  await write('BIOS/scph5501.bin', 'BIOS-PSX-US');
  await write('Roms/psx/systeminfo.txt', systeminfo('psx', 'Sony PlayStation', '.chd'));
  await write('Roms/psx/Some Game (USA).chd', 'ROM-PSX');
}

/** A synthetic BIOS inventory whose stored MD5 identifies as the US PS1 BIOS. */
function biosInventory(root: string) {
  return {
    biosPath: `${root}/BIOS`,
    scannedAt: '2026-07-23T12:00:00.000Z',
    files: [
      {
        path: path.join(root, 'BIOS/scph5501.bin'),
        size: 524288,
        mtimeMs: 1,
        md5: '490f666e1afb15b7362b406ed1cea246',
      },
    ],
  };
}

async function loadIndex(root: string, userData: string): Promise<IndexStore> {
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  const index: LibraryIndex = {
    ...mergeScan(undefined, scan, { revision: 'r1' }),
    bios: biosInventory(root),
  };
  const indexes = new IndexStore(userData, noopLogger);
  await indexes.save(index, { durationMs: 0 });
  return indexes;
}

function planFor(indexes: IndexStore, root: string, options: MuosExportOptions) {
  return planMuosExport(indexes.current(root) as LibraryIndex, { kind: 'library' }, options);
}

function runFor(
  indexes: IndexStore,
  root: string,
  target: ExportTarget,
  overwrite: boolean,
  options: MuosExportOptions,
  signal: AbortSignal,
) {
  const plan = planFor(indexes, root, options);
  return runExport(nodeLibraryFs, noopLogger, {
    rootPath: root,
    plan,
    target,
    overwrite,
    gamelistLocation: { mode: 'gamelists' },
    signal,
    onProgress: () => {},
  });
}

// Zip helpers — the outside view of the archive.
interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  offset: number;
}
function readCentralDirectory(buffer: Buffer): ZipEntry[] {
  let eocd = buffer.length - 22;
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('no EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const offset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries.push({ name, method, compressedSize, offset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
function extractEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const nameLength = buffer.readUInt16LE(entry.offset + 26);
  const extraLength = buffer.readUInt16LE(entry.offset + 28);
  const start = entry.offset + 30 + nameLength + extraLength;
  const compressed = buffer.subarray(start, start + entry.compressedSize);
  return entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
}

const GBA_CAT = 'MUOS/info/catalogue/Nintendo Game Boy Advance';

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rommgr-p16-'));
  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p16-ud-'));
  const out = await mkdtemp(path.join(tmpdir(), 'rommgr-p16-out-'));
  console.log(`temp library: ${root}`);

  await buildLibrary(root);
  const indexes = await loadIndex(root, userData);
  const live = new AbortController();

  const options: MuosExportOptions = {
    artwork: ['box', 'preview', 'video'],
    descriptions: true,
    displayNames: true,
    favourites: true,
    sdSlot: 'sd1',
    includeBios: true,
  };

  // ── Folder export (the whole muOS tree) ────────────────────────────────────
  console.log('muOS folder export:');
  const folder = path.join(out, 'card');
  const summary = await runFor(
    indexes,
    root,
    { kind: 'folder', path: folder },
    false,
    options,
    live.signal,
  );

  check(
    'ROM lands under ROMS/<folder>',
    (await readFile(path.join(folder, 'ROMS/gba/Golden Sun (USA, Europe).gba'), 'utf8')) ===
      'ROM-GOLDEN-SUN',
  );
  check(
    'box art keyed by catalogue name, from covers',
    (await readFile(path.join(folder, `${GBA_CAT}/box/Golden Sun (USA, Europe).png`), 'utf8')) ===
      'COVER-GOLDEN-SUN',
  );

  // The join muOS matches case-sensitively: the on-disk source is lower-cased,
  // the exported file must carry the ROM's exact case.
  check(
    'preview renamed to the ROM exact case (from a lower-cased source)',
    await hasExactEntry(path.join(folder, `${GBA_CAT}/preview`), 'Golden Sun (USA, Europe).png'),
  );
  check(
    'the lower-cased source content travelled under the new name',
    (await readFile(
      path.join(folder, `${GBA_CAT}/preview/Golden Sun (USA, Europe).png`),
      'utf8',
    )) === 'TITLE-GOLDEN-SUN',
  );
  check(
    'mp4 video carried when chosen',
    await exists(path.join(folder, `${GBA_CAT}/video/Golden Sun (USA, Europe).mp4`)),
  );
  check(
    'description written verbatim to text/<basename>.txt',
    (await readFile(path.join(folder, `${GBA_CAT}/text/Golden Sun (USA, Europe).txt`), 'utf8')) ===
      'Isaac & his friends set out.',
  );

  const nameJson = JSON.parse(await readFile(path.join(folder, 'MUOS/info/name/gba.json'), 'utf8'));
  check(
    'name/<folder>.json keyed by lowercased basename → display name',
    nameJson['golden sun (usa, europe)'] === 'Golden Sun',
  );
  // Advance Wars' <name> ("Advance Wars") differs from its basename ("Advance Wars (USA)").
  check(
    'a game whose name differs from its basename is written',
    nameJson['advance wars (usa)'] === 'Advance Wars',
  );

  const folderJson = JSON.parse(
    await readFile(path.join(folder, 'MUOS/info/name/folder.json'), 'utf8'),
  );
  check(
    'folder.json maps the short folder to the full system name',
    folderJson['gba'] === 'Nintendo Game Boy Advance',
  );

  // Favourites collection — the FNV hash names the file (§18.5).
  const onDevice = '/mnt/mmc/ROMS/gba/Golden Sun (USA, Europe).gba';
  const hash = fnv1a32Hex(onDevice);
  const cfgPath = path.join(
    folder,
    `MUOS/info/collection/Favourites/Golden Sun (USA, Europe)-${hash}.cfg`,
  );
  check('favourite .cfg named by the FNV-1a hash of the on-device path', await exists(cfgPath));
  if (await exists(cfgPath)) {
    const body = await readFile(cfgPath, 'utf8');
    check('favourite .cfg body is path / folder / name', body === `${onDevice}\ngba\nGolden Sun`);
  }

  // Merge + collision: mame + fbneo → ROMS/arcade, one wins, plan reports it.
  const arcadeRoms = await readdir(path.join(folder, 'ROMS/arcade')).catch(() => []);
  check('mame + fbneo merged into one ROMS/arcade folder', arcadeRoms.length === 1);
  const plan = planFor(indexes, root, options);
  check(
    'the basename collision is reported in the preflight',
    (plan.muos?.collisions ?? []).some((c) => c.path === 'ROMS/arcade/Street Fighter.zip'),
  );
  const arcadeReport = plan.muos?.systems.find((s) => s.folder === 'arcade');
  check(
    'preflight shows arcade as a merge of mame + fbneo',
    (arcadeReport?.mergedFrom ?? []).length === 2,
  );

  // Unknown system exported as a plain folder, flagged.
  check(
    'unknown system exported as a plain ROMS/<key> folder',
    await exists(path.join(folder, 'ROMS/weirdsystem/Mystery Game.bin')),
  );
  check(
    'unknown system has no catalogue art',
    !(await exists(path.join(folder, 'MUOS/info/catalogue'))) ||
      !(await readdir(path.join(folder, 'MUOS/info/catalogue')).catch(() => [])).some((d) =>
        d.toLowerCase().includes('weird'),
      ),
  );
  check(
    'unknown system flagged unsupported in the preflight',
    plan.muos?.systems.find((s) => s.esdeKey === 'weirdsystem')?.supported === false,
  );

  // BIOS routed to MUOS/bios, not BIOS.
  check(
    'identified BIOS routed to MUOS/bios/',
    await exists(path.join(folder, 'MUOS/bios/scph5501.bin')),
  );
  check(
    'no ES-DE BIOS/ folder in a muOS export',
    !(await exists(path.join(folder, 'BIOS/scph5501.bin'))),
  );

  check(
    'summary counts files and documents written',
    summary.filesWritten > 0 && summary.documentsWritten > 0,
  );

  // ── JSON merge reads the destination (§18.4) ───────────────────────────────
  console.log('name/*.json merge (existing keys survive):');
  // A name the user "typed on the device", plus one that clashes with the export.
  await writeFile(
    path.join(folder, 'MUOS/info/name/gba.json'),
    JSON.stringify(
      { 'user typed (usa)': 'Hand Named', 'golden sun (usa, europe)': 'Kept By User' },
      null,
      2,
    ),
  );
  await runFor(indexes, root, { kind: 'folder', path: folder }, false, options, live.signal);
  const merged = JSON.parse(await readFile(path.join(folder, 'MUOS/info/name/gba.json'), 'utf8'));
  check(
    'a name only on the device survives the export',
    merged['user typed (usa)'] === 'Hand Named',
  );
  check(
    'an existing key is not clobbered without overwrite',
    merged['golden sun (usa, europe)'] === 'Kept By User',
  );

  console.log('name/*.json merge with overwrite:');
  await runFor(indexes, root, { kind: 'folder', path: folder }, true, options, live.signal);
  const overwritten = JSON.parse(
    await readFile(path.join(folder, 'MUOS/info/name/gba.json'), 'utf8'),
  );
  check(
    'overwrite lets the export win the shared key',
    overwritten['golden sun (usa, europe)'] === 'Golden Sun',
  );
  check(
    'overwrite still keeps a device-only key',
    overwritten['user typed (usa)'] === 'Hand Named',
  );

  // ── Zip export of the same tree ────────────────────────────────────────────
  console.log('muOS zip export:');
  const zipPath = path.join(out, 'muos.zip');
  const zipSummary = await runFor(
    indexes,
    root,
    { kind: 'zip', path: zipPath },
    false,
    options,
    live.signal,
  );
  check('archive written', await exists(zipPath));
  const buffer = await readFile(zipPath);
  const entries = readCentralDirectory(buffer);
  check(
    'archive holds every file plus documents',
    entries.length === zipSummary.filesWritten + zipSummary.documentsWritten,
  );
  const boxEntry = entries.find((e) => e.name === `${GBA_CAT}/box/Golden Sun (USA, Europe).png`);
  check('archive carries the catalogue box art at its forward-slash path', boxEntry !== undefined);
  if (boxEntry) {
    check(
      'archived box art inflates to the source bytes',
      extractEntry(buffer, boxEntry).toString('utf8') === 'COVER-GOLDEN-SUN',
    );
  }
  const textEntry = entries.find((e) => e.name === `${GBA_CAT}/text/Golden Sun (USA, Europe).txt`);
  check('archive carries the description text', textEntry !== undefined);

  // ── Cleanup ────────────────────────────────────────────────────────────────
  await rm(root, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true });
  await rm(out, { recursive: true, force: true });

  console.log('');
  if (failures === 0) {
    console.log('Phase 16 smoke test: all checks passed.');
  } else {
    console.error(`Phase 16 smoke test: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
