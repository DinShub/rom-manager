/**
 * Phase 23 — RetroArch integration depth, against the real filesystem (task 23.5).
 *
 * Phase 21 verified "I already have RetroArch" for an install laid out the way
 * §21 assumed. This drives the three cases that are not:
 *
 * - **A moved `libretro_directory`** (23.1) — the live bug. An install whose
 *   cores were moved used to read as *empty*, which meant re-downloading into a
 *   folder RetroArch never opens. Both the real `:\cores` token a stock Windows
 *   install writes and a genuinely relocated folder are exercised here.
 * - **An `info/` folder** (23.3) — labels only, and, more importantly, an
 *   install with **no** `info/` and **no** config behaving byte-for-byte as it
 *   did in Phase 21. That is the acceptance test, not a footnote.
 * - **The elevated batch move** (23.4) — the plan, and the generated PowerShell
 *   run **for real but unelevated** into a writable folder, so the script itself
 *   is proven without a UAC prompt. Only the `Start-Process -Verb RunAs` wrapper
 *   stays manual, with 22.5.
 *
 * It finishes against the real RetroArch on this machine when there is one,
 * read-only, because a stock install's own config is the best fixture there is.
 *
 * Bundled and run by `scripts/smoke-phase23.mjs`; no `electron` runtime needed.
 */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { moveCoresElevated } from '../electron/launch/elevated-move';
import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { SettingsStore } from '../electron/settings-store';
import { ZipWriter } from '../electron/zip/zip-writer';
import { labelFor } from '../src/shared/launch/core-info';
import { elevatedMoveScript, planElevatedInstall } from '../src/shared/launch/elevated-install';
import type { StagedCore } from '../src/shared/launch/elevated-install';
import { coreDllName } from '../src/shared/launch/retroarch';
import {
  coreInfoDirFor,
  coresDirFor,
  parseRetroArchConfig,
  systemDirFor,
} from '../src/shared/launch/retroarch-config';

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

/** Every file under a folder with its size — the "nothing else changed" snapshot. */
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

/** The real `mgba_libretro.info`, trimmed — what RetroArch actually ships. */
const MGBA_INFO = [
  '# Software Information',
  'display_name = "Nintendo - Game Boy Advance (mGBA)"',
  'authors = "endrift"',
  'corename = "mGBA"',
  'license = "MPLv2.0"',
  '',
  '# Hardware Information',
  'manufacturer = "Nintendo"',
  'systemname = "Game Boy/Game Boy Color/Game Boy Advance"',
].join('\r\n');

interface FakeInstall {
  readonly root: string;
  readonly installer: RetroArchInstaller;
  readonly settings: SettingsStore;
  readonly userData: string;
}

/** A stub third-party install: an exe, a config (or none), and a cores folder. */
async function makeInstall(
  work: string,
  name: string,
  options: {
    readonly config?: string;
    readonly coresIn?: string;
    readonly cores?: readonly string[];
    readonly info?: Readonly<Record<string, string>>;
    readonly fetch?: unknown;
  } = {},
): Promise<FakeInstall> {
  const root = path.join(work, name);
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'retroarch.exe'), 'stub');
  if (options.config !== undefined) {
    await writeFile(path.join(root, 'retroarch.cfg'), options.config, 'utf8');
  }
  const coresDir = options.coresIn ?? path.join(root, 'cores');
  await mkdir(coresDir, { recursive: true });
  for (const core of options.cores ?? []) {
    await writeFile(path.join(coresDir, coreDllName(core)), Buffer.alloc(2048, 7));
  }
  if (options.info !== undefined) {
    const infoDir = path.join(root, 'info');
    await mkdir(infoDir, { recursive: true });
    for (const [fileName, text] of Object.entries(options.info)) {
      await writeFile(path.join(infoDir, fileName), text, 'utf8');
    }
  }
  const userData = path.join(work, `${name}-userData`);
  await mkdir(userData, { recursive: true });
  const settings = new SettingsStore(userData, noopLogger);
  await settings.update((current) => ({
    ...current,
    launch: { ...current.launch, retroarchDir: root, retroarchSource: 'external' as const },
  }));
  const installer = new RetroArchInstaller({
    fetch: (options.fetch ??
      (async () => {
        throw new Error('no network in this section');
      })) as never,
    settings,
    userDataPath: userData,
    logger: noopLogger,
  });
  return { root, installer, settings, userData };
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p23-'));
  console.log('Phase 23 — RetroArch integration depth');

  // ── A. A genuinely moved cores folder (23.1) ──────────────────────────────
  console.log('\nA moved libretro_directory (§22.4) — the live bug');
  const movedCores = path.join(work, 'elsewhere', 'my cores');
  await mkdir(movedCores, { recursive: true });
  // Written the way RetroArch writes them: the path verbatim between quotes.
  // This used to double every backslash, which only "worked" because the
  // parser wrongly unescaped them (review 2026-12, M21).
  const moved = await makeInstall(work, 'moved-install', {
    config: `video_driver = "vulkan"\nlibretro_directory = "${movedCores}"\nsystem_directory = "${path.join(work, 'my-bios')}"\n`,
    coresIn: movedCores,
    cores: ['mgba', 'snes9x'],
  });
  await mkdir(path.join(work, 'my-bios'), { recursive: true });

  const movedProbe = await moved.installer.probeInstall(path.join(moved.root, 'retroarch.exe'));
  check(
    'the install verifies rather than reading as empty',
    movedProbe.verdict.code === 'ok',
    movedProbe.verdict.code,
  );
  check(
    'its cores folder is the configured one',
    movedProbe.coresDir === movedCores,
    movedProbe.coresDir,
  );
  check(
    'and the cores in it are found',
    movedProbe.cores
      .map((core) => core.core)
      .sort()
      .join(',') === 'mgba,snes9x',
    movedProbe.cores.map((core) => core.core).join(', '),
  );
  check('listInstalledCores agrees', (await moved.installer.listInstalledCores()).length === 2);
  check(
    'a core path points into the moved folder, not <root>/cores',
    (await moved.installer.coreDllPath('mgba')) === path.join(movedCores, coreDllName('mgba')),
    String(await moved.installer.coreDllPath('mgba')),
  );
  check('and it is reported as present, not missing', await moved.installer.isCorePresent('mgba'));
  check(
    'RetroArch’s own BIOS folder is reported for the §22.4 offer',
    movedProbe.systemDir === path.join(work, 'my-bios'),
    movedProbe.systemDir ?? '(none)',
  );
  check(
    'and it is offered only when it exists',
    (await moved.installer.configuredSystemDir()) === path.join(work, 'my-bios'),
  );

  // ── B. The `:` token a stock Windows install actually writes ──────────────
  console.log('\nThe ":" base-directory token, as RetroArch writes it');
  const token = await makeInstall(work, 'token-install', {
    config: 'libretro_directory = ":\\cores"\nlibretro_info_path = ":\\info"\n',
    cores: ['mgba'],
    info: { 'mgba_libretro.info': MGBA_INFO },
  });
  const tokenProbe = await token.installer.probeInstall(path.join(token.root, 'retroarch.exe'));
  check(
    ':\\cores resolves to the install’s own cores folder',
    tokenProbe.coresDir === path.join(token.root, 'cores'),
    tokenProbe.coresDir,
  );
  check(
    'so the core there is found',
    tokenProbe.cores.length === 1,
    tokenProbe.cores[0]?.core ?? '(none)',
  );
  check(
    'and :\\info resolves the same way',
    coreInfoDirFor(token.root, parseRetroArchConfig('libretro_info_path = ":\\info"')) ===
      path.join(token.root, 'info'),
  );

  // ── C. Labels, and the install that has none (23.3) ───────────────────────
  console.log('\nCore labels from info/*.info (§22.2) — and no info/ at all');
  const labels = await token.installer.readCoreInfo(token.root);
  check(
    'the display name is read from the install’s own file',
    labelFor('mgba', labels) === 'Nintendo - Game Boy Advance (mGBA)',
    labelFor('mgba', labels),
  );
  check('a core with no info file keeps its basename', labelFor('quicknes', labels) === 'quicknes');

  const plain = await makeInstall(work, 'plain-install', { cores: ['mgba', 'nestopia'] });
  const plainProbe = await plain.installer.probeInstall(path.join(plain.root, 'retroarch.exe'));
  check(
    'an install with no retroarch.cfg uses <root>/cores exactly as Phase 21 did',
    plainProbe.coresDir === path.join(plain.root, 'cores'),
    plainProbe.coresDir,
  );
  check('its verdict is unchanged', plainProbe.verdict.code === 'ok');
  check('its cores are found', plainProbe.cores.length === 2);
  check('it offers no BIOS folder, because it names none', plainProbe.systemDir === undefined);
  const plainLabels = await plain.installer.readCoreInfo(plain.root);
  check(
    'and with no info/ folder every label is the basename — the acceptance test',
    Object.keys(plainLabels).length === 0 &&
      labelFor('mgba', plainLabels) === 'mgba' &&
      labelFor('nestopia', plainLabels) === 'nestopia',
  );

  // A truncated config must change nothing at all.
  const broken = await makeInstall(work, 'broken-install', {
    config: 'video_driver = "vulkan"\nlibretro_direc',
    cores: ['mgba'],
  });
  const brokenProbe = await broken.installer.probeInstall(path.join(broken.root, 'retroarch.exe'));
  check(
    'a truncated config changes no verdict and no path (§22.4)',
    brokenProbe.verdict.code === 'ok' && brokenProbe.coresDir === path.join(broken.root, 'cores'),
  );

  // ── D. The elevated batch move (23.4) ─────────────────────────────────────
  console.log('\nInstalling into a read-only install as administrator (§22.3)');
  const coreBytes = Buffer.alloc(4096, 42);
  const zipPath = path.join(work, 'core.zip');
  await buildZip(zipPath, coreDllName('mgba'), coreBytes);
  const server = createServer((_request, response) => {
    void readFile(zipPath).then((bytes) => {
      response.writeHead(200, { 'content-length': String(bytes.length) });
      response.end(bytes);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  const target = await makeInstall(work, 'elevated-install', {
    cores: ['nestopia'],
    // Answered as the buildbot, since a redirect to this machine is refused.
    fetch: async (url: string, init?: { signal?: AbortSignal }) => {
      const { ok, status, headers, body } = await fetch(`http://127.0.0.1:${port}/core.zip`, init);
      return { ok, status, headers, body, url };
    },
  });
  const before = await snapshot(target.root);
  const stagedCore = await target.installer.stageCore('mgba');
  check('a staged core downloads without touching the install', stagedCore !== undefined);
  check(
    'the install is byte-for-byte unchanged while it waits',
    difference(before, await snapshot(target.root)).length === 0,
  );
  check(
    'and the file sits in the app’s own folder',
    stagedCore !== undefined && stagedCore.stagedPath.startsWith(target.userData),
    stagedCore?.stagedPath ?? '(none)',
  );

  const targetCores = target.installer.coresDir(target.root);
  const plan = planElevatedInstall(targetCores, [
    stagedCore as StagedCore,
    // Already installed and not marked Replace: must be skipped, elevated or not.
    {
      core: 'nestopia',
      stagedPath: 'ignored',
      fileName: coreDllName('nestopia'),
      present: true,
      sha256: '',
    },
  ]);
  check(
    'the plan moves the new core only',
    plan.moves.length === 1 && plan.moves[0]?.core === 'mgba',
  );
  check(
    'and skips the one already installed (§21.4 holds under elevation)',
    plan.skipped.length === 1 && plan.skipped[0]?.reason === 'already-installed',
  );

  // A declined UAC prompt: nothing written, downloads kept.
  const declined = await moveCoresElevated(plan, {
    // The launcher exits 1223 (ERROR_CANCELLED) on a declined prompt, read from
    // the Win32 error number rather than the localised message (review 2026-12).
    run: async () => ({ code: 1223, stderr: '' }),
  });
  check('a declined prompt is reported as declined, not failed', declined.status === 'declined');
  check(
    'nothing was written, so the staged core is still there',
    existsSync((stagedCore as StagedCore).stagedPath) &&
      !existsSync(path.join(targetCores, coreDllName('mgba'))),
  );

  const failed = await moveCoresElevated(plan, {
    run: async () => ({ code: 1, stderr: 'Access to the path is denied.' }),
  });
  check('a real failure is reported as failed, with its detail', failed.status === 'failed');

  // The generated script itself, run for real — unelevated, into a folder this
  // process may write. Only `Start-Process -Verb RunAs` stays manual (22.5).
  const encoded = Buffer.from(elevatedMoveScript(plan), 'utf16le').toString('base64');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const landed = path.join(targetCores, coreDllName('mgba'));
  check('the generated PowerShell really moves the core into place', existsSync(landed));
  check(
    'the moved file is byte-identical to what was downloaded',
    existsSync(landed) && (await readFile(landed)).equals(coreBytes),
  );
  check(
    'the core that was already there is untouched',
    (await stat(path.join(targetCores, coreDllName('nestopia')))).size === 2048,
  );
  const after = await snapshot(target.root);
  check(
    'and the only change to the whole install is that one dll',
    difference(before, after).join(', ') === `cores/${coreDllName('mgba')}`,
    difference(before, after).join(', ') || '(nothing)',
  );
  server.close();

  // ── E. The real install on this machine, read-only ────────────────────────
  const real = process.env['ROM_MANAGER_REAL_RETROARCH']?.trim() || 'C:\\RetroArch-Win64';
  console.log('\nA real RetroArch on this machine (read-only)');
  if (!existsSync(path.join(real, 'retroarch.cfg'))) {
    console.log('  · skipped: no install found (set ROM_MANAGER_REAL_RETROARCH)');
  } else {
    console.log(`  · ${real}`);
    const text = await readFile(path.join(real, 'retroarch.cfg'), 'utf8');
    const config = parseRetroArchConfig(text);
    const keys = Object.keys(config.values).length;
    check('its config parses in full', keys > 100, `${keys} keys`);
    const cores = coresDirFor(real, config);
    check(
      'and resolves to a real cores folder',
      existsSync(cores),
      `${config.values['libretro_directory'] ?? '(unset)'} → ${cores}`,
    );
    const systemDir = systemDirFor(real, config);
    check(
      'its system_directory resolves to a real folder when set',
      systemDir === undefined || existsSync(systemDir),
      systemDir ?? '(unset)',
    );
    const infoDir = coreInfoDirFor(real, config);
    if (existsSync(infoDir)) {
      const installer = (await makeInstall(work, 'real-probe', {})).installer;
      const info = await installer.readCoreInfo(real);
      const named = Object.values(info).filter((entry) => entry.displayName !== undefined).length;
      check('its info/ folder yields real display names', named > 50, `${named} labelled cores`);
      const sample = Object.keys(info).find((core) => info[core]?.displayName !== undefined);
      if (sample !== undefined) {
        console.log(`  · e.g. ${sample} → ${labelFor(sample, info)}`);
      }
    } else {
      console.log('  · no info/ folder here — labels fall back to basenames, as they must');
    }
  }

  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((cause) => {
  console.error('smoke-phase23 crashed:', cause);
  process.exit(1);
});
