/**
 * Phase 20.13 — auto-update QA against a real feed.
 *
 * The path vitest cannot reach: the actual `electron-updater` chain. A throwaway
 * static feed (`latest.yml` + a stand-in "installer") is served over
 * `http://127.0.0.1`, a development build is pointed at it with
 * `dev-app-update.yml` + `forceDevUpdateConfig`, and the whole sequence is driven
 * for real — check → `update-available` → download with progress → **sha512
 * verified** → `update-downloaded` — followed by a feed whose checksum does not
 * match the bytes, which must be rejected rather than handed to an installer.
 *
 * It also guards the two live pipeline defects §20.2 found, which nothing else
 * can see: a release that carries no `latest.yml`, and an artifact whose name on
 * disk differs from the name the metadata points at.
 *
 * Nothing is ever installed: `autoInstallOnAppQuit` is turned off for the run, so
 * the stand-in file is downloaded and verified and then thrown away with the temp
 * folder. The real per-user assisted silent install and relaunch stays the manual
 * residue (§20.11), like 11.7 and 16.12.
 *
 * Runs under **Electron** (not plain node) because that is what `electron-updater`
 * needs; bundled and launched by `scripts/smoke-phase20.mjs`.
 */
import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  FORCE_DEV_UPDATES_ENV,
  createUpdater,
  resolveUpdateAvailability,
} from '../electron/update/updater';
import { SettingsStore } from '../electron/settings-store';
import type { Logger } from '../electron/logger';
import type { UpdateState } from '../src/shared/app/update';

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

/** The sha512-in-base64 form `latest.yml` uses. */
function sha512(bytes: Buffer): string {
  return createHash('sha512').update(bytes).digest('base64');
}

/** Deterministic filler standing in for a ~100 MB installer, at 1/400th the size. */
function standInInstaller(seed: number, size = 256 * 1024): Buffer {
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
  readonly url: string;
  readonly configPath: string;
  requests(): number;
  close(): Promise<void>;
}

/** A static file server over 127.0.0.1 plus the `dev-app-update.yml` pointing at it. */
async function serveFeed(dir: string, name: string): Promise<Feed> {
  await mkdir(dir, { recursive: true });
  let requests = 0;
  const server: Server = createServer((request, response) => {
    requests += 1;
    // electron-updater appends a cache-busting query to the feed URL, so only the
    // path is the file name.
    const requested = new URL(request.url ?? '/', 'http://127.0.0.1');
    const file = path.join(dir, path.basename(decodeURIComponent(requested.pathname)));
    if (!existsSync(file)) {
      response.writeHead(404).end('missing');
      return;
    }
    const size = readFileSync(file).length;
    // Range support matters: electron-updater resumes and probes with ranges.
    response.writeHead(200, { 'content-length': String(size), 'accept-ranges': 'bytes' });
    createReadStream(file).pipe(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}/`;
  const configPath = path.join(dir, `${name}-app-update.yml`);
  await writeFile(
    configPath,
    `provider: generic\nurl: ${url}\nupdaterCacheDirName: rom-manager-smoke\n`,
    'utf8',
  );
  return {
    dir,
    url,
    configPath,
    requests: () => requests,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

/** Waits for a predicate, so an un-awaited settings write can be observed. */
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

/** The packaging and CI guards for §20.2's two live defects. */
function checkPipelineConfiguration(): void {
  console.log('\nPackaging and CI (§20.2, §20.12)');
  const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  check(
    'electron-updater is a runtime dependency, so esbuild bundles it into main.js',
    typeof pkg.dependencies?.['electron-updater'] === 'string',
    String(pkg.dependencies?.['electron-updater']),
  );

  const publish = pkg.build?.publish?.[0];
  check(
    'build.publish names the GitHub repository, which is what writes app-update.yml',
    publish?.provider === 'github' &&
      publish?.owner === 'DinShub' &&
      publish?.repo === 'rom-manager',
    `${publish?.provider}:${publish?.owner}/${publish?.repo}`,
  );

  for (const target of ['nsis', 'portable'] as const) {
    const artifactName = String(pkg.build?.[target]?.artifactName ?? '');
    check(
      `${target} artifactName has no space, so disk name = latest.yml url = asset name`,
      artifactName.startsWith('ROM-Manager-') && !artifactName.includes(' '),
      artifactName,
    );
  }

  const workflow = readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'release.yml'),
    'utf8',
  );
  // Two occurrences each: the always-on artifact upload and the tagged release.
  const feedUploads = workflow.split('release/latest.yml').length - 1;
  const blockmapUploads = workflow.split('release/*.blockmap').length - 1;
  check(
    'release.yml uploads latest.yml — without it no release can ever be an update',
    feedUploads >= 2,
    `${feedUploads} references`,
  );
  check(
    'release.yml uploads the blockmap, so a patch update is a few MB not a hundred',
    blockmapUploads >= 2,
    `${blockmapUploads} references`,
  );
  check(
    'electron-builder still runs with --publish never, so it cannot race the release step',
    workflow.includes('--publish never'),
  );
}

async function main(): Promise<void> {
  process.env[FORCE_DEV_UPDATES_ENV] = '1';
  const root = await mkdtemp(path.join(tmpdir(), 'rom-manager-update-'));
  app.setPath('userData', path.join(root, 'userData'));
  await app.whenReady();

  console.log('Phase 20.13 — auto-update smoke');
  checkPipelineConfiguration();

  // --- §20.1: who updates, and who is only told ------------------------------
  console.log('\nWho updates (§20.1)');
  check(
    'a packaged installed build gets the full path',
    resolveUpdateAvailability(true, 'installed').capability === 'full',
  );
  check(
    'a portable build is notify-only',
    resolveUpdateAvailability(true, 'portable').capability === 'notify-only',
  );
  check(
    'a portable build that fell back to %APPDATA% is notify-only too',
    resolveUpdateAvailability(true, 'portable-fallback').capability === 'notify-only',
  );

  const settings = new SettingsStore(path.join(root, 'userData'), noopLogger);

  // --- the feed --------------------------------------------------------------
  // A development build reports Electron's own version, so the feed has to be
  // unambiguously newer than that — hence 999, not 1.3.0.
  const installerName = 'ROM-Manager-999.0.0-x64-setup.exe';
  const installerBytes = standInInstaller(7);
  const feed = await serveFeed(path.join(root, 'feed'), 'good');
  await writeFile(path.join(feed.dir, installerName), installerBytes);
  await writeFile(
    path.join(feed.dir, 'latest.yml'),
    feedYaml(installerName, '999.0.0', sha512(installerBytes), installerBytes.length),
    'utf8',
  );

  // --- §20.1: the notify-only build fetches nothing at all -------------------
  console.log('\nA notify-only build never reaches the network (§20.1)');
  const inert = createUpdater({
    logger: noopLogger,
    settings,
    availability: resolveUpdateAvailability(true, 'portable'),
    currentVersion: '0.0.0',
    onChanged: () => {},
  });
  const inertState = await inert.check(true);
  await inert.download();
  check(
    'its state is unavailable, carrying the portable reason',
    inertState.status === 'unavailable' && inertState.availability.capability === 'notify-only',
    inertState.status === 'unavailable' ? inertState.availability.reason.slice(0, 48) + '…' : '',
  );
  check('and it made no HTTP request at all', feed.requests() === 0, `${feed.requests()} requests`);

  // --- the real chain --------------------------------------------------------
  console.log('\nThe real chain: check → available → download → verified → ready (§20.13)');
  const states: UpdateState[] = [];
  const updater = createUpdater({
    logger: noopLogger,
    settings,
    availability: resolveUpdateAvailability(true, 'installed'),
    currentVersion: '0.0.0',
    onChanged: (state) => states.push(state),
  });
  // The smoke downloads and verifies; it never installs. Without this, quitting
  // would hand the stand-in file to Windows as if it were the real setup.
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.updateConfigPath = feed.configPath;
  // The updater alone knows where it cached the file — asked directly rather than
  // rebuilt from its cache-directory rules, which are its business, not ours.
  let downloadedPath: string | undefined;
  autoUpdater.on('update-downloaded', (event) => {
    downloadedPath = event.downloadedFile;
  });

  const afterCheck = await updater.check(true);
  check(
    'the check ran through the checking state',
    states.some((state) => state.status === 'checking'),
  );
  check(
    'the feed reports 999.0.0 as available',
    afterCheck.status === 'available' && afterCheck.version === '999.0.0',
    afterCheck.status,
  );
  check(
    'the available state carries the download size and the release URL',
    afterCheck.status === 'available' &&
      afterCheck.bytes === installerBytes.length &&
      afterCheck.url.endsWith('/releases/tag/v999.0.0'),
    afterCheck.status === 'available' ? `${afterCheck.bytes} bytes` : '',
  );
  const stamped = await waitUntil(
    async () => (await settings.read()).updates.lastCheckedAt !== undefined,
  );
  check(
    'the check time was recorded, so the 6-hour interval has something to compare',
    stamped,
    (await settings.read()).updates.lastCheckedAt ?? 'not recorded',
  );

  const afterDownload = await updater.download();
  const progressStates = states.filter((state) => state.status === 'downloading');
  check(
    'progress was reported while downloading',
    progressStates.some((state) => state.status === 'downloading' && state.received > 0),
    `${progressStates.length} progress states`,
  );
  check(
    'the update ends ready, at the version the feed named',
    afterDownload.status === 'ready' && afterDownload.version === '999.0.0',
    afterDownload.status,
  );

  check(
    'the installer really landed on disk',
    downloadedPath !== undefined && existsSync(downloadedPath),
    downloadedPath ?? 'no downloaded file reported',
  );
  if (downloadedPath !== undefined) {
    const bytes = readFileSync(downloadedPath);
    check(
      'and its sha512 is exactly what latest.yml promised (§20.7)',
      sha512(bytes) === sha512(installerBytes),
      `${(await stat(downloadedPath)).size} bytes`,
    );
  }
  check(
    'an unsigned build is not signature-checked — no publisherName, no check (§20.7)',
    !readFileSync(feed.configPath, 'utf8').includes('publisherName'),
  );

  // --- §20.9: a corrupted download is discarded ------------------------------
  console.log('\nA download whose bytes do not match the feed is rejected (§20.9)');
  const badName = 'ROM-Manager-999.0.1-x64-setup.exe';
  const promised = standInInstaller(11);
  const served = standInInstaller(12); // same length, different bytes
  const badFeed = await serveFeed(path.join(root, 'bad-feed'), 'bad');
  await writeFile(path.join(badFeed.dir, badName), served);
  await writeFile(
    path.join(badFeed.dir, 'latest.yml'),
    feedYaml(badName, '999.0.1', sha512(promised), promised.length),
    'utf8',
  );
  autoUpdater.updateConfigPath = badFeed.configPath;

  // M31 (review 2026-12): a check from `ready` used to run, replacing the ready
  // state with the feed's next answer while the download stayed armed to install
  // on quit. It must be refused — so the corrupted-feed run below needs an
  // updater that has nothing downloaded yet.
  const recheck = await updater.check(true);
  check(
    'a check while an update is ready is refused, and the ready state kept (M31)',
    recheck.status === 'ready' && recheck.version === '999.0.0',
    recheck.status,
  );
  const badStates: UpdateState[] = [];
  const badUpdater = createUpdater({
    logger: noopLogger,
    settings,
    availability: resolveUpdateAvailability(true, 'installed'),
    currentVersion: '0.0.0',
    onChanged: (state) => badStates.push(state),
  });

  const badCheck = await badUpdater.check(true);
  check(
    'the corrupted release still announces itself as available',
    badCheck.status === 'available' && badCheck.version === '999.0.1',
    badCheck.status,
  );
  const badDownload = await badUpdater.download();
  check(
    'the download fails rather than completing',
    badDownload.status === 'failed',
    badDownload.status,
  );
  check(
    'and the reason names the checksum, not something vague',
    badDownload.status === 'failed' &&
      /sha512|checksum/i.test(`${badDownload.error.message} ${badDownload.error.details ?? ''}`),
    badDownload.status === 'failed' ? badDownload.error.message.slice(0, 80) : '',
  );
  check(
    'nothing was ever marked ready from the bad feed',
    !badStates.some((state) => state.status === 'ready'),
  );

  updater.dispose();
  badUpdater.dispose();
  inert.dispose();
  await feed.close();
  await badFeed.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  // electron-updater caches downloads outside userData (`%LOCALAPPDATA%`), so the
  // stand-in installer is cleaned up by hand rather than with the temp folder.
  if (downloadedPath !== undefined) {
    await rm(path.dirname(path.dirname(downloadedPath)), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }

  console.log(
    failures === 0 ? '\nAll Phase 20 smoke checks passed.' : `\n${failures} check(s) failed.`,
  );
  app.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error('Phase 20 smoke failed:', cause);
  app.exit(1);
});
