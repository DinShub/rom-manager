/**
 * Real-filesystem smoke test for Phase 9 (§9 Export).
 *
 * The unit tests drive the pure planner and the ZIP record encoders; this drives
 * the export *engine* against a temp library on the real disk, so the one path
 * vitest cannot reach is exercised too: streaming a real deflate zip with data
 * descriptors, the atomic folder copy, skip-existing vs overwrite, the filtered
 * gamelist written to the export tree, and cancellation leaving nothing behind.
 *
 * The produced zip is validated two independent ways — parsed and inflated in
 * process (proving the central directory, offsets, CRCs and deflate streams are
 * self-consistent) and, when the OS ships `tar`, extracted by it and diffed
 * byte for byte (an outside witness that the archive is really a zip).
 *
 * Bundled and run by `scripts/smoke-phase9.mjs`.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { runExport } from '../electron/library/exporter';
import { IndexStore } from '../electron/library/index-store';
import { GamelistStore } from '../electron/library/gamelist-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { RomFileStore } from '../electron/library/rom-file-store';
import { openLibraryRoot } from '../electron/library/root';
import { planExport } from '../src/shared/library/export-plan';
import type { ExportScope, ExportTarget } from '../src/shared/library/export-plan';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
import { crc32 } from '../src/shared/zip/crc32';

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

const GAMELIST = [
  '<?xml version="1.0"?>',
  '<gameList>',
  '\t<alternativeEmulator>',
  '\t\t<label>RetroArch mGBA</label>',
  '\t</alternativeEmulator>',
  '\t<game>',
  '\t\t<path>./Golden Sun (USA, Europe).gba</path>',
  '\t\t<name>Golden Sun</name>',
  '\t\t<desc>Isaac &amp; his friends set out.</desc>',
  '\t\t<scrap-source>skraper</scrap-source>',
  '\t</game>',
  '\t<game>',
  '\t\t<path>./Advance Wars (USA).gba</path>',
  '\t\t<name>Advance Wars</name>',
  '\t</game>',
  '\t<game>',
  '\t\t<path>./Deleted Game (USA).gba</path>',
  '\t\t<name>Deleted Game</name>',
  '\t</game>',
  '</gameList>',
  '',
].join('\r\n');

function systeminfo(key: string, full: string, exts: string): string {
  return `System name:\n${key}\n\nFull system name:\n${full}\n\nSupported file extensions:\n${exts}\n\nPlatform (for scraping):\n${key}\n`;
}

interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  offset: number;
}

/** Parses a zip's central directory the way any reader would — the outside view. */
function readCentralDirectory(buffer: Buffer): ZipEntry[] {
  let eocd = buffer.length - 22;
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) {
    eocd--;
  }
  if (eocd < 0) {
    throw new Error('no end-of-central-directory record found');
  }
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);

  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`bad central directory header at ${cursor}`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const offset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries.push({ name, method, crc, compressedSize, offset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Extracts one entry's bytes from a zip buffer, inflating a deflate stream. */
function extractEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  if (buffer.readUInt32LE(entry.offset) !== 0x04034b50) {
    throw new Error(`bad local header for ${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(entry.offset + 26);
  const extraLength = buffer.readUInt16LE(entry.offset + 28);
  const dataStart = entry.offset + 30 + nameLength + extraLength;
  const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  return entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
}

async function buildLibrary(root: string): Promise<void> {
  const write = async (rel: string, contents: string | Uint8Array): Promise<void> => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  };
  await write(
    'Roms/gba/systeminfo.txt',
    systeminfo('gba', 'Nintendo Game Boy Advance', '.gba .zip'),
  );
  await write('Roms/gba/Golden Sun (USA, Europe).gba', 'ROM-GOLDEN-SUN');
  await write('Roms/gba/Advance Wars (USA).gba', 'ROM-ADVANCE-WARS');
  await write('Roms/gbc/systeminfo.txt', systeminfo('gbc', 'Nintendo Game Boy Color', '.gbc'));
  await write('Roms/gbc/Pokemon - Crystal (USA).gbc', 'ROM-CRYSTAL');
  await write('gamelists/gba/gamelist.xml', GAMELIST);
  await write('Data/gba/covers/Golden Sun (USA, Europe).png', 'COVER-GOLDEN-SUN');
  await write('Data/gba/videos/Golden Sun (USA, Europe).mp4', 'VIDEO-GOLDEN-SUN');
  await write('Data/gba/covers/Advance Wars (USA).png', 'COVER-ADVANCE-WARS');
  // An orphan: media + a gamelist entry with no ROM behind it.
  await write('Data/gba/covers/Deleted Game (USA).png', 'COVER-DELETED');
}

async function loadIndex(
  root: string,
  userData: string,
): Promise<{ index: LibraryIndex; indexes: IndexStore }> {
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  const index = mergeScan(undefined, scan, { revision: 'r1' });
  const indexes = new IndexStore(userData, noopLogger);
  await indexes.save(index, { durationMs: 0 });
  return { index, indexes };
}

function run(
  indexes: IndexStore,
  root: string,
  scope: ExportScope,
  target: ExportTarget,
  overwrite: boolean,
  signal: AbortSignal,
) {
  const plan = planExport(indexes.current(root) as LibraryIndex, scope);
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

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rommgr-p9-'));
  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p9-ud-'));
  const out = await mkdtemp(path.join(tmpdir(), 'rommgr-p9-out-'));
  console.log(`temp library: ${root}`);

  await buildLibrary(root);
  const { indexes } = await loadIndex(root, userData);
  const live = new AbortController();

  // ── Folder export, whole library (tasks 9.2–9.4) ──────────────────────────
  console.log('folder export (whole library):');
  const folder = path.join(out, 'device');
  const first = await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'folder', path: folder },
    false,
    live.signal,
  );
  check(
    'ROM copied to the ES-DE tree',
    (await readFile(path.join(folder, 'Roms/gba/Golden Sun (USA, Europe).gba'), 'utf8')) ===
      'ROM-GOLDEN-SUN',
  );
  check(
    'cover copied under ES-DE/downloaded_media/<system>/<type>',
    (await readFile(
      path.join(folder, 'ES-DE/downloaded_media/gba/covers/Golden Sun (USA, Europe).png'),
      'utf8',
    )) === 'COVER-GOLDEN-SUN',
  );
  check(
    'video copied',
    await exists(
      path.join(folder, 'ES-DE/downloaded_media/gba/videos/Golden Sun (USA, Europe).mp4'),
    ),
  );
  check(
    'a second system came along',
    await exists(path.join(folder, 'Roms/gbc/Pokemon - Crystal (USA).gbc')),
  );
  const exportedGamelist = await readFile(
    path.join(folder, 'ES-DE/gamelists/gba/gamelist.xml'),
    'utf8',
  );
  check(
    'filtered gamelist keeps the exported games',
    exportedGamelist.includes('Golden Sun') && exportedGamelist.includes('Advance Wars'),
  );
  check('filtered gamelist drops the orphan entry', !exportedGamelist.includes('Deleted Game'));
  check(
    'filtered gamelist preserves a foreign element',
    exportedGamelist.includes('<scrap-source>skraper</scrap-source>'),
  );
  check(
    'filtered gamelist preserves the alternativeEmulator',
    exportedGamelist.includes('<alternativeEmulator>'),
  );
  check(
    'summary counts files written, none skipped',
    first.filesWritten > 0 && first.filesSkipped === 0,
  );
  check('summary counts the gamelists written', first.documentsWritten === 2);
  check(
    'no orphan cover was exported',
    !(await exists(path.join(folder, 'ES-DE/downloaded_media/gba/covers/Deleted Game (USA).png'))),
  );

  // ── Skip-existing by default (task 9.6) ───────────────────────────────────
  console.log('folder export again (skip-existing):');
  const second = await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'folder', path: folder },
    false,
    live.signal,
  );
  check('nothing re-copied when files already exist', second.filesWritten === 0);
  check('every existing file counted as skipped', second.filesSkipped === first.filesWritten);

  // ── Overwrite on request (task 9.6) ───────────────────────────────────────
  console.log('folder export with overwrite:');
  const third = await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'folder', path: folder },
    true,
    live.signal,
  );
  check('overwrite re-copies every file', third.filesWritten === first.filesWritten);

  // ── Zip export, whole library (task 9.5) ──────────────────────────────────
  console.log('zip export (whole library):');
  const zipPath = path.join(out, 'library.zip');
  const zipResult = await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'zip', path: zipPath },
    false,
    live.signal,
  );
  check('archive written', await exists(zipPath));
  check('no .partial left behind', !(await exists(`${zipPath}.partial`)));

  const buffer = await readFile(zipPath);
  const entries = readCentralDirectory(buffer);
  check(
    'archive holds every file plus the gamelists',
    entries.length === zipResult.filesWritten + zipResult.documentsWritten,
  );

  const romEntry = entries.find((entry) => entry.name === 'Roms/gba/Golden Sun (USA, Europe).gba');
  check('archive uses ES-DE-relative forward-slash paths', romEntry !== undefined);
  if (romEntry !== undefined) {
    const bytes = extractEntry(buffer, romEntry);
    check(
      'archived ROM inflates to the original bytes',
      bytes.toString('utf8') === 'ROM-GOLDEN-SUN',
    );
    check('archived ROM CRC matches the central directory', crc32(bytes) === romEntry.crc);
  }
  const zipGamelist = entries.find((entry) => entry.name === 'ES-DE/gamelists/gba/gamelist.xml');
  check('archive carries the filtered gamelist', zipGamelist !== undefined);
  if (zipGamelist !== undefined) {
    const text = extractEntry(buffer, zipGamelist).toString('utf8');
    check(
      'archived gamelist is the filtered one',
      text.includes('Golden Sun') && !text.includes('Deleted Game'),
    );
  }
  // Every entry must inflate and match its recorded CRC — the whole archive, checked.
  const allValid = entries.every((entry) => crc32(extractEntry(buffer, entry)) === entry.crc);
  check('every archive entry inflates with a matching CRC', allValid);

  // ── An independent witness: the OS zip extractor, when present ────────────
  // Windows ships bsdtar (which reads zip) at System32\tar.exe; a bare `tar` on
  // PATH is often GNU tar, which cannot. Prefer the former, fall back to the latter.
  const extractDir = path.join(out, 'extracted');
  await mkdir(extractDir, { recursive: true });
  const tarCandidates =
    process.platform === 'win32'
      ? [path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe'), 'tar']
      : ['tar'];
  let osExtracted = false;
  for (const tarBin of tarCandidates) {
    try {
      execFileSync(tarBin, ['-xf', zipPath, '-C', extractDir], { stdio: 'ignore' });
      osExtracted = true;
      break;
    } catch {
      // Try the next candidate.
    }
  }
  if (!osExtracted) {
    console.log('  (skipped OS extraction — no zip-capable `tar` available)');
  }
  if (osExtracted) {
    check(
      'OS-extracted ROM matches the source',
      (await readFile(path.join(extractDir, 'Roms/gba/Golden Sun (USA, Europe).gba'), 'utf8')) ===
        'ROM-GOLDEN-SUN',
    );
    check(
      'OS-extracted cover matches the source',
      (await readFile(
        path.join(extractDir, 'ES-DE/downloaded_media/gba/covers/Golden Sun (USA, Europe).png'),
        'utf8',
      )) === 'COVER-GOLDEN-SUN',
    );
  }

  // ── Refuse to clobber an existing archive without overwrite (task 9.6) ────
  console.log('zip export onto an existing archive:');
  let refused = false;
  await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'zip', path: zipPath },
    false,
    live.signal,
  ).catch(() => {
    refused = true;
  });
  check('an existing archive is not overwritten by default', refused);
  check('the existing archive is intact', (await readFile(zipPath)).length === buffer.length);

  // ── An exported folder is itself a library (§2) ───────────────────────────
  console.log('reopen the export as a library:');
  const reopened = path.join(out, 'reopened');
  await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'folder', path: reopened },
    false,
    live.signal,
  );
  const opened = await openLibraryRoot(nodeLibraryFs, reopened);
  check('opening it creates no second tree', opened.createdDirectories.length === 0);
  const device = await loadIndex(reopened, await mkdtemp(path.join(out, 'ud-')));
  const deviceGame = (device.indexes.current(reopened) as LibraryIndex).games['gba']!.find(
    (game) => game.basename === 'Golden Sun (USA, Europe)',
  )!;
  const media = path.join(reopened, 'ES-DE/downloaded_media/gba');
  check(
    'its artwork is found',
    deviceGame.media.covers === path.join(media, 'covers', 'Golden Sun (USA, Europe).png'),
  );
  check('its metadata is found', deviceGame.metadata.name === 'Golden Sun');

  const settings: any = { read: async () => ({ gamelistLocation: { mode: 'gamelists' } }) };
  await new GamelistStore(
    nodeLibraryFs,
    device.indexes,
    settings,
    noopLogger,
    () => {},
  ).writeMetadata({
    rootPath: reopened,
    system: 'gba',
    romPath: deviceGame.romPath,
    metadata: { ...deviceGame.metadata, name: 'Golden Sun Edited' },
  });
  const deviceList = path.join(reopened, 'ES-DE/gamelists/gba/gamelist.xml');
  check(
    'an edit lands in its ES-DE/gamelists',
    (await readFile(deviceList, 'utf8')).includes('Golden Sun Edited'),
  );
  await new RomFileStore(nodeLibraryFs, device.indexes, settings, noopLogger, () => {}).rename({
    rootPath: reopened,
    system: 'gba',
    romPath: deviceGame.romPath,
    newName: 'Renamed',
  });
  check('a rename moves its artwork', await exists(path.join(media, 'covers', 'Renamed.png')));
  check('and its gamelist entry', (await readFile(deviceList, 'utf8')).includes('./Renamed.gba'));
  const again = path.join(out, 'again');
  await run(
    device.indexes,
    reopened,
    { kind: 'library' },
    { kind: 'folder', path: again },
    false,
    live.signal,
  );
  check(
    'exporting from it carries artwork and metadata on',
    (await exists(path.join(again, 'ES-DE/downloaded_media/gba/covers/Renamed.png'))) &&
      (await readFile(path.join(again, 'ES-DE/gamelists/gba/gamelist.xml'), 'utf8')).includes(
        'Golden Sun Edited',
      ),
  );
  const top = await readdir(reopened);
  check('no Data/ or gamelists/ appeared', !top.includes('Data') && !top.includes('gamelists'));

  // ── Hand-picked scope (task 9.1) ──────────────────────────────────────────
  console.log('selected-games export:');
  const golden = (indexes.current(root) as LibraryIndex).games['gba']!.find(
    (game) => game.basename === 'Golden Sun (USA, Europe)',
  )!;
  const pickFolder = path.join(out, 'favorites');
  await run(
    indexes,
    root,
    {
      kind: 'games',
      games: [{ system: 'gba', basename: golden.basename, romPath: golden.romPath }],
    },
    { kind: 'folder', path: pickFolder },
    false,
    live.signal,
  );
  check(
    'the chosen game is exported',
    await exists(path.join(pickFolder, 'Roms/gba/Golden Sun (USA, Europe).gba')),
  );
  check(
    'an unchosen game is not',
    !(await exists(path.join(pickFolder, 'Roms/gba/Advance Wars (USA).gba'))),
  );
  const pickGamelist = await readFile(
    path.join(pickFolder, 'ES-DE/gamelists/gba/gamelist.xml'),
    'utf8',
  );
  check(
    'the filtered gamelist has only the chosen game',
    pickGamelist.includes('Golden Sun') && !pickGamelist.includes('Advance Wars'),
  );

  // ── Cancellation leaves no archive behind (task 9.7) ──────────────────────
  console.log('cancellation:');
  const cancelled = new AbortController();
  cancelled.abort();
  const cancelZip = path.join(out, 'cancelled.zip');
  let threw = false;
  await run(
    indexes,
    root,
    { kind: 'library' },
    { kind: 'zip', path: cancelZip },
    true,
    cancelled.signal,
  ).catch(() => {
    threw = true;
  });
  check('a cancelled export rejects', threw);
  check('a cancelled zip leaves no archive', !(await exists(cancelZip)));
  check('a cancelled zip leaves no .partial', !(await exists(`${cancelZip}.partial`)));
  const stray = await readdir(out);
  check(
    'no stray .partial anywhere in the output',
    !stray.some((name) => name.endsWith('.partial')),
  );

  // ── Cleanup ───────────────────────────────────────────────────────────────
  await rm(root, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true });
  await rm(out, { recursive: true, force: true });

  console.log('');
  if (failures === 0) {
    console.log('Phase 9 smoke test: all checks passed.');
  } else {
    console.error(`Phase 9 smoke test: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
