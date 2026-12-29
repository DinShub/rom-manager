/**
 * Phase 21.13 — "use my own RetroArch" QA against the real filesystem.
 *
 * The paths vitest cannot reach: a real `readdir` of somebody's `cores/` folder,
 * the **real** write probe (mkdir/write/unlink) against a folder Windows has
 * genuinely denied writes to, a real streamed core download from a local HTTP
 * server landing one `.dll` in that folder — and, the point of the whole phase,
 * *not* touching anything else in the install: no second core, no replaced file,
 * no `retroarch.cfg`.
 *
 * A fake install stands in for a third-party RetroArch: a stub `retroarch.exe`,
 * a `cores/` folder seeded with real-named `*_libretro.dll` files, a
 * `retroarch.cfg`, playlists and saves. A real third-party install and a real
 * launch through a core downloaded into it stay the manual residue, the same
 * family as 13.12.
 *
 * Bundled and run by `scripts/smoke-phase21.mjs`.
 */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { LaunchStore } from '../electron/launch/launch-store';
import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { GamelistStore } from '../electron/library/gamelist-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { SettingsStore } from '../electron/settings-store';
import { ZipWriter } from '../electron/zip/zip-writer';
import {
  auditCores,
  coreOptionsFor,
  plannedCoreDownloads,
} from '../src/shared/launch/core-inventory';
import { resolveCore } from '../src/shared/launch/core-table';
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
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** A real `.zip` holding one deflated entry, via the project's own ZipWriter. */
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

/** Every file under a folder, with its size — the "nothing else changed" snapshot. */
async function snapshot(root: string): Promise<Map<string, number>> {
  const files = new Map<string, number>();
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      const key = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(child, key);
      } else {
        files.set(key, (await stat(child)).size);
      }
    }
  }
  await walk(root, '');
  return files;
}

function difference(before: Map<string, number>, after: Map<string, number>): string[] {
  const changed: string[] = [];
  for (const [file, size] of after) {
    if (before.get(file) !== size) {
      changed.push(file);
    }
  }
  for (const file of before.keys()) {
    if (!after.has(file)) {
      changed.push(`${file} (removed)`);
    }
  }
  return changed.sort();
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p21-'));
  const userData = path.join(work, 'userData');

  // ── A fake third-party install ────────────────────────────────────────────
  // Everything a real one has that the app must leave alone.
  const install = path.join(work, 'Program Files', 'RetroArch');
  const coresDir = path.join(install, 'cores');
  await mkdir(coresDir, { recursive: true });
  await mkdir(path.join(install, 'playlists'), { recursive: true });
  await mkdir(path.join(install, 'saves'), { recursive: true });
  await writeFile(path.join(install, 'retroarch.exe'), 'stub');
  await writeFile(path.join(install, 'retroarch.cfg'), 'video_driver = "vulkan"\n');
  await writeFile(path.join(install, 'playlists', 'Nintendo - NES.lpl'), '{}');
  await writeFile(path.join(install, 'saves', 'game.srm'), 'save');
  // The user's own cores: an NES alternate, a Mega Drive core that covers seven
  // systems, and one the bundled table has never heard of.
  const seeded = ['nestopia', 'genesis_plus_gx', 'quicknes'];
  for (const name of seeded) {
    await writeFile(path.join(coresDir, coreDllName(name)), Buffer.alloc(2048, 7));
  }

  const settings = new SettingsStore(userData, noopLogger);
  await settings.update((current) => ({
    ...current,
    launch: { ...current.launch, retroarchDir: install, retroarchSource: 'external' as const },
  }));

  const installer = new RetroArchInstaller({
    fetch: (async () => {
      throw new Error('no network in the probe phase');
    }) as never,
    settings,
    userDataPath: userData,
    logger: noopLogger,
  });

  // ── A. Verifying a picked executable (§21.2) ──────────────────────────────
  console.log('probing an install (§21.2):');
  const good = await installer.probeInstall(path.join(install, 'retroarch.exe'));
  check('a normal install verifies as ok', good.verdict.code === 'ok', good.verdict.code);
  check('the install root is the exe’s own folder', good.verdict.installDir === install);
  check('cores may be written into it', good.verdict.canInstallCores === true);
  check(
    'it inventoried the seeded cores',
    good.cores.length === seeded.length,
    `${good.cores.length} cores`,
  );

  const missing = await installer.probeInstall(path.join(install, 'nope.exe'));
  check('a file that is not there is refused', missing.verdict.code === 'not-found');

  const bare = path.join(work, 'BareFolder');
  await mkdir(bare, { recursive: true });
  await writeFile(path.join(bare, 'retroarch.exe'), 'stub');
  const noCores = await installer.probeInstall(path.join(bare, 'retroarch.exe'));
  check(
    'no cores folder is refused, with the reason',
    noCores.verdict.code === 'no-cores-folder' && !noCores.verdict.accepted,
    noCores.verdict.reason?.slice(0, 40),
  );

  const renamedExe = path.join(install, 'retroarch-nightly.exe');
  await writeFile(renamedExe, 'stub');
  const renamed = await installer.probeInstall(renamedExe);
  check(
    'a renamed exe warns but is accepted (§18.2: warn, never filter)',
    renamed.verdict.code === 'unnamed' && renamed.verdict.accepted,
  );

  // ── B. The real write probe against a genuinely read-only folder ──────────
  console.log('\nthe real write probe (§21.2, §17.2):');
  const locked = path.join(work, 'Locked', 'RetroArch');
  const lockedCores = path.join(locked, 'cores');
  await mkdir(lockedCores, { recursive: true });
  await writeFile(path.join(locked, 'retroarch.exe'), 'stub');
  await writeFile(path.join(lockedCores, coreDllName('mgba')), Buffer.alloc(512, 3));
  const user = process.env['USERNAME'] ?? '';
  let denied = false;
  try {
    // `WD,AD` — deny creating files and folders, and nothing else. That is the
    // real `C:\Program Files\RetroArch` shape: perfectly readable and listable,
    // just not writable. (A blanket `(W)` deny also blocks the `readdir`, which
    // is a harsher folder than the one this feature is about.)
    execFileSync('icacls', [lockedCores, '/deny', `${user}:(WD,AD)`], { stdio: 'ignore' });
    denied = true;
  } catch {
    denied = false;
  }
  if (denied) {
    const readOnly = await installer.probeInstall(path.join(locked, 'retroarch.exe'));
    check(
      'a folder Windows denies writes to is accepted but not writable',
      readOnly.verdict.accepted && !readOnly.verdict.canInstallCores,
      readOnly.verdict.code,
    );
    check(
      'and it says why, rather than failing later mid-download',
      readOnly.verdict.notes.some((note) => note.kind === 'read-only'),
    );
    check(
      'its cores are still inventoried — it launches games fine',
      readOnly.cores.length === 1,
      `${readOnly.cores.length} cores`,
    );
    try {
      execFileSync('icacls', [lockedCores, '/remove:d', user], { stdio: 'ignore' });
    } catch {
      // Left denied; the temp folder goes away with the run either way.
    }
  } else {
    console.log('  (skipped — icacls could not deny writes on this machine)');
  }

  // ── C. The inventory and the audit (§21.3) ────────────────────────────────
  console.log('\ninventory and audit (§21.3):');
  const installed = await installer.listInstalledCores();
  check(
    'listInstalledCores finds exactly the seeded set, suffix stripped',
    installed
      .map((entry) => entry.core)
      .sort()
      .join(',') === [...seeded].sort().join(','),
    installed.map((entry) => entry.core).join(', '),
  );
  check(
    'each one carries its size and mtime',
    installed.every((entry) => (entry.sizeBytes ?? 0) > 0 && (entry.modifiedAtMs ?? 0) > 0),
  );

  const librarySystems = [
    { system: 'nes', games: 30 },
    { system: 'genesis', games: 12 },
    { system: 'megadrive', games: 8 },
    { system: 'gba', games: 40 },
    { system: 'ps2', games: 3 },
  ];
  const audit = auditCores(installed, librarySystems);
  const nes = audit.rows.find((row) => row.system === 'nes');
  check(
    'a system served by an alternate is covered, and demands no download',
    nes?.coverage === 'covered' && nes.download === undefined && nes.installed[0] === 'nestopia',
    `nes: ${nes?.coverage}`,
  );
  check(
    'one core covering several systems covers all of them',
    audit.rows.filter((row) => row.coverage === 'covered').length === 3,
    `${audit.covered} covered`,
  );
  check(
    'a system with none of its cores installed is the picker’s work',
    audit.rows.find((row) => row.system === 'gba')?.coverage === 'uncovered',
  );
  check('a standalone-only system is never a gap', audit.standalone === 1);
  check(
    'an unmappable installed core is reported, not hidden',
    audit.unrecognised.includes('quicknes'),
    audit.unrecognised.join(', '),
  );
  check(
    'and it is still selectable for a system it plausibly runs (§21.4)',
    coreOptionsFor('nes', installed).includes('quicknes'),
  );

  const plan = plannedCoreDownloads(
    audit.rows
      .filter((row) => row.coverage !== 'standalone')
      .map((row) => ({
        system: row.system,
        core: row.download ?? row.installed[0],
        present: row.download === undefined,
      })),
  );
  check(
    'the download set is deduplicated: 4 systems, 1 download',
    plan.systems === 4 && plan.cores.length === 1 && plan.cores[0] === 'mgba',
    `${plan.systems} systems / ${plan.cores.length} downloads`,
  );

  // ── D. The §21.5 defect ───────────────────────────────────────────────────
  console.log('\nan explicit core choice is honoured (§21.5):');
  check(
    "resolveCore('nes', 'quicknes') returns quicknes",
    resolveCore('nes', 'quicknes') === 'quicknes',
  );
  check('with no override the recommendation still wins', resolveCore('nes') === 'mesen');

  // ── E. Downloading into someone else's install (§21.4, §21.9) ─────────────
  console.log('\ndownloading into the install (§21.4, §21.9):');
  const mgbaDll = coreDllName('mgba');
  const dllBytes = Buffer.concat([Buffer.from('MZ fake mgba '), Buffer.alloc(40_000, 0x42)]);
  const zipPath = path.join(work, `${mgbaDll}.zip`);
  await buildZip(zipPath, mgbaDll, dllBytes);
  const zipBytes = await readFile(zipPath);

  let served = 0;
  const server = createServer((_request, response) => {
    served += 1;
    response.writeHead(200, { 'content-length': String(zipBytes.length) });
    response.end(zipBytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const downloading = new RetroArchInstaller({
    // The injected fetch is the seam smoke-phase13 swaps: every core URL is
    // served by the local file server, so nothing touches the buildbot.
    // Answered as the buildbot, since a redirect to this machine is refused.
    fetch: (async (url: string, init?: { signal?: AbortSignal }) => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const { ok, status, headers, body } = await fetch(`http://127.0.0.1:${port}/core.zip`, init);
      return { ok, status, headers, body, url };
    }) as never,
    settings,
    userDataPath: userData,
    logger: noopLogger,
  });

  const before = await snapshot(install);
  const nestopiaBefore = await readFile(path.join(coresDir, coreDllName('nestopia')));

  // The real thing: the prepare task with the picker's explicit list (task 21.8).
  const root = path.join(work, 'library');
  await mkdir(path.join(root, 'Roms', 'gba'), { recursive: true });
  await writeFile(path.join(root, 'Roms', 'gba', 'Game (USA).gba'), Buffer.alloc(64, 1));
  const indexes = new IndexStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });
  const launch = new LaunchStore({
    fs: nodeLibraryFs,
    indexes,
    settings,
    gamelists: new GamelistStore(nodeLibraryFs, indexes, settings, noopLogger, () => {}),
    installer: downloading,
    userDataPath: userData,
    logger: noopLogger,
    onRunningChanged: () => {},
  });

  const outcome = await launch.prepare({
    rootPath: root,
    systems: librarySystems.map((entry) => entry.system),
    // What the picker chose: fetch mgba, and leave the two covered systems alone.
    cores: [
      { system: 'gba', core: 'mgba' },
      { system: 'nes', core: 'nestopia' },
      { system: 'genesis', core: 'genesis_plus_gx' },
    ],
  });
  check(
    'exactly one core was downloaded',
    outcome.coresInstalled === 1,
    `${outcome.coresInstalled} installed`,
  );
  check('the other two were already present', outcome.coresPresent === 2);
  check('only one request reached the server', served === 1, `${served} requests`);
  check('the core landed in the install’s cores folder', existsSync(path.join(coresDir, mgbaDll)));
  check(
    'and it inflated to the exact bytes',
    (await readFile(path.join(coresDir, mgbaDll))).equals(dllBytes),
  );
  check(
    'an existing .dll was left untouched',
    (await readFile(path.join(coresDir, coreDllName('nestopia')))).equals(nestopiaBefore),
  );

  const after = await snapshot(install);
  const changed = difference(before, after);
  check(
    'nothing outside cores/ was written',
    changed.every((file) => file.startsWith('cores/')),
    changed.join(', ') || 'no other change',
  );
  check(
    'retroarch.cfg, playlists and saves are byte-identical',
    (await readFile(path.join(install, 'retroarch.cfg'), 'utf8')) === 'video_driver = "vulkan"\n' &&
      existsSync(path.join(install, 'playlists', 'Nintendo - NES.lpl')) &&
      (await readFile(path.join(install, 'saves', 'game.srm'), 'utf8')) === 'save',
  );

  // A replace is only ever explicit (§21.9).
  const keptBytes = await readFile(path.join(coresDir, mgbaDll));
  await launch.prepare({
    rootPath: root,
    systems: ['gba'],
    cores: [{ system: 'gba', core: 'mgba' }],
  });
  check(
    'a second run re-downloads nothing',
    served === 1 && (await readFile(path.join(coresDir, mgbaDll))).equals(keptBytes),
    `${served} requests`,
  );
  await launch.prepare({
    rootPath: root,
    systems: ['gba'],
    cores: [{ system: 'gba', core: 'mgba', replace: true }],
  });
  check('an explicit replace does re-download', served === 2, `${served} requests`);

  server.close();
  await once(server, 'close');

  // ── F. Never installing a frontend into someone else's folder (§21.2) ─────
  console.log('\nthe external flag (§21.2):');
  const orphaned = path.join(work, 'Moved');
  await mkdir(path.join(orphaned, 'cores'), { recursive: true });
  await settings.update((current) => ({
    ...current,
    launch: { ...current.launch, retroarchDir: orphaned, retroarchSource: 'external' as const },
  }));
  let refused = false;
  try {
    await downloading.ensureRetroArch();
  } catch (cause) {
    refused = /choose the executable again|switch back/i.test(String(cause));
  }
  check('a missing exe in the user’s own folder is a recovery, not an install', refused);
  check('and nothing was unpacked into it', (await readdir(orphaned)).join(',') === 'cores');

  await rm(work, { recursive: true, force: true }).catch(() => undefined);
  console.log(
    failures === 0 ? '\nAll Phase 21 smoke checks passed.' : `\n${failures} check(s) failed.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error('Phase 21 smoke failed:', cause);
  process.exit(1);
});
