/**
 * Phase 13.12 — game-launching QA against the real filesystem.
 *
 * The paths the renderer's vitest cannot reach: real zlib inflation of a core
 * `.zip`, the `.7z`/tar extractor subprocess, a streamed HTTP download with its
 * `.partial` rename, the RetroArch/core installer, and — the point of it all — a
 * real child process spawned through `LaunchStore`, tracked and cleaned up, plus
 * the `--appendconfig` override written to disk and the BIOS gate blocking a
 * launch. It downloads nothing from the internet: a fake core `.zip` is built
 * with the project's own ZipWriter and served from a throwaway local HTTP server,
 * and the "emulator" is a copy of the Node executable that simply exits.
 *
 * A real end-to-end RetroArch launch (a GBA game via managed mgba, a PS1 game
 * reading scph5501.bin, and Dreamcast blocked for real) needs the real buildbot
 * download and stays the manual half of 13.12, like 11.7's clean-machine install.
 *
 * Bundled and run by `scripts/smoke-phase13.mjs`.
 */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { extractArchive } from '../electron/archive/seven-zip';
import { extractZip } from '../electron/archive/zip-extract';
import { downloadToFile } from '../electron/launch/downloader';
import { LaunchStore } from '../electron/launch/launch-store';
import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { GamelistStore } from '../electron/library/gamelist-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { SettingsStore } from '../electron/settings-store';
import { ZipWriter } from '../electron/zip/zip-writer';
import { buildOverrideConfig } from '../src/shared/launch/override-config';
import { buildRetroArchArgs } from '../src/shared/launch/launch-command';
import { coreDllName } from '../src/shared/launch/retroarch';
import { mergeScan } from '../src/shared/library/library-index';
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
    console.log(`  \u2713 ${label}${detail ? ` \u2014 ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  \u2717 ${label}${detail ? ` \u2014 ${detail}` : ''}`);
  }
}

/** Builds a real `.zip` holding one deflated entry, via the project's ZipWriter. */
async function buildZip(zipPath: string, entryName: string, bytes: Buffer): Promise<void> {
  const out = createWriteStream(zipPath);
  const writer = new ZipWriter(out);
  await writer.addFile(entryName, Readable.from(bytes), bytes.length, 1_700_000_000_000, {
    signal: new AbortController().signal,
  });
  await writer.finish();
  out.end();
  await once(out, 'close');
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p13-'));
  // A compressible core payload so deflate actually does work on the round trip.
  const dllBytes = Buffer.concat([Buffer.from('MZ fake mgba core '), Buffer.alloc(60_000, 0x42)]);
  const coreDll = coreDllName('mgba'); // mgba_libretro.dll
  const coreZip = path.join(work, `${coreDll}.zip`);
  await buildZip(coreZip, coreDll, dllBytes);

  // ── A. In-process zip extraction (task 13.4) ──────────────────────────────
  console.log('zip extraction (zlib fast path):');
  const zipOut = path.join(work, 'zip-extract');
  const extracted = await extractZip(coreZip, zipOut);
  const extractedDll = path.join(zipOut, coreDll);
  check('extracts the entry', extracted.length === 1 && existsSync(extractedDll));
  check(
    'inflates to the exact bytes',
    existsSync(extractedDll) && (await readFile(extractedDll)).equals(dllBytes),
  );

  // ── B. Archive extractor subprocess (task 13.3) ───────────────────────────
  // The real production input is RetroArch's `.7z`, which needs a real extractor
  // and stays the manual half of 13.12. Here we prove the resolver + spawn + our
  // Windows-path handling produce files on disk, against a central-directory
  // archive both a 7-Zip console and bsdtar read (ZipWriter's data-descriptor
  // zips are for the in-process path above, not for streaming readers).
  console.log('\narchive extractor (7-Zip / tar subprocess):');
  const arcSrc = path.join(work, 'arc-src');
  await mkdir(arcSrc, { recursive: true });
  await writeFile(path.join(arcSrc, coreDll), dllBytes);
  const madeArchive = path.join(arcSrc, 'made.zip');
  let built = false;
  try {
    // Built from the archive's own folder with a bare name, avoiding the same
    // Windows drive-letter quirk the extractor works around.
    execFileSync('tar', ['-a', '-cf', 'made.zip', coreDll], { cwd: arcSrc, stdio: 'ignore' });
    built = existsSync(madeArchive);
  } catch {
    built = false;
  }
  if (built) {
    const archiveOut = path.join(work, 'archive-extract');
    try {
      await extractArchive(madeArchive, archiveOut, { logger: noopLogger });
      const viaSubprocess = path.join(archiveOut, coreDll);
      check('a 7-Zip console or tar.exe unpacked the archive', existsSync(viaSubprocess));
      check(
        'subprocess output matches the source bytes',
        existsSync(viaSubprocess) && (await readFile(viaSubprocess)).equals(dllBytes),
      );
    } catch (cause) {
      check('an archive extractor is available', false, String(cause));
    }
  } else {
    console.log('  (skipped — no tar.exe to build a portable test archive)');
  }

  // ── C. Streamed download with .partial rename (task 13.3) ─────────────────
  console.log('\nstreamed download:');
  const payload = Buffer.alloc(250_000, 0x37);
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-length': String(payload.length) });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const dlDest = path.join(work, 'download.bin');
  let sawProgress = 0;
  const { bytes } = await downloadToFile({
    url: `http://127.0.0.1:${port}/file.bin`,
    destPath: dlDest,
    fetch: (url, init) => fetch(url, init) as never,
    onProgress: (received) => (sawProgress = received),
  });
  server.close();
  check('downloads the whole body', bytes === payload.length);
  check('writes the exact bytes to disk', (await readFile(dlDest)).equals(payload));
  check('reports progress as bytes arrive', sawProgress === payload.length);
  check('leaves no .partial behind', !existsSync(`${dlDest}.partial`));

  // ── D. Core install through the installer (tasks 13.3–13.4) ────────────────
  console.log('\ncore install (installer + zlib):');
  const userData = path.join(work, 'userData');
  const retroDir = path.join(work, 'RetroArch');
  await mkdir(retroDir, { recursive: true });
  await writeFile(path.join(retroDir, 'retroarch.exe'), 'stub'); // present, so no RetroArch download
  const settings = new SettingsStore(userData, noopLogger);
  await settings.update((current) => ({
    ...current,
    launch: { ...current.launch, retroarchDir: retroDir },
  }));

  const coreZipBuffer = await readFile(coreZip);
  // The fetch is injected precisely so a test can serve local bytes for any URL.
  const installer = new RetroArchInstaller({
    fetch: async () => new Response(coreZipBuffer) as never,
    settings,
    userDataPath: userData,
    logger: noopLogger,
  });
  const installed = await installer.ensureCore('mgba');
  check('installs the core dll under the install root', existsSync(installed.path));
  check(
    'the installed core inflates to the exact bytes',
    existsSync(installed.path) && (await readFile(installed.path)).equals(dllBytes),
  );
  check('a second ensureCore is a no-op', !(await installer.ensureCore('mgba')).installed);

  // ── E. A real launch through LaunchStore (tasks 13.8, 13.11) ───────────────
  console.log('\nlaunch (spawn, running-set, override config, BIOS gate):');
  // A throwaway library with a couple of ROMs and an index the store can read.
  const root = path.join(work, 'library');
  await mkdir(path.join(root, 'Roms', 'gba'), { recursive: true });
  await mkdir(path.join(root, 'Roms', 'dreamcast'), { recursive: true });
  await mkdir(path.join(root, 'BIOS'), { recursive: true });
  const gbaRom = path.join(root, 'Roms', 'gba', 'Test Game (USA).gba');
  const dcRom = path.join(root, 'Roms', 'dreamcast', 'Test Disc (USA).gdi');
  await writeFile(gbaRom, Buffer.alloc(1024, 1));
  await writeFile(dcRom, Buffer.alloc(1024, 2));

  const indexes = new IndexStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });
  const gamelists = new GamelistStore(nodeLibraryFs, indexes, settings, noopLogger, () => {});

  // A copy of the Node executable stands in for retroarch.exe: it is a real,
  // spawnable program that exits on its own when handed RetroArch's arguments.
  await copyFile(process.execPath, path.join(retroDir, 'retroarch.exe'));

  const runningSnapshots: number[] = [];
  const launch = new LaunchStore({
    fs: nodeLibraryFs,
    indexes,
    settings,
    gamelists,
    installer,
    userDataPath: userData,
    logger: noopLogger,
    onRunningChanged: (running) => runningSnapshots.push(running.length),
  });

  // E1 — a custom emulator: node runs a marker script and exits 0.
  const marker = path.join(work, 'played.txt');
  const script = path.join(work, 'fake-emulator.js');
  await writeFile(
    script,
    `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv[2] ?? '');`,
  );
  await settings.update((current) => ({
    ...current,
    launch: {
      ...current.launch,
      emulators: {
        ...current.launch.emulators,
        gba: {
          system: 'gba',
          kind: 'custom',
          executablePath: process.execPath,
          argsTemplate: `${JSON.stringify(script)} %ROM%`,
        },
      },
    },
  }));
  const custom = await launch.play({ rootPath: root, system: 'gba', romPath: gbaRom });
  check('custom launch reports launched', custom?.launched === true);
  check('the running set showed one game', runningSnapshots.includes(1));
  const customExited = await waitUntil(() => launch.listRunning().length === 0);
  check('the running set clears on exit', customExited);
  check('the custom emulator actually ran (marker written)', existsSync(marker));

  // E2 — managed RetroArch: override config written, spawn tracked.
  await settings.update((current) => ({
    ...current,
    launch: {
      ...current.launch,
      emulators: { ...current.launch.emulators, gba: { system: 'gba', kind: 'retroarch' } },
    },
  }));
  const managed = await launch.play({ rootPath: root, system: 'gba', romPath: gbaRom });
  check('managed launch reports launched', managed?.launched === true);
  const overrideCfg = path.join(userData, 'rommanager.cfg');
  check('writes the --appendconfig override', existsSync(overrideCfg));
  if (existsSync(overrideCfg)) {
    const cfg = await readFile(overrideCfg, 'utf8');
    const expectedBios = path.join(root, 'BIOS').replace(/\\/g, '/');
    check(
      'override points system_directory at the library BIOS',
      cfg.includes(`system_directory = "${expectedBios}"`),
    );
  }
  await waitUntil(() => launch.listRunning().length === 0);

  // E3 — Dreamcast is blocked: flycast needs a BIOS that is absent (§11.4, task 13.12).
  await settings.update((current) => ({
    ...current,
    launch: {
      ...current.launch,
      emulators: {
        ...current.launch.emulators,
        dreamcast: { system: 'dreamcast', kind: 'retroarch' },
      },
    },
  }));
  const blocked = await launch.play({ rootPath: root, system: 'dreamcast', romPath: dcRom });
  check('Dreamcast launch is refused, not spawned', blocked?.launched === false);
  check('refusal reason is a blocked BIOS', blocked?.reason === 'bios-blocked');
  check(
    'the missing BIOS names dc_flash.bin / dc_boot.bin',
    (blocked?.bios?.missing ?? []).some((entry) => entry.filename.startsWith('dc_')),
  );

  // ── F. Command assembly sanity (task 13.6) ────────────────────────────────
  console.log('\ncommand assembly:');
  const args = buildRetroArchArgs({
    corePath: installed.path,
    appendConfigPath: overrideCfg,
    romPath: gbaRom,
  });
  check('RetroArch args end with the ROM path', args[args.length - 1] === gbaRom);
  check(
    'RetroArch args carry -L and --appendconfig',
    args.includes('-L') && args.includes('--appendconfig'),
  );
  check(
    'override config round-trips a path',
    buildOverrideConfig({ systemDir: 'D:\\X\\BIOS' }).includes('system_directory = "D:/X/BIOS"'),
  );

  await rm(work, { recursive: true, force: true }).catch(() => undefined);

  console.log('');
  if (failures === 0) {
    console.log('Phase 13.12 launch QA: all checks passed.');
  } else {
    console.error(`Phase 13.12 launch QA: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
