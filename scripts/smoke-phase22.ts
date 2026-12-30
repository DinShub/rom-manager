/**
 * Phase 22 — the release-readiness checks a script can actually make (22.1, 22.7).
 *
 * ## 22.1 — the bundled 7-Zip console
 *
 * Phase 14 built the whole `.7z`/`.rar` import path and could never run it: the
 * binaries were not in the tree, so the smoke stopped at `.zip`. They are in
 * place now, and this drives the paths that were dark — a real `.7z` through the
 * real subprocess, a real **`.rar`** (which nothing else on a Windows box can
 * read — `tar.exe` cannot, so a working RAR import *is* proof the bundled console
 * was found and used), a multi-file disc set, and a password-protected archive,
 * which must be refused whole rather than half-imported.
 *
 * ## 22.7 — the metered-connection gate
 *
 * Two things vitest cannot reach. First, the **probe**: a real `powershell.exe`
 * spawn, the real WinRT type accelerator, and the real ways that can go wrong —
 * a child killed by the timeout, a command that throws inside PowerShell, a
 * platform that is not Windows. What is asserted is its **degradation**, never
 * its verdict: whether this particular machine is on a metered connection is not
 * a fixture, and a smoke that demanded one answer would fail on a laptop
 * tethered to a phone.
 *
 * Second, the **gate**, driven through the real `electron-updater` chain against
 * a local feed: an automatic check on a metered line must reach the network
 * **zero times**, while *Check now* on the same line reaches it — the user
 * asking is the consent (§22.1). The counter on the feed server is the only
 * honest way to see that; a unit test can only see the decision.
 *
 * Runs under **Electron** (like `smoke-phase20`), because the updater does.
 * Bundled and launched by `scripts/smoke-phase22.mjs`.
 *
 * The four checks this phase leaves out are manual by construction and stay so:
 * a clean-machine install (22.2), a real buildbot launch (22.3), portable from a
 * USB stick (22.4), a third-party RetroArch (22.5) and a real self-update (22.6).
 */
import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { ImportStore } from '../electron/library/import-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { isMetered, resetMeteredCache } from '../electron/net/metered';
import { SettingsStore } from '../electron/settings-store';
import type { Logger } from '../electron/logger';
import {
  FORCE_DEV_UPDATES_ENV,
  createUpdater,
  resolveUpdateAvailability,
} from '../electron/update/updater';
import { describeUpdateState, resolveCheckDecision } from '../src/shared/app/update';
import type { UpdateState } from '../src/shared/app/update';
import type { LibraryDiff } from '../src/shared/library/diff';
import { auditCores, plannedCoreDownloads } from '../src/shared/launch/core-inventory';
import { findGame, mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
import {
  METERED_PROBE_TTL_MS,
  meteredProbeArgs,
  parseNetworkCost,
} from '../src/shared/net/network-cost';
import type { MeteredProbeResult, NetworkCost } from '../src/shared/net/network-cost';
import { crc32, crc32Hex } from '../src/shared/zip/crc32';

const noopLogger = {
  child: () => noopLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  log: () => {},
  filePath: '',
} as unknown as Logger;

let failures = 0;
function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function sha512(bytes: Buffer): string {
  return createHash('sha512').update(bytes).digest('base64');
}

function standInInstaller(seed: number, size = 64 * 1024): Buffer {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = (index * 31 + seed) % 251;
  }
  return bytes;
}

function feedYaml(fileName: string, version: string, hash: string, size: number): string {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${fileName}`,
    `    sha512: ${hash}`,
    `    size: ${size}`,
    `path: ${fileName}`,
    `sha512: ${hash}`,
    `releaseDate: '2026-07-31T00:00:00.000Z'`,
    '',
  ].join('\n');
}

interface Feed {
  readonly dir: string;
  readonly configPath: string;
  requests(): number;
  close(): Promise<void>;
}

/** A static file server over 127.0.0.1 that counts what was asked of it. */
async function serveFeed(dir: string): Promise<Feed> {
  await mkdir(dir, { recursive: true });
  let requests = 0;
  const server: Server = createServer((request, response) => {
    requests += 1;
    const requested = new URL(request.url ?? '/', 'http://127.0.0.1');
    const file = path.join(dir, path.basename(decodeURIComponent(requested.pathname)));
    if (!existsSync(file)) {
      response.writeHead(404).end('missing');
      return;
    }
    const size = readFileSync(file).length;
    response.writeHead(200, { 'content-length': String(size), 'accept-ranges': 'bytes' });
    createReadStream(file).pipe(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const configPath = path.join(dir, 'metered-app-update.yml');
  await writeFile(
    configPath,
    `provider: generic\nurl: http://127.0.0.1:${port}/\nupdaterCacheDirName: rom-manager-smoke-22\n`,
    'utf8',
  );
  return {
    dir,
    configPath,
    requests: () => requests,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<boolean> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

/** The raw PowerShell run, so the command itself is exercised, not just parsed. */
function runRealProbe(
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [...meteredProbeArgs()],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
        resolve({
          code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null,
          stdout,
          stderr,
        });
      },
    );
  });
}

/** §22.1: the real probe, on whatever connection this machine happens to have. */
async function checkRealProbe(): Promise<void> {
  console.log('\nThe real probe (§22.1) — its shape is asserted, its verdict is not');
  const started = Date.now();
  const probe = await runRealProbe(10_000);
  const elapsed = Date.now() - started;
  const cost: NetworkCost = parseNetworkCost(probe.stdout);

  check(
    'powershell.exe runs the WinRT query and exits cleanly',
    probe.code === 0,
    `exit ${String(probe.code)}${probe.stderr.trim() === '' ? '' : ` · stderr: ${probe.stderr.trim().slice(0, 60)}`}`,
  );
  check(
    'it prints exactly one word, and that word is a NetworkCostType',
    probe.stdout.trim().split(/\s+/).length === 1 && cost !== 'unknown',
    `“${probe.stdout.trim()}” → ${cost}`,
  );
  check(
    'and it says nothing on stderr — a thrown error would be caught into Unknown',
    probe.stderr.trim() === '',
  );
  check('it answers well inside the timeout', elapsed < 4_000, `${elapsed} ms`);

  resetMeteredCache();
  const verdict = await isMetered({ logger: noopLogger });
  console.log(
    `  · this machine reads as ${verdict ? 'METERED' : 'not metered'} (${cost}) — informational, not asserted`,
  );
  check(
    'the verdict agrees with the cost the probe printed',
    verdict === (cost === 'fixed' || cost === 'variable'),
  );
}

/** The part that *is* asserted: every way this can fail means "not metered". */
async function checkDegradation(): Promise<void> {
  console.log('\nDegradation — every failure reads as "not metered" (§22.1)');

  const broken: readonly (readonly [string, MeteredProbeResult])[] = [
    ['no PowerShell to spawn', { spawnFailed: true }],
    ['a killed child', { timedOut: true, code: null }],
    ['a non-zero exit', { stdout: 'Fixed', code: 1 }],
    ['an error printed instead of a word', { stdout: 'Cannot find type [Windows…]', code: 0 }],
    ['nothing printed at all', { stdout: '', code: 0 }],
    ['a platform that is not Windows', { unsupportedPlatform: true }],
  ];
  for (const [label, result] of broken) {
    resetMeteredCache();
    check(`${label} → not metered`, (await isMetered({ probe: async () => result })) === false);
  }

  resetMeteredCache();
  check(
    'a probe that throws outright → not metered',
    (await isMetered({
      probe: async () => {
        throw new Error('boom');
      },
    })) === false,
  );

  // A real killed subprocess, not a fixture: PowerShell cannot start in 1 ms.
  resetMeteredCache();
  const started = Date.now();
  const timedOut = await isMetered({ timeoutMs: 1, logger: noopLogger });
  check(
    'a real spawn killed by the timeout → not metered',
    timedOut === false,
    `${Date.now() - started} ms`,
  );

  // The cache exists so a burst of checks costs one spawn, not one each.
  resetMeteredCache();
  let probes = 0;
  const counting = async (): Promise<MeteredProbeResult> => {
    probes += 1;
    return { stdout: 'Fixed', code: 0 };
  };
  let clock = 1_000_000;
  const now = (): number => clock;
  check(
    'the first call probes',
    (await isMetered({ probe: counting, now })) === true && probes === 1,
  );
  await isMetered({ probe: counting, now });
  await isMetered({ probe: counting, now });
  check('two more calls inside the TTL reuse it', probes === 1, `${probes} spawn(s)`);
  clock += METERED_PROBE_TTL_MS + 1;
  await isMetered({ probe: counting, now });
  check('a call past the TTL probes again', probes === 2, `${probes} spawns`);
  resetMeteredCache();
  await isMetered({ probe: counting, now });
  check('and resetting the cache probes again', probes === 3);
}

/** §22.1 end to end: what the network sees on a metered line, and on a manual check. */
async function checkGate(root: string): Promise<void> {
  console.log('\nThe gate through the real updater (§22.1, §20.3)');
  const userData = path.join(root, 'userData');
  const settings = new SettingsStore(userData, noopLogger);

  const installerName = 'ROM-Manager-999.0.0-x64-setup.exe';
  const installerBytes = standInInstaller(11);
  const feed = await serveFeed(path.join(root, 'feed'));
  await writeFile(path.join(feed.dir, installerName), installerBytes);
  await writeFile(
    path.join(feed.dir, 'latest.yml'),
    feedYaml(installerName, '999.0.0', sha512(installerBytes), installerBytes.length),
    'utf8',
  );

  let probes = 0;
  const states: UpdateState[] = [];
  const updater = createUpdater({
    logger: noopLogger,
    settings,
    availability: resolveUpdateAvailability(true, 'installed'),
    currentVersion: '0.0.0',
    onChanged: (state) => states.push(state),
    isMetered: async () => {
      probes += 1;
      return true;
    },
  });
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.updateConfigPath = feed.configPath;

  try {
    // 1 — a due automatic check on a metered line: nothing leaves the machine.
    const skipped = await updater.check(false);
    check('an automatic check on a metered connection makes no request', feed.requests() === 0);
    check('the connection was probed exactly once', probes === 1, `${probes}`);
    check(
      'and the state says so rather than going quiet',
      skipped.status === 'idle' && skipped.skipped === 'metered',
      skipped.status === 'idle' ? describeUpdateState(skipped) : skipped.status,
    );

    // 2 — a check that is not due must not even ask about the connection.
    await settings.update((current) => ({
      ...current,
      updates: { ...current.updates, lastCheckedAt: new Date().toISOString() },
    }));
    await updater.check(false);
    check('a check that is not due never spawns the probe', probes === 1, `${probes}`);
    check('and still made no request', feed.requests() === 0);

    // 3 — *Check now* ignores the gate entirely: asking is consent.
    const manual = await updater.check(true);
    check(
      'a manual check reaches the feed on the same metered connection',
      feed.requests() > 0,
      `${feed.requests()} request(s)`,
    );
    check(
      'and finds the update',
      manual.status === 'available' && manual.version === '999.0.0',
      manual.status,
    );
    check('the manual path never consulted the probe', probes === 1, `${probes}`);

    // 4 — with the gate off, a metered line is checked like any other.
    const before = feed.requests();
    await waitUntil(async () => (await settings.read()).updates.lastCheckedAt !== undefined);
    await settings.update((current) => ({
      ...current,
      updates: { automatic: true, skipOnMetered: false },
    }));
    await updater.check(false);
    check(
      'with the gate off, an automatic check runs on a metered line',
      feed.requests() > before,
      `${feed.requests() - before} more request(s)`,
    );
    check('and the probe is not spawned at all', probes === 1, `${probes}`);

    // 5 — the settings that came back out of the store are the ones we set.
    const stored = (await settings.read()).updates;
    check(
      'the block persists both switches',
      stored.automatic === true && stored.skipOnMetered === false,
      JSON.stringify(stored),
    );
    check(
      'and the pure policy agrees with what the updater did',
      resolveCheckDecision(undefined, new Date(), { automatic: true }, true).check === false &&
        resolveCheckDecision(undefined, new Date(), stored, true).check === true,
    );
  } finally {
    updater.dispose();
    await feed.close();
  }
}

// ─── 22.1: the bundled 7-Zip console ────────────────────────────────────────

const SEVEN_ZIP_DIR = path.join(process.cwd(), 'resources', '7-Zip');
const SEVEN_ZIP_EXE = path.join(SEVEN_ZIP_DIR, '7z.exe');

function filler(seed: string, size: number): Buffer {
  const head = Buffer.from(seed);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), head[0] ?? 0x20)]);
}

/** `7z a` from inside `cwd`, so the archive holds bare names and no folder. */
function sevenZipAdd(
  archive: string,
  cwd: string,
  names: readonly string[],
  password?: string,
): void {
  execFileSync(
    SEVEN_ZIP_EXE,
    [
      'a',
      '-t7z',
      '-bso0',
      '-bsp0',
      ...(password === undefined ? [] : [`-p${password}`]),
      archive,
      ...names,
    ],
    { cwd, stdio: ['ignore', 'ignore', 'pipe'] },
  );
}

/**
 * A real RAR 4.x archive, stored (method 0x30), written by hand.
 *
 * There is no RAR *writer* on a machine without WinRAR — 7-Zip reads RAR and
 * cannot create one — and the alternative was to leave the `.rar` half of 22.1
 * untested for want of a fixture. The format is simple enough to emit
 * faithfully: marker, main header, one file header per entry, end block, each
 * carrying the CRC-16 of its own bytes. `7z t` validates the result before the
 * app is ever pointed at it, so what the import path reads is a genuine RAR, not
 * a shape that only this script agrees with.
 */
function buildRar(entries: readonly { name: string; bytes: Buffer }[]): Buffer {
  // 2026-07-31 12:00, packed the MS-DOS way (year from 1980, two-second ticks).
  const dosTime = (((2026 - 1980) << 25) | (7 << 21) | (31 << 16) | (12 << 11)) >>> 0;
  const headCrc = (header: Buffer): number => crc32(header.subarray(2)) & 0xffff;

  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]); // "Rar!\x1a\x07\x00"
  const main = Buffer.alloc(13);
  main.writeUInt8(0x73, 2); // HEAD_TYPE = main
  main.writeUInt16LE(0x0000, 3); // HEAD_FLAGS
  main.writeUInt16LE(13, 5); // HEAD_SIZE
  main.writeUInt16LE(headCrc(main), 0);

  const blocks: Buffer[] = [marker, main];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'ascii');
    const header = Buffer.alloc(32 + name.length);
    header.writeUInt8(0x74, 2); // HEAD_TYPE = file
    header.writeUInt16LE(0x8000, 3); // HEAD_FLAGS: ADD_SIZE follows
    header.writeUInt16LE(header.length, 5); // HEAD_SIZE
    header.writeUInt32LE(entry.bytes.length, 7); // PACK_SIZE
    header.writeUInt32LE(entry.bytes.length, 11); // UNP_SIZE — equal: stored
    header.writeUInt8(0x02, 15); // HOST_OS = Win32
    header.writeUInt32LE(crc32(entry.bytes), 16); // FILE_CRC
    header.writeUInt32LE(dosTime, 20); // FTIME
    header.writeUInt8(20, 24); // UNP_VER = 2.0
    header.writeUInt8(0x30, 25); // METHOD = storing
    header.writeUInt16LE(name.length, 26); // NAME_SIZE
    header.writeUInt32LE(0x20, 28); // ATTR = archive
    name.copy(header, 32);
    header.writeUInt16LE(headCrc(header), 0);
    blocks.push(header, entry.bytes);
  }

  const end = Buffer.alloc(7);
  end.writeUInt8(0x7b, 2); // HEAD_TYPE = end of archive
  end.writeUInt16LE(0x4000, 3);
  end.writeUInt16LE(7, 5);
  end.writeUInt16LE(headCrc(end), 0);
  blocks.push(end);
  return Buffer.concat(blocks);
}

async function checkArchiveImport(work: string): Promise<void> {
  console.log('\nThe bundled 7-Zip console (§8.5.2, task 22.1)');
  check('7z.exe is in resources/7-Zip/', existsSync(SEVEN_ZIP_EXE));
  check(
    '7z.dll is beside it — RAR is a codec in the dll, not in the exe',
    existsSync(path.join(SEVEN_ZIP_DIR, '7z.dll')),
  );
  if (!existsSync(SEVEN_ZIP_EXE)) {
    console.log('  · skipping the import checks: place the binaries first (see the folder README)');
    return;
  }
  const banner = execFileSync(SEVEN_ZIP_EXE, [], { encoding: 'utf8' })
    .split(/\r?\n/)
    .find((line) => line.startsWith('7-Zip'));
  console.log(`  · ${banner ?? 'unknown version'}`);
  let onPath = false;
  try {
    execFileSync('7z', ['-h'], { stdio: 'ignore' });
    onPath = true;
  } catch {
    onPath = false;
  }
  check(
    'no 7z on PATH, so anything RAR that works below went through this copy',
    !onPath,
    onPath ? 'a PATH 7-Zip exists — the .rar result proves less on this machine' : '',
  );

  // A throwaway library, seeded exactly as Phase 14's smoke seeds its own.
  const root = path.join(work, 'lib');
  const roms = path.join(root, 'Roms');
  const src = path.join(work, 'archives');
  await mkdir(src, { recursive: true });
  for (const [system, name] of [
    ['gba', 'Seed (USA).gba'],
    ['snes', 'Seed (USA).sfc'],
  ] as const) {
    await mkdir(path.join(roms, system), { recursive: true });
    await writeFile(path.join(roms, system, name), filler(`seed-${system}`, 2048));
  }
  const userData = path.join(work, 'import-userData');
  await mkdir(userData, { recursive: true });
  const settings = new SettingsStore(userData, noopLogger);
  const indexes = new IndexStore(userData, noopLogger);
  await indexes.save(
    mergeScan(undefined, await scanLibrary(nodeLibraryFs, { rootPath: root }), { revision: 'r1' }),
    {
      durationMs: 0,
    },
  );
  const onPatched = (_root: string, _diff: LibraryDiff): void => {};
  const store = new ImportStore(nodeLibraryFs, indexes, settings, noopLogger, onPatched);
  const current = (): LibraryIndex => {
    const index = indexes.current(root);
    if (index === undefined) {
      throw new Error('no index');
    }
    return index;
  };

  // ── A. a real .7z holding one ROM ─────────────────────────────────────────
  console.log('\n  a .7z of a bare ROM (the path Phase 14 could not run)');
  const zeroBytes = filler('metroid-zero-mission', 12_288);
  await writeFile(path.join(src, 'Metroid Zero Mission (USA).gba'), zeroBytes);
  const romSeven = path.join(src, 'zero.7z');
  sevenZipAdd(romSeven, src, ['Metroid Zero Mission (USA).gba']);
  const sevenPlan = await store.plan({ rootPath: root, paths: [romSeven] });
  check(
    'the listing resolves one ready game',
    sevenPlan.summary.ready === 1,
    sevenPlan.items[0]?.detail ?? '',
  );
  check(
    'read through the 7-Zip listing, with its CRC (§7.9)',
    sevenPlan.items[0]?.crc32 === crc32Hex(zeroBytes),
  );
  const sevenResult = await store.import({ rootPath: root, paths: [romSeven] });
  check('it imports', sevenResult.added === 1 && sevenResult.failed === 0);
  const placed = path.join(roms, 'gba', 'Metroid Zero Mission (USA).gba');
  check('the inner ROM lands under its own name', existsSync(placed));
  check('byte-identical to what went in', (await readFile(placed)).equals(zeroBytes));
  check('and it is in the index', findGame(current(), 'gba', placed) !== undefined);
  check('the source archive is untouched', existsSync(romSeven));

  // ── B. a .7z holding a multi-file disc set ────────────────────────────────
  console.log('\n  a .7z of a .cue + .bin disc set');
  await writeFile(path.join(src, 'Ridge Racer (USA).cue'), filler('ridge-cue', 180));
  await writeFile(path.join(src, 'Ridge Racer (USA).bin'), filler('ridge-bin', 40_960));
  const discSeven = path.join(src, 'ridge.7z');
  sevenZipAdd(discSeven, src, ['Ridge Racer (USA).cue', 'Ridge Racer (USA).bin']);
  const discRequest = {
    rootPath: root,
    paths: [discSeven],
    overrides: [{ path: discSeven, system: 'psx' }],
  };
  const discPlan = await store.plan(discRequest);
  check(
    'the set is one game of two files, not two games',
    discPlan.items.length === 1 && discPlan.items[0]?.files.length === 2,
    `${discPlan.items.length} item(s)`,
  );
  const discResult = await store.import(discRequest);
  check(
    'it imports into a new psx system',
    discResult.added === 1 && discResult.systems.includes('psx'),
  );
  check(
    'both tracks land together',
    existsSync(path.join(roms, 'psx', 'Ridge Racer (USA).cue')) &&
      existsSync(path.join(roms, 'psx', 'Ridge Racer (USA).bin')),
  );

  // ── C. a password-protected .7z — refused whole ───────────────────────────
  console.log('\n  a password-protected .7z (must fail cleanly, not half-import)');
  await writeFile(path.join(src, 'Secret Game (USA).gba'), filler('secret', 6_000));
  const lockedSeven = path.join(src, 'locked.7z');
  sevenZipAdd(lockedSeven, src, ['Secret Game (USA).gba'], 'hunter2');
  const lockedPlan = await store.plan({ rootPath: root, paths: [lockedSeven] });
  check('the plan refuses it', lockedPlan.summary.failed === 1 && lockedPlan.summary.ready === 0);
  check(
    'and says why, in words a person can act on',
    (lockedPlan.items[0]?.detail ?? '').toLowerCase().includes('password'),
    lockedPlan.items[0]?.detail ?? '(no detail)',
  );
  const gbaBefore = (current().games['gba'] ?? []).length;
  const lockedResult = await store.import({ rootPath: root, paths: [lockedSeven] });
  check('running it anyway adds nothing', lockedResult.added === 0 && lockedResult.failed === 1);
  check('no game appeared in the index', (current().games['gba'] ?? []).length === gbaBefore);
  const gbaFiles = await readdir(path.join(roms, 'gba'));
  check(
    'and no half-written file was left behind',
    !gbaFiles.some((name) => name.toLowerCase().startsWith('secret')),
    gbaFiles.join(', '),
  );

  // ── D. a real .rar — only the bundled console can read this ───────────────
  console.log('\n  a .rar (RAR 4.x, stored) — the format tar.exe cannot read');
  const fusionBytes = filler('metroid-fusion', 9_000);
  const rarPath = path.join(src, 'fusion.rar');
  await writeFile(rarPath, buildRar([{ name: 'Metroid Fusion (USA).gba', bytes: fusionBytes }]));
  let rarValid = true;
  try {
    execFileSync(SEVEN_ZIP_EXE, ['t', rarPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch {
    rarValid = false;
  }
  check('the fixture is a valid RAR by 7-Zip’s own test', rarValid);
  const rarPlan = await store.plan({ rootPath: root, paths: [rarPath] });
  check('the app reads its listing', rarPlan.summary.ready === 1, rarPlan.items[0]?.detail ?? '');
  check('with the inner CRC', rarPlan.items[0]?.crc32 === crc32Hex(fusionBytes));
  const rarResult = await store.import({ rootPath: root, paths: [rarPath] });
  check('it imports', rarResult.added === 1 && rarResult.failed === 0);
  const rarPlaced = path.join(roms, 'gba', 'Metroid Fusion (USA).gba');
  check(
    'the extracted ROM is byte-identical',
    existsSync(rarPlaced) && (await readFile(rarPlaced)).equals(fusionBytes),
  );
  check('the source .rar is untouched', existsSync(rarPath));
}

// ─── 22.5: a real third-party RetroArch, read-only ──────────────────────────

/**
 * The install to verify against: `ROM_MANAGER_REAL_RETROARCH`, or the common
 * `C:\RetroArch-Win64` when it happens to be there. Absent, the section skips —
 * this is a real-machine check like `smoke-phase11`'s real library, not a
 * fixture every runner can be expected to have.
 */
function realRetroArchDir(): string | undefined {
  const configured = process.env['ROM_MANAGER_REAL_RETROARCH']?.trim();
  const candidate =
    configured !== undefined && configured !== '' ? configured : 'C:\\RetroArch-Win64';
  return existsSync(path.join(candidate, 'retroarch.exe')) ? candidate : undefined;
}

/** A stable fingerprint of everything this section promises not to change. */
async function installFingerprint(dir: string): Promise<string> {
  const cfg = path.join(dir, 'retroarch.cfg');
  const parts: string[] = [];
  if (existsSync(cfg)) {
    parts.push(
      `retroarch.cfg=${createHash('sha256')
        .update(await readFile(cfg))
        .digest('hex')}`,
    );
  }
  const coresDir = path.join(dir, 'cores');
  if (existsSync(coresDir)) {
    const names = (await readdir(coresDir)).sort();
    for (const name of names) {
      const bytes = await readFile(path.join(coresDir, name)).catch(() => Buffer.alloc(0));
      parts.push(
        `cores/${name}=${bytes.length}:${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`,
      );
    }
  }
  return parts.join('\n');
}

async function checkRealRetroArch(work: string): Promise<void> {
  const dir = realRetroArchDir();
  console.log('\nA real third-party RetroArch, read-only (§21, task 22.5)');
  if (dir === undefined) {
    console.log('  · skipped: no install found (set ROM_MANAGER_REAL_RETROARCH to point at one)');
    return;
  }
  console.log(`  · ${dir}`);

  const before = await installFingerprint(dir);
  const userData = path.join(work, 'retroarch-userData');
  await mkdir(userData, { recursive: true });
  const settings = new SettingsStore(userData, noopLogger);
  const installer = new RetroArchInstaller({
    // Nothing in this section downloads: a fetch that throws proves it.
    fetch: (async () => {
      throw new Error('this section never reaches the network');
    }) as never,
    settings,
    userDataPath: userData,
    logger: noopLogger,
  });

  const probe = await installer.probeInstall(path.join(dir, 'retroarch.exe'));
  check(
    'the app verifies someone else’s install',
    probe.verdict.code === 'ok',
    `${probe.verdict.code}${probe.facts.version === undefined ? '' : ` · ${probe.facts.version}`}`,
  );
  check(
    'it finds the cores folder and can write to it',
    probe.facts.hasCoresFolder && probe.facts.writable,
  );
  check(
    'and lists the real cores',
    probe.cores.length > 0,
    probe.cores.map((core) => core.core).join(', '),
  );

  // The audit over the systems this install could serve, with no download run.
  const systems =
    probe.cores.length === 0 ? [] : ['nes', 'snes', 'gba', 'gb', 'megadrive', 'psx', 'n64'];
  const audit = auditCores(
    probe.cores,
    systems.map((system) => ({ system, games: 1 })),
  );
  const covered = audit.rows.filter((row) => row.coverage === 'covered');
  const uncovered = audit.rows.filter((row) => row.coverage === 'uncovered');
  check(
    'systems this install already serves are covered, and ask for no download',
    covered.length > 0 &&
      covered.every((row) => row.installed.length > 0 && row.download === undefined),
    covered.map((row) => `${row.system}→${row.installed[0]}`).join(', ') || 'none',
  );
  check(
    'a system covered by an alternate counts, not just by the recommendation',
    covered.some(
      (row) => row.recommended !== undefined && !row.installed.includes(row.recommended),
    ) || covered.length === audit.rows.length,
    covered
      .filter((row) => row.recommended !== undefined && !row.installed.includes(row.recommended))
      .map((row) => `${row.system}: has ${row.installed[0]}, recommends ${row.recommended}`)
      .join(' · ') || 'every row matched its recommendation',
  );
  const plan = plannedCoreDownloads(
    audit.rows.map((row) => ({
      system: row.system,
      ...(row.download === undefined ? {} : { core: row.download }),
      include: row.coverage === 'uncovered',
    })),
  );
  check(
    'the plan only names what is genuinely absent',
    plan.cores.every((core) => !probe.cores.some((installed) => installed.core === core)),
    `would download: ${plan.cores.join(', ') || 'nothing'} · uncovered: ${uncovered.map((row) => row.system).join(', ') || 'none'}`,
  );
  check(
    'and cores the table cannot attribute are reported, never treated as wrong',
    audit.unrecognised.every((core) => probe.cores.some((installed) => installed.core === core)),
    audit.unrecognised.join(', ') || 'none',
  );

  const after = await installFingerprint(dir);
  check('retroarch.cfg and every core are byte-identical afterwards', before === after);
  check(
    'and the write probe left nothing behind',
    !existsSync(path.join(dir, 'cores', '.rom-manager-write-probe')),
  );
  console.log(
    '  · not run here (writes into someone’s install): the core download and a real launch',
  );
}

async function main(): Promise<void> {
  process.env[FORCE_DEV_UPDATES_ENV] = '1';
  const root = await mkdtemp(path.join(tmpdir(), 'rom-manager-metered-'));
  app.setPath('userData', path.join(root, 'userData'));
  await app.whenReady();

  console.log('Phase 22 — release-readiness smoke (22.1 bundled 7-Zip, 22.7 metered gate)');
  try {
    await checkArchiveImport(root);
    await checkRealRetroArch(root);
    if (process.platform === 'win32') {
      await checkRealProbe();
    } else {
      console.log('\nThe real probe — skipped: not Windows, which reads as not metered (§22.1)');
      check('a non-Windows platform is never metered', (await isMetered()) === false);
    }
    await checkDegradation();
    await checkGate(root);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  app.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  app.exit(1);
});
