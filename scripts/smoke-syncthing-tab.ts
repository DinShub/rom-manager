/**
 * The Syncthing tab against real daemons — two of them, started here in a
 * temporary folder, so every change the tab can make is checked by asking
 * Syncthing what it now has rather than by reading back what was sent.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SyncStore } from '../electron/sync/sync-store';
import { SyncthingConsole } from '../electron/sync/syncthing-console';
import { SyncthingRemotes } from '../electron/sync/syncthing-remotes';
import { defaultSettings } from '../src/shared/settings/settings';
import type {
  SyncthingAction,
  SyncthingActionResult,
  SyncthingOverview,
} from '../src/shared/sync/syncthing-overview';

const BIN = process.env['SYNCTHING_BIN'] ?? 'syncthing';
let failures = 0;

function check(label: string, condition: boolean, detail = ''): void {
  console.log(
    `  ${condition ? '✓' : '✗'} ${label}${condition || detail === '' ? '' : ` — ${detail}`}`,
  );
  failures += condition ? 0 : 1;
}

const work = mkdtempSync(path.join(tmpdir(), 'syncthing-tab-'));
const daemons: ChildProcess[] = [];

interface Daemon {
  readonly api: (method: string, url: string, body?: unknown) => Promise<any>;
  readonly id: string;
  readonly key: string;
}

async function start(home: string, gui: number, port: number): Promise<Daemon> {
  mkdirSync(home, { recursive: true });
  execFileSync(BIN, ['generate', `--home=${home}`, '--no-default-folder'], { stdio: 'pipe' });
  const file = path.join(home, 'config.xml');
  // Loopback only, and quiet: nothing here should announce itself or find anyone.
  writeFileSync(
    file,
    readFileSync(file, 'utf8')
      .replace(/<address>127\.0\.0\.1:\d+<\/address>/, `<address>127.0.0.1:${gui}</address>`)
      .replace(
        /<listenAddress>.*?<\/listenAddress>/,
        `<listenAddress>tcp://127.0.0.1:${port}</listenAddress>`,
      )
      .replace(/<(global|local)AnnounceEnabled>true/g, '<$1AnnounceEnabled>false')
      .replace('<relaysEnabled>true', '<relaysEnabled>false')
      .replace('<natEnabled>true', '<natEnabled>false')
      .replace(/<reconnectionIntervalS>\d+/, '<reconnectionIntervalS>5'),
  );
  const key = /<apikey>(.*?)<\/apikey>/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
  daemons.push(
    spawn(BIN, ['serve', `--home=${home}`, '--no-browser', '--no-restart'], {
      stdio: 'ignore',
      env: { ...process.env, STNOUPGRADE: '1' },
    }),
  );
  const api = async (method: string, url: string, body?: unknown): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${gui}${url}`, {
      method,
      headers: { 'X-API-Key': key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return text === '' ? undefined : JSON.parse(text);
  };
  await until(async () => (await api('GET', '/rest/system/status'))?.myID !== undefined);
  return { api, key, id: (await api('GET', '/rest/system/status')).myID };
}

async function until(test: () => Promise<boolean>, seconds = 20): Promise<boolean> {
  const end = Date.now() + seconds * 1_000;
  while (Date.now() < end) {
    if (await test().catch(() => false)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function main(): Promise<void> {
  try {
    execFileSync(BIN, ['--version'], { stdio: 'pipe' });
  } catch {
    console.log('  — skipped: no Syncthing binary (set SYNCTHING_BIN)');
    return;
  }

  const [pc, handheld] = await Promise.all([
    start(path.join(work, 'pc', '.config', 'syncthing'), 28384, 28000),
    start(path.join(work, 'handheld'), 28385, 28001),
  ]);
  // The locator looks under these; point all of them at the daemon made here.
  delete process.env['LOCALAPPDATA'];
  delete process.env['APPDATA'];
  process.env['USERPROFILE'] = path.join(work, 'pc');
  process.env['HOME'] = path.join(work, 'pc');

  let current = defaultSettings();
  const settings: any = {
    read: async () => current,
    update: async (change: (value: typeof current) => typeof current) =>
      (current = change(current)),
  };
  const logger: any = { info() {}, warn() {}, debug() {}, error() {}, child: () => logger };
  const sync = new SyncStore({
    settings,
    logger,
    fetch: fetch as any,
    userDataPath: work,
    indexes: undefined as any,
  });
  // Reversible, and nothing like the plain text, which is all this needs to show.
  const cipher = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(Buffer.from(text).toString('base64')),
    decryptString: (bytes: Buffer) => Buffer.from(bytes.toString(), 'base64').toString(),
  };
  const newRemotes = (): SyncthingRemotes =>
    new SyncthingRemotes({ userDataPath: work, cipher, logger });
  const tab = new SyncthingConsole({ sync, remotes: newRemotes(), settings, logger });
  const act = async (action: SyncthingAction): Promise<SyncthingActionResult> => {
    const result = await tab.act(action);
    if (!result.ok) {
      console.log(`    (${action.kind}: ${result.message})`);
    }
    return result;
  };

  const pushes: SyncthingOverview[] = [];
  tab.watch((overview) => pushes.push(overview));

  console.log('\nFolders and devices');
  const savesPath = path.join(work, 'pc-saves');
  mkdirSync(savesPath);
  writeFileSync(path.join(savesPath, 'game.srm'), 'save');
  let view = (
    await act({
      kind: 'add-folder',
      label: 'Saves',
      path: savesPath,
      type: 'sendreceive',
      keepOldCopies: true,
      deviceIds: [],
    })
  ).overview;
  const folderId = view.folders[0]?.id ?? '';
  check(
    'a new folder appears, keeping old copies',
    view.folders[0]?.settings.versioning.keep === 10,
  );
  check(
    'the same path is refused twice',
    !(
      await tab.act({
        kind: 'add-folder',
        label: 'Again',
        path: savesPath,
        type: 'sendreceive',
        keepOldCopies: false,
        deviceIds: [],
      })
    ).ok,
  );
  check(
    'a mistyped id is refused',
    !(await tab.act({ kind: 'add-device', deviceId: 'nope', name: '', folderIds: [] })).ok,
  );
  check(
    "this PC's own id is refused",
    !(await tab.act({ kind: 'add-device', deviceId: pc.id, name: '', folderIds: [] })).ok,
  );

  // The handheld knows the PC first, so the PC should be asked about it.
  await handheld.api('POST', '/rest/config/devices', {
    deviceID: pc.id,
    name: 'PC',
    addresses: ['tcp://127.0.0.1:28000'],
  });
  check(
    'a device that wants to connect is shown, without asking',
    await until(async () => pushes.at(-1)?.pendingDevices[0]?.id === handheld.id),
  );
  view = (
    await act({
      kind: 'add-device',
      deviceId: handheld.id.toLowerCase().replace(/-/g, ''),
      name: 'Handheld',
      folderIds: [folderId],
    })
  ).overview;
  check(
    'it can be added and given a folder at once',
    view.folders[0]?.deviceIds[0] === handheld.id,
  );
  check('its request goes away', view.pendingDevices.length === 0);
  check(
    'it shows as connected, with the folder not accepted yet',
    await until(async () => pushes.at(-1)?.devices[0]?.notAccepted[0] === 'Saves'),
  );

  console.log('\nSyncing');
  await handheld.api('POST', '/rest/config/folders', {
    id: folderId,
    label: 'Saves',
    path: path.join(work, 'handheld-saves'),
    devices: [{ deviceID: pc.id }],
  });
  check(
    'a file crosses',
    await until(async () => existsSync(path.join(work, 'handheld-saves', 'game.srm'))),
  );
  check(
    'and the device reads as up to date',
    await until(async () => {
      const device = pushes.at(-1)?.devices[0];
      return device?.percent === 100 && device.notAccepted.length === 0;
    }),
  );

  console.log('\nSettings');
  const pcFolder = async (): Promise<any> => pc.api('GET', `/rest/config/folders/${folderId}`);
  const pcDevice = async (): Promise<any> => pc.api('GET', `/rest/config/devices/${handheld.id}`);
  const before = await pcFolder();
  await act({
    kind: 'edit-folder',
    folderId,
    change: {
      label: 'Game saves',
      rescanSeconds: 600,
      order: 'newestFirst',
      versioning: { kind: 'staggered', keep: 10, days: 30 },
    },
    ignoreLines: ['// mine', '', '*.bak'],
  });
  let folder = await pcFolder();
  check(
    'label, rescan and order',
    folder.label === 'Game saves' &&
      folder.rescanIntervalS === 600 &&
      folder.order === 'newestFirst',
  );
  check(
    'versioning',
    folder.versioning.type === 'staggered' && folder.versioning.params.maxAge === '2592000',
  );
  check(
    'nothing else moved',
    folder.path === before.path &&
      folder.fsWatcherEnabled === before.fsWatcherEnabled &&
      folder.devices.length === 2,
  );
  check(
    'ignore patterns, blank line and all',
    (await tab.ignoreLines(folderId))?.join('|') === '// mine||*.bak',
  );
  await act({
    kind: 'edit-folder',
    folderId,
    change: { versioning: { kind: 'none', keep: 10, days: 0 } },
  });
  folder = await pcFolder();
  check('versioning can be turned off', folder.versioning.type === '');

  await act({
    kind: 'edit-device',
    deviceId: handheld.id,
    change: { name: 'RG35XX', compression: 'always', maxSendKbps: 500, autoAcceptFolders: true },
  });
  const device = await pcDevice();
  check(
    'nickname and device settings',
    device.name === 'RG35XX' &&
      device.compression === 'always' &&
      device.maxSendKbps === 500 &&
      device.autoAcceptFolders === true,
  );
  check('its addresses were left alone', device.addresses.join() === 'dynamic');

  view = (
    await act({ kind: 'edit-pc', change: { name: 'Desk PC', maxRecvKbps: 900, relays: false } })
  ).overview;
  const options = await pc.api('GET', '/rest/config/options');
  check("this PC's name and limits", view.pc?.name === 'Desk PC' && options.maxRecvKbps === 900);

  console.log('\nPausing, unsharing and removing');
  view = (await act({ kind: 'pause-folder', folderId, paused: true })).overview;
  check('a folder pauses', view.folders[0]?.paused === true);
  view = (await act({ kind: 'pause-folder', folderId, paused: false })).overview;
  check('and resumes', view.folders[0]?.paused === false);
  view = (await act({ kind: 'pause-device', deviceId: handheld.id, paused: true })).overview;
  check('a device pauses', view.devices[0]?.paused === true);
  view = (await act({ kind: 'pause-device', deviceId: handheld.id, paused: false })).overview;
  check('and resumes', view.devices[0]?.paused === false);
  check('a rescan is accepted', (await act({ kind: 'rescan-folder', folderId })).ok);

  // An encrypted share has a password only Syncthing's config holds.
  const other = (await pc.api('GET', `/rest/config/folders/${folderId}`)).devices;
  await pc.api('PATCH', `/rest/config/folders/${folderId}`, {
    devices: other.map((entry: any) =>
      entry.deviceID === handheld.id ? { ...entry, encryptionPassword: 'secret' } : entry,
    ),
  });
  await act({ kind: 'share-folder', folderId, deviceId: handheld.id, shared: true });
  check(
    'sharing keeps an existing password',
    (await pcFolder()).devices.some((entry: any) => entry.encryptionPassword === 'secret'),
  );
  view = (await act({ kind: 'share-folder', folderId, deviceId: handheld.id, shared: false }))
    .overview;
  check('a folder can be unshared', view.folders[0]?.deviceIds.length === 0);

  // Now the other way round: the handheld offers a folder.
  mkdirSync(path.join(work, 'roms'));
  await handheld.api('POST', '/rest/config/folders', {
    id: 'roms',
    label: 'Roms',
    path: path.join(work, 'roms'),
    devices: [{ deviceID: pc.id }],
  });
  await act({ kind: 'edit-device', deviceId: handheld.id, change: { autoAcceptFolders: false } });
  check(
    'an offered folder is shown',
    await until(
      async () => pushes.at(-1)?.pendingFolders.some((offer) => offer.id === 'roms') === true,
    ),
  );
  view = (await act({ kind: 'dismiss-folder', folderId: 'roms', deviceId: handheld.id })).overview;
  check('and can be put off', !view.pendingFolders.some((offer) => offer.id === 'roms'));

  current = { ...current, sync: { ...current.sync, deviceIds: [handheld.id] } };
  view = (await act({ kind: 'remove-device', deviceId: handheld.id })).overview;
  check(
    'a device is removed, and forgotten by the app',
    view.devices.length === 0 && current.sync.deviceIds.length === 0,
  );
  check(
    'the removed device asks again',
    await until(async () => pushes.at(-1)?.pendingDevices[0]?.id === handheld.id),
  );
  view = (await act({ kind: 'dismiss-device', deviceId: handheld.id })).overview;
  check('and can be put off', view.pendingDevices.length === 0);
  view = (await act({ kind: 'remove-folder', folderId })).overview;
  check(
    'a folder is removed and its files are not',
    !view.folders.some((entry) => entry.id === folderId) &&
      existsSync(path.join(savesPath, 'game.srm')),
  );

  console.log('\nManaging another machine');
  check('a wrong key is refused', !(await tab.addRemote('127.0.0.1:28385', 'wrong')).ok);
  check('nothing listening is refused', !(await tab.addRemote('127.0.0.1:28399', 'x')).ok);
  check(
    "this PC's own Syncthing is refused",
    !(await tab.addRemote('127.0.0.1:28384', pc.key)).ok && (await tab.remotes()).length === 0,
  );
  const added = await tab.addRemote('127.0.0.1:28385', ` ${handheld.key} `);
  check('it connects over HTTPS', added.ok && added.id === handheld.id, added.message);
  check('its key is not given out', !JSON.stringify(added).includes(handheld.key));
  const file = path.join(work, 'syncthing-remotes.bin');
  check('nor stored in the clear', !readFileSync(file, 'utf8').includes(handheld.key));

  const there = handheld.id;
  const pcBefore = JSON.stringify(await pc.api('GET', '/rest/config'));
  const target = { kind: 'add-folder', label: 'Central', type: 'sendreceive' } as const;
  const more = { keepOldCopies: true, deviceIds: [] };
  check(
    'a relative path there is refused',
    !(await tab.act({ ...target, ...more, path: 'central' }, there)).ok,
  );
  const central = path.join(work, 'central');
  view = (await tab.act({ ...target, ...more, path: central }, there)).overview;
  check(
    'a folder is made there',
    view.remote?.id === there &&
      view.folders.some((entry) => entry.label === 'Central') &&
      (await until(async () => existsSync(central))),
  );
  await tab.act({ kind: 'edit-pc', change: { name: 'Pi' } }, there);
  check('a rename shows in the list', (await tab.remotes())[0]?.name === 'Pi');
  check(
    'and none of it touched this PC',
    JSON.stringify(await pc.api('GET', '/rest/config')) === pcBefore,
  );

  tab.watch((overview) => pushes.push(overview), there);
  check('live updates follow it', await until(async () => pushes.at(-1)?.remote?.id === there));
  tab.watch((overview) => pushes.push(overview));
  check(
    'and come back to this PC',
    await until(async () => pushes.at(-1)?.presence.status === 'ready' && !pushes.at(-1)?.remote),
  );

  check('it is remembered', (await newRemotes().connect(there))?.presence.status === 'ready');
  const saved = readFileSync(file);
  const [entry] = JSON.parse(cipher.decryptString(saved));
  writeFileSync(file, cipher.encryptString(JSON.stringify([{ ...entry, fingerprint: 'AA' }])));
  const changed = (await newRemotes().connect(there))?.presence;
  check(
    'another certificate is refused',
    changed?.status === 'unreachable' && changed.reason.includes('certificate'),
  );
  writeFileSync(file, saved);
  check(
    'and it can be disconnected',
    (await tab.forgetRemote(there)).length === 0 && (await newRemotes().list()).length === 0,
  );
  check(
    'after which nothing can be changed there',
    !(await tab.act({ kind: 'rescan-folder', folderId: 'roms' }, there)).ok,
  );

  daemons[0]?.kill();
  check(
    'Syncthing going away is noticed',
    await until(async () => pushes.at(-1)?.presence.status === 'not-running'),
  );
  tab.unwatch();
}

main()
  .catch((cause) => {
    failures += 1;
    console.error(cause);
  })
  .finally(async () => {
    for (const daemon of daemons) {
      daemon.kill();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} failed.`);
    process.exit(failures === 0 ? 0 : 1);
  });
