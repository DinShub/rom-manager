/**
 * Phase 15.7 — portable mode + broken-emulator recovery QA against the real fs.
 *
 * The paths the renderer's vitest cannot reach:
 *   A. the *real* writability probe (mkdir + write + unlink) driving
 *      `resolveUserDataDir` to `portable` beside the exe, and to
 *      `portable-fallback` when the target cannot be created (§17.1–§17.2);
 *   B. that redirecting one `userData` path makes every store — settings, index,
 *      log — land under `‹exe dir›/ROM Manager Data/` (§17.3, the whole point of
 *      §17: no store learns about portability);
 *   C. the §17.4 broken-emulator gate through the *real* `LaunchStore`: a custom
 *      `.exe` that is gone and a user-set RetroArch folder with no `retroarch.exe`
 *      both refuse with `emulator-path-invalid` (carrying the missing path), kept
 *      distinct from managed RetroArch simply not being downloaded
 *      (`needs-preparation`), while a healthy custom emulator still launches.
 *
 * It downloads nothing and spawns only a copy of the Node executable as a stand-in
 * emulator. The one manual residue (build the portable exe, run it from a USB /
 * quarantined folder, break a live emulator path) stays with 11.7's clean-machine
 * install, per task 15.7.
 *
 * Bundled and run by `scripts/smoke-phase15.mjs`.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LaunchStore } from '../electron/launch/launch-store';
import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { GamelistStore } from '../electron/library/gamelist-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { createLogger } from '../electron/logger';
import { SettingsStore } from '../electron/settings-store';
import { PORTABLE_DATA_DIRNAME, resolveUserDataDir } from '../src/shared/app/portable';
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

/** The real writability probe `main.ts` injects (§17.2). */
function probeWritable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, '.write-probe');
    writeFileSync(marker, '');
    rmSync(marker, { force: true });
    return true;
  } catch {
    return false;
  }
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
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p15-'));
  const exeDir = path.join(work, 'Portable Apps', 'ROM Manager'); // stands in for PORTABLE_EXECUTABLE_DIR
  await mkdir(exeDir, { recursive: true });
  const defaultUserData = path.join(work, 'appdata-default'); // stands in for %APPDATA%\rom-manager

  // ── A. Resolver + real probe (§17.1–§17.2) ────────────────────────────────
  console.log('portable resolution (real writability probe):');
  const portable = resolveUserDataDir({
    portableDir: exeDir,
    defaultUserData,
    dataDirName: PORTABLE_DATA_DIRNAME,
    probeWritable,
  });
  const userData = portable.dir;
  check('a writable exe folder resolves to portable', portable.mode === 'portable', portable.mode);
  check(
    'data dir is ‹exe dir›/ROM Manager Data',
    userData === path.join(exeDir, PORTABLE_DATA_DIRNAME),
    userData,
  );
  check('the probe created the data dir beside the exe', existsSync(userData));

  // Unwritable target → fall back to %APPDATA%, never refuse to start (§17.2).
  // A file where the folder should go makes the mkdir fail for real.
  const blocker = path.join(work, 'blocker');
  await writeFile(blocker, 'not a directory');
  const fallback = resolveUserDataDir({
    portableDir: blocker,
    defaultUserData,
    dataDirName: PORTABLE_DATA_DIRNAME,
    probeWritable,
  });
  check(
    'an unwritable exe folder falls back',
    fallback.mode === 'portable-fallback',
    fallback.mode,
  );
  check('the fallback uses the default %APPDATA% location', fallback.dir === defaultUserData);
  check(
    'nothing was written under the unwritable target',
    !existsSync(path.join(blocker, PORTABLE_DATA_DIRNAME)),
  );

  // ── B. Every store lands beside the exe (§17.3) ───────────────────────────
  console.log('\nall data beside the exe (one userData redirect moves every store):');
  // The real logger writes exactly where main.ts points it.
  const logger = createLogger(userData, false);
  logger.info('smoke: portable start');

  const settings = new SettingsStore(userData, noopLogger);
  await settings.update((current) => ({ ...current, watchLibrary: !current.watchLibrary }));

  // A throwaway library + a saved index under the portable userData.
  const root = path.join(work, 'library');
  await mkdir(path.join(root, 'Roms', 'gba'), { recursive: true });
  const gbaRom = path.join(root, 'Roms', 'gba', 'Test Game (USA).gba');
  await writeFile(gbaRom, Buffer.alloc(1024, 1));
  const indexes = new IndexStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });

  check(
    'settings.json is written under ROM Manager Data',
    existsSync(path.join(userData, 'settings.json')),
  );
  const indexDir = path.join(userData, 'indexes');
  check(
    'the library index is written under ROM Manager Data',
    existsSync(indexDir) && readdirSync(indexDir).some((name) => name.endsWith('.json')),
  );
  check(
    'the log file is written under ROM Manager Data',
    existsSync(path.join(userData, 'logs', 'main.log')),
  );

  // ── C. Broken-emulator recovery gate (§17.4, task 15.4) ───────────────────
  console.log('\nbroken-emulator recovery (real LaunchStore):');
  const gamelists = new GamelistStore(nodeLibraryFs, indexes, settings, noopLogger, () => {});
  const installer = new RetroArchInstaller({
    fetch: async () => new Response(Buffer.alloc(0)) as never, // never actually called here
    settings,
    userDataPath: userData,
    logger: noopLogger,
  });
  const launch = new LaunchStore({
    fs: nodeLibraryFs,
    indexes,
    settings,
    gamelists,
    installer,
    userDataPath: userData,
    logger: noopLogger,
    onRunningChanged: () => {},
  });
  const playGba = () => launch.play({ rootPath: root, system: 'gba', romPath: gbaRom });

  // C1 — a custom emulator whose executable is gone (returns, no longer throws).
  const ghost = path.join(work, 'no-such-dir', 'ghost.exe'); // absolute, nonexistent
  await settings.update((current) => ({
    ...current,
    launch: {
      defaultKind: 'custom',
      emulators: {
        gba: { system: 'gba', kind: 'custom', executablePath: ghost, argsTemplate: '%ROM%' },
      },
    },
  }));
  const missingCustom = await playGba();
  check('a missing custom .exe is refused, not thrown', missingCustom.launched === false);
  check('  reason is emulator-path-invalid', missingCustom.reason === 'emulator-path-invalid');
  check('  the refusal names the custom kind', missingCustom.emulator?.kind === 'custom');
  check(
    '  the refusal carries the missing path',
    missingCustom.emulator?.path !== undefined && missingCustom.emulator.path.includes('ghost.exe'),
  );

  // C2 — a user-set RetroArch folder with no retroarch.exe (distinct from managed).
  const raUserDir = path.join(work, 'my-retroarch'); // a real folder the user picked…
  await mkdir(raUserDir, { recursive: true }); // …that is not actually a RetroArch install
  await settings.update((current) => ({
    ...current,
    launch: {
      defaultKind: 'retroarch',
      retroarchDir: raUserDir,
      emulators: { gba: { system: 'gba', kind: 'retroarch' } },
    },
  }));
  const brokenRaDir = await playGba();
  check('a dead user RetroArch folder is refused', brokenRaDir.launched === false);
  check('  reason is emulator-path-invalid', brokenRaDir.reason === 'emulator-path-invalid');
  check('  the refusal names the retroarch kind', brokenRaDir.emulator?.kind === 'retroarch');
  check(
    '  the refusal carries the dead folder',
    brokenRaDir.emulator?.path !== undefined && brokenRaDir.emulator.path.includes('my-retroarch'),
  );

  // C3 — managed RetroArch merely not downloaded: needs-preparation, NOT invalid.
  await settings.update((current) => ({
    ...current,
    launch: { defaultKind: 'retroarch', emulators: { gba: { system: 'gba', kind: 'retroarch' } } },
  }));
  const notDownloaded = await playGba();
  check(
    'managed-not-downloaded stays needs-preparation, not a broken path',
    notDownloaded.launched === false && notDownloaded.reason === 'needs-preparation',
    String(notDownloaded.reason),
  );

  // C4 — a healthy custom emulator still launches (the gate did not break the ok path).
  const marker = path.join(work, 'played.txt');
  const emulatorScript = path.join(work, 'fake-emulator.js');
  await writeFile(
    emulatorScript,
    `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv[2] ?? '');`,
  );
  await settings.update((current) => ({
    ...current,
    launch: {
      defaultKind: 'custom',
      emulators: {
        gba: {
          system: 'gba',
          kind: 'custom',
          executablePath: process.execPath,
          argsTemplate: `${JSON.stringify(emulatorScript)} %ROM%`,
        },
      },
    },
  }));
  const healthy = await playGba();
  check('a healthy custom emulator launches', healthy.launched === true);
  const exited = await waitUntil(() => launch.listRunning().length === 0);
  check('the running set clears on exit', exited);
  check('the emulator actually ran (marker written)', existsSync(marker));

  await rm(work, { recursive: true, force: true }).catch(() => undefined);

  console.log('');
  if (failures === 0) {
    console.log('Phase 15.7 portable + recovery QA: all checks passed.');
  } else {
    console.error(`Phase 15.7 portable + recovery QA: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
