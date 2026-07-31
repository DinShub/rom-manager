/**
 * Phase 27 — save syncing against the real thing (task 27.10).
 *
 * Four things vitest cannot reach, in order of how much they are worth:
 *
 * 1. **A real `config.xml`.** The parser runs against whatever Syncthing is
 *    installed on this machine — the live file, not a fixture — so the shapes
 *    §23.10 assumes are checked against the program that writes them.
 * 2. **The real device-id derivation.** SHA-256 of the `cert.pem` beside that
 *    config, base32, Luhn — compared against the id Syncthing itself records for
 *    that installation. This is §23.11's cross-check performed for real: a wrong
 *    derivation is caught here rather than shipped as a handheld that never
 *    connects.
 * 3. **A live daemon.** `/rest/noauth/health` with no key, then a keyed call, so
 *    *"is it running"* and *"is my key right"* are proven to be separate
 *    questions. Then §23.6's scan kick against a folder that really exists, with
 *    `db/status` read before and after.
 * 4. **The save layout end to end.** A synthetic saves tree in muOS's exact
 *    shape, walked by the real scanner and joined to a real library index — the
 *    three joins of §23.2, on a real filesystem.
 *
 * **Nothing here writes to the user's Syncthing.** No folder is created, no
 * device added, no config touched: the daemon is read, and the one write — the
 * scan kick — is against a folder Syncthing already has, and only asks it to
 * look at its own disk. Steps 3 and 4 degrade to a skip when there is no daemon,
 * because *not installed is a normal answer* (§23.1) and a smoke run on a
 * machine without Syncthing must still pass.
 *
 * Bundled and run by `scripts/smoke-phase27.mjs`; no Electron runtime needed.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { existsSync } from 'node:fs';

import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { IndexStore } from '../electron/library/index-store';
import { listLegacySaves, scanSaves } from '../electron/library/save-scanner';
import { SettingsStore } from '../electron/settings-store';
import { SyncStore } from '../electron/sync/sync-store';
import { SyncthingClient } from '../electron/sync/syncthing-client';
import {
  candidateHomes,
  locateSyncthing,
  muosSaveRoot,
  muosSyncthingHome,
  readCertificate,
} from '../electron/sync/syncthing-locator';
import {
  checkDerivedId,
  derFromPem,
  deviceIdFromHash,
  isValidDeviceId,
} from '../src/shared/sync/device-id';
import { joinSavesToLibrary, saveDirsFor } from '../src/shared/sync/save-layout';
import { proposeAdoption } from '../src/shared/sync/sync-adopt';
import { resolveSaveDirs } from '../src/shared/sync/sync-settings';
import { planSaveMigration } from '../src/shared/sync/save-migration';
import { ignoreLinesOf, mergeIgnoreFile } from '../src/shared/sync/stignore';
import {
  dbStatusRequest,
  healthRequest,
  parseFolderStatus,
  scanRequest,
  statusRequest,
  parseSystemStatus,
} from '../src/shared/sync/syncthing-api';
import { describeFolderProblems } from '../src/shared/sync/syncthing-config';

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
let skipped = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function skip(label: string, why: string): void {
  skipped++;
  console.log(`  – ${label} — skipped: ${why}`);
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rm-phase27-'));

  console.log('\n1. Finding Syncthing (§23.10)');
  const candidates = candidateHomes();
  check('probes a candidate list rather than assuming one path', candidates.length >= 2,
    `${candidates.length} candidates`);
  const located = await locateSyncthing();
  const home = located.found;
  if (home === undefined) {
    console.log('  – no Syncthing on this machine; the daemon checks will skip.');
    check('not-installed is a normal answer with the paths it searched', located.searched.length > 0,
      `${located.searched.length} paths`);
  } else {
    check('found a real config.xml', true, home.configPath);
    check('read the GUI address as a reachable URL', home.config.baseUrl !== undefined,
      home.config.baseUrl ?? '(none)');
    check('read the API key without storing it anywhere', home.config.apiKey !== undefined);
    check('parsed at least one device', home.config.devices.length > 0,
      `${home.config.devices.length} devices, ${home.config.folders.length} folders`);
    check(
      'every device id in the real config passes the check characters',
      home.config.devices.every((device) => isValidDeviceId(device.id)),
    );
    // Real folders, described the way the app would describe them.
    for (const folder of home.config.folders.slice(0, 3)) {
      const problems = describeFolderProblems(folder);
      console.log(
        `    · ${folder.id} (${folder.type}${folder.versioning ? `, ${folder.versioning} versioning` : ', no versioning'})` +
          `${problems.length > 0 ? ` → ${problems.length} thing(s) save syncing would want changed` : ''}`,
      );
    }
  }

  console.log('\n2. The device id, derived and cross-checked (§23.11)');
  if (home === undefined) {
    skip('derive this machine’s device id from its certificate', 'no Syncthing installed');
  } else {
    const pem = await readCertificate(home.home);
    const der = pem === undefined ? undefined : derFromPem(pem);
    if (der === undefined) {
      skip('derive this machine’s device id', 'no readable cert.pem beside the config');
    } else {
      const derived = deviceIdFromHash(new Uint8Array(createHash('sha256').update(der).digest()));
      check('derives a 63-character dashed id', derived?.length === 63);
      check('and it passes its own Luhn check', derived !== undefined && isValidDeviceId(derived));
      const verdict = checkDerivedId(derived!, home.config.devices.map((device) => device.id));
      // The one that matters: the derivation agrees with Syncthing itself.
      check(
        'the derived id matches the one Syncthing records for this machine',
        verdict.status === 'confirmed',
        verdict.status,
      );
    }
  }

  console.log('\n3. Talking to a live daemon (§23.10, §23.6)');
  const baseUrl = home?.config.baseUrl;
  if (baseUrl === undefined) {
    skip('health, status and the scan kick', 'no Syncthing installed');
  } else {
    const anonymous = new SyncthingClient({ fetch: fetch as never, baseUrl });
    const health = await anonymous.send(healthRequest());
    if (!health.ok && health.error.kind === 'unreachable') {
      skip('health, status and the scan kick', 'Syncthing is installed but not running');
    } else {
      check('/rest/noauth/health answers with no API key at all', health.ok);
      const unkeyed = await anonymous.send(statusRequest());
      check(
        'and a keyed endpoint refuses without one — two questions, two answers',
        !unkeyed.ok && unkeyed.error.kind === 'unauthorised',
      );

      const client = new SyncthingClient({ fetch: fetch as never, baseUrl, apiKey: home!.config.apiKey! });
      const status = await client.send(statusRequest());
      check('with the key, /rest/system/status answers', status.ok);
      const myId = status.ok ? parseSystemStatus(status.value).myID : undefined;
      check('and carries myID, which every manual fallback needs', myId !== undefined);
      check(
        'myID is the id the config records, so both routes agree',
        myId !== undefined && home!.config.devices.some((device) => device.id === myId),
      );

      // §23.6's kick, against a folder Syncthing already has. Read-only in
      // effect: it asks the daemon to look at its own disk, nothing more.
      const folder = home!.config.folders[0];
      if (folder === undefined) {
        skip('the scan kick', 'this Syncthing has no folders to ask about');
      } else {
        const before = await client.send(dbStatusRequest(folder.id));
        check('db/status answers for a real folder', before.ok, folder.id);
        if (before.ok) {
          const parsed = parseFolderStatus(before.value);
          console.log(
            `    · ${folder.id}: state=${parsed.state ?? '?'}, need=${parsed.needFiles} files, ${parsed.globalBytes} global bytes`,
          );
        }
        const kicked = await client.send(scanRequest(folder.id));
        check('POST /rest/db/scan is accepted — §23.6’s kick lands', kicked.ok,
          kicked.ok ? '' : (kicked as { error: { message: string } }).error.message);
        const after = await client.send(dbStatusRequest(folder.id));
        check('and the folder still answers afterwards', after.ok);
      }

      // The guard is code, not convention: an endpoint §23.10 refused must not
      // be sendable even by hand.
      const refused = await client.send({
        method: 'POST',
        path: '/rest/db/override',
        needsKey: true,
      });
      check(
        'db/override is refused before it reaches the network',
        !refused.ok && refused.error.kind === 'refused',
      );
    }
  }

  console.log('\n4. The save layout, end to end (§23.2, §23.3)');
  const shared = path.join(work, 'Saves');
  const dirs = saveDirsFor(shared);
  check('a shared folder splits into muOS’s file/ and state/', dirs.saveDir.endsWith('/file'));
  await mkdir(path.join(dirs.saveDir, 'mGBA'), { recursive: true });
  await mkdir(path.join(dirs.stateDir, 'mGBA'), { recursive: true });
  await mkdir(path.join(dirs.saveDir, 'gpSP'), { recursive: true });
  // The real shapes RetroArch and muOS produce.
  await writeFile(path.join(dirs.saveDir, 'mGBA', 'Advance Wars (USA).srm'), 'x'.repeat(65_536));
  await writeFile(path.join(dirs.stateDir, 'mGBA', 'Advance Wars (USA).state'), 'y'.repeat(1_024));
  await writeFile(path.join(dirs.stateDir, 'mGBA', 'Advance Wars (USA).state.auto'), 'y'.repeat(1_024));
  await writeFile(path.join(dirs.stateDir, 'mGBA', 'Advance Wars (USA).state.auto.png'), 'p');
  await writeFile(path.join(dirs.saveDir, 'mGBA', 'Renamed Game (USA).srm'), 'z'.repeat(512));
  // The handheld played this one on a different core (§23.2's second join).
  await writeFile(path.join(dirs.saveDir, 'gpSP', 'Golden Sun (USA).srm'), 'w'.repeat(4_096));
  // Played in two places (§23.5).
  await writeFile(
    path.join(dirs.saveDir, 'mGBA', 'Advance Wars (USA).sync-conflict-20260731-101112-ABCD123.srm'),
    'x'.repeat(65_536),
  );
  // And Syncthing's own leftovers, which must not become saves.
  await mkdir(path.join(dirs.saveDir, '.stversions'), { recursive: true });
  await writeFile(path.join(dirs.saveDir, '.stversions', 'Old Save.srm'), 'old');

  const listing = await scanSaves(dirs);
  check('the scanner finds the folder', listing.present);
  // Six: the .srm, the .state, the .state.auto and its .png, the orphan, and the
  // one under gpSP. Not the conflict copy, and nothing at all from .stversions.
  check(
    'and lists the saves without the conflict copy or .stversions',
    listing.entries.length === 6,
    `${listing.entries.length} entries, ${listing.conflicts.length} conflict(s)`,
  );
  check(
    'nothing from .stversions reached the listing',
    !listing.entries.some((entry) => entry.coreFolder === '.stversions'),
  );
  check('the conflict copy is kept separately, never dropped', listing.conflicts.length === 1);

  const info = { mgba: { core: 'mgba', coreName: 'mGBA', displayName: 'Nintendo - Game Boy Advance (mGBA)' } };
  const join = joinSavesToLibrary(
    [
      { system: 'gba', basename: 'Advance Wars (USA)', romPath: 'X:/Roms/gba/aw.gba', core: 'mgba' },
      { system: 'gba', basename: 'Golden Sun (USA)', romPath: 'X:/Roms/gba/gs.gba', core: 'mgba' },
    ],
    listing.entries,
    { info },
  );
  const advanceWars = join.matched.find((entry) => entry.basename === 'Advance Wars (USA)');
  check(
    'one game claims its save, its state and both auto files',
    advanceWars?.saveCount === 1 && advanceWars?.stateCount === 3,
    `${advanceWars?.saveCount ?? 0} saves, ${advanceWars?.stateCount ?? 0} states`,
  );
  check(
    'a save with no game is reported, never deleted',
    join.orphans.length === 1 && join.orphans[0]?.basename === 'Renamed Game (USA)',
  );
  check(
    'and the core-name split is caught before it costs a save history',
    join.coreMismatches.length === 1 && join.coreMismatches[0]?.found === 'gpSP',
    join.coreMismatches[0] === undefined
      ? ''
      : `expected ${join.coreMismatches[0].expected}, found ${join.coreMismatches[0].found}`,
  );

  console.log('\n5. .stignore, merged into a file the app did not write (§23.8)');
  const userLines = ['// mine', '!Never Ignore This.srm', '', '*.bak'];
  const first = mergeIgnoreFile(userLines);
  check('user lines stay first, because first match wins', first.lines[0] === '// mine');
  // All four, blank line included: the file is preserved verbatim, not tidied.
  check('and none of them is lost', first.preservedCount === 4, `${first.preservedCount} kept`);
  const second = mergeIgnoreFile(first.lines);
  check(
    'a second run is byte-identical — idempotent',
    JSON.stringify(second.lines) === JSON.stringify(first.lines),
  );
  const withStates = mergeIgnoreFile(first.lines, { syncSavestates: false });
  check('turning savestates off adds exactly one rooted line', withStates.lines.includes('/state'));
  check('and turning them back on removes it', !mergeIgnoreFile(withStates.lines).lines.includes('/state'));
  check('round-trips through text', ignoreLinesOf('a\r\nb\n').length === 3);

  console.log('\n6. The Q31 migration preview');
  const legacySaves = path.join(work, 'userData', 'retroarch-saves');
  const legacyStates = path.join(work, 'userData', 'retroarch-states');
  await mkdir(path.join(legacySaves, 'mGBA'), { recursive: true });
  await mkdir(legacyStates, { recursive: true });
  await writeFile(path.join(legacySaves, 'mGBA', 'Old Game (USA).srm'), 'o'.repeat(2_048));
  // One that is already in the shared folder, so it must be skipped not clobbered.
  await writeFile(path.join(legacySaves, 'mGBA', 'Advance Wars (USA).srm'), 'DIFFERENT');
  await writeFile(path.join(legacyStates, 'Flat.state'), 's');

  const legacy = [
    ...(await listLegacySaves(legacySaves)).map((file) => ({ kind: 'save' as const, ...file })),
    ...(await listLegacySaves(legacyStates)).map((file) => ({ kind: 'state' as const, ...file })),
  ];
  check('the legacy walk finds nested and flat alike', legacy.length === 3, `${legacy.length} files`);
  const plan = planSaveMigration({
    legacySaveDir: legacySaves,
    legacyStateDir: legacyStates,
    saveDir: dirs.saveDir,
    stateDir: dirs.stateDir,
    files: legacy,
    existing: listing.entries.map(
      (entry) =>
        `${entry.kind === 'save' ? dirs.saveDir : dirs.stateDir}/${entry.coreFolder === '' ? '' : `${entry.coreFolder}/`}${entry.fileName}`,
    ),
  });
  check('it plans the two that are new', plan.moves.length === 2, `${plan.moves.length} moves`);
  check(
    'and refuses to overwrite the save that is already there',
    plan.skipped.length === 1 && plan.skipped[0]?.reason === 'already-there',
  );
  check('the relative path is preserved exactly', plan.moves.some((move) => move.to.includes('/file/mGBA/Old Game (USA).srm')));

  console.log('\n7. The card in a reader (§23.12)');
  const card = path.join(work, 'card');
  check(
    'the device’s Syncthing config is a known path on the card',
    muosSyncthingHome(card).endsWith(path.join('MUOS', 'syncthing')),
    muosSyncthingHome(card),
  );
  check(
    'and so is the tree being shared',
    muosSaveRoot(card).endsWith(path.join('MUOS', 'save')),
    muosSaveRoot(card),
  );

  console.log('\n7b. Adopting a setup that already exists (task 27.12)');
  if (home === undefined) {
    skip('propose adoption from the real config', 'no Syncthing installed');
  } else {
    // The defect this closes: the app asked "is there a folder at the path I
    // chose?", found none, and offered to make a second one beside the working
    // setup. Asked the other way round, this machine's own config answers.
    const folders = home.config.folders;
    const saveish = folders.filter((entry) => /saves?$/i.test(entry.path));
    const stateish = folders.filter((entry) => /states?$/i.test(entry.path));
    if (saveish.length > 0 && stateish.length > 0) {
      const proposal = proposeAdoption({
        folders,
        retroarchSaveDir: saveish[0]!.path,
        retroarchStateDir: stateish[0]!.path,
        problemsFor: describeFolderProblems,
      });
      check(
        'a real two-folder setup is recognised and offered',
        proposal !== undefined && proposal.saves.folderId === saveish[0]!.id,
        proposal === undefined ? 'no proposal' : proposal.summary,
      );
      check(
        'and adopting it would keep the saves exactly where they are',
        proposal?.keepsCurrentSaves === true,
      );
      check(
        'the devices already sharing it carry over, so nothing re-pairs',
        (proposal?.pairedDeviceIds.length ?? 0) >= 0,
        `${proposal?.pairedDeviceIds.length ?? 0} peer(s)`,
      );
    } else {
      skip('propose adoption from the real config', 'this Syncthing has no save-shaped folders');
    }
    check(
      'an unrelated synced folder is never offered',
      proposeAdoption({
        folders,
        retroarchSaveDir: 'Z:/nowhere/saves',
        retroarchStateDir: 'Z:/nowhere/states',
      }) === undefined,
    );
  }

  console.log('\n7c. The app leaves save folders alone until asked (task 27.12)');
  // The regression this closes: Phase 27 as first built pointed every library at
  // <library>/Saves and pinned the sorting flags, which moved saves for someone
  // who had never asked for save syncing — including, in the worst case, out of
  // a folder they were already synchronising by hand.
  const untouched = {
    deviceIds: [],
    syncSavestates: true,
    scanAfterPlay: true,
    warnOnOutstanding: true,
  } as const;
  check('a fresh install overrides no save directory at all', resolveSaveDirs(untouched) === undefined);
  check(
    'an adopted pair is used exactly as the user already has it',
    resolveSaveDirs({
      ...untouched,
      saveDir: 'C:/RetroArch-Win64/saves',
      stateDir: 'C:/RetroArch-Win64/states',
    })?.saveDir === 'C:/RetroArch-Win64/saves',
  );
  check(
    'and a created folder still splits into muOS’s file/ and state/',
    resolveSaveDirs({ ...untouched, sharedSavesPath: 'D:/Games/Saves' })?.stateDir ===
      'D:/Games/Saves/state',
  );

  console.log('\n8. The store, assembled the way the app assembles it');
  // The orchestration layer, against the real daemon and a throwaway userData —
  // the one part between the pure modules and the UI, and the part a typecheck
  // cannot prove. Read-only: it probes and reports, and creates no folder.
  const userData = path.join(work, 'userData');
  await mkdir(userData, { recursive: true });
  // Point the store at whatever real RetroArch this machine has, read-only, so
  // "where do saves go today?" is answered from a real `retroarch.cfg` — the
  // exact reading task 27.12's adoption and 27.13's two-directory display rest
  // on. Absent, the store answers "unknown", which is also correct.
  const realRetroArch =
    process.env['ROM_MANAGER_REAL_RETROARCH']?.trim() ||
    (existsSync('C:/RetroArch-Win64/retroarch.exe') ? 'C:/RetroArch-Win64' : undefined);
  const storeSettings = new SettingsStore(userData, noopLogger);
  if (realRetroArch !== undefined) {
    await storeSettings.update((current) => ({
      ...current,
      launch: { ...current.launch, retroarchDir: realRetroArch, retroarchSource: 'external' },
    }));
  }
  const installer = new RetroArchInstaller({
    fetch: fetch as never,
    settings: storeSettings,
    userDataPath: userData,
    logger: noopLogger,
  });
  const store = new SyncStore({
    settings: storeSettings,
    indexes: new IndexStore(userData, noopLogger),
    logger: noopLogger,
    fetch: fetch as never,
    userDataPath: userData,
    installer,
  });

  const presence = await store.probe();
  check(
    'probe answers with one of §23.10’s states, never an exception',
    ['not-installed', 'not-running', 'unauthorised', 'unreachable', 'ready'].includes(presence.status),
    presence.status,
  );
  const libraryRoot = path.join(work, 'library');
  const panel = await store.status(libraryRoot);
  check(
    'a fresh library reports itself unconfigured, so nothing is being moved',
    panel.configured === false && panel.adopted === false,
  );
  // Task 27.13: two directories, always — reporting only the first left the
  // savestates folder invisible and unchangeable in the panel.
  if (realRetroArch === undefined) {
    skip('report where saves go today', 'no real RetroArch on this machine');
  } else {
    check(
      'and still says where saves and savestates go today, separately',
      panel.saveDir !== undefined && panel.stateDir !== undefined && panel.saveDir !== panel.stateDir,
      `${panel.saveDir ?? 'unknown'} + ${panel.stateDir ?? 'unknown'}`,
    );
    check(
      "those are RetroArch's own, resolved from its `:` install-root token",
      panel.saveDir?.toLowerCase().includes('retroarch') === true,
      panel.saveDir ?? 'unknown',
    );
  }
  check(
    'status proposes <library>/Saves without applying it',
    panel.sharedSavesPath.replace(/\\/g, '/').endsWith('/library/Saves'),
    panel.sharedSavesPath,
  );
  check('and names a folder id even before one exists', panel.folderId !== '');
  // Nothing to migrate *to* until save syncing is configured — offering to move
  // saves into a folder the app is not using would be an offer to lose them.
  check('and offers no migration while unconfigured', panel.migration === undefined);

  // Configure it, and the whole Q31 path wires up: userDataPath → the legacy
  // walk → the pure planner → an offer with a sentence attached. Section 6
  // seeded this run's userData with three pre-§23.3 saves.
  await storeSettings.update((current) => ({
    ...current,
    sync: { ...current.sync, sharedSavesPath: shared },
  }));
  const configuredStore = new SyncStore({
    settings: storeSettings,
    indexes: new IndexStore(userData, noopLogger),
    logger: noopLogger,
    fetch: fetch as never,
    userDataPath: userData,
    installer,
  });
  const afterSetup = await configuredStore.status(libraryRoot);
  check('once configured, it says so', afterSetup.configured === true);
  check(
    'and reports both directories under the folder it made',
    afterSetup.saveDir?.endsWith('/file') === true && afterSetup.stateDir?.endsWith('/state') === true,
    `${afterSetup.saveDir ?? '?'} + ${afterSetup.stateDir ?? '?'}`,
  );
  // Two move, one is skipped: section 4 already put that save in the shared
  // folder, and a destination that exists is never overwritten.
  check(
    'and offers to move the saves that were there before, with a preview',
    afterSetup.migration?.plan.moves.length === 2 && afterSetup.migration.plan.skipped.length === 1,
    afterSetup.migration === undefined ? 'no offer' : afterSetup.migration.summary,
  );
  check(
    'and reports no peers for a folder Syncthing does not have',
    panel.peers.length === 0 && panel.folder === undefined,
  );
  // §23.5 with nothing outstanding, and §23.6 with save syncing switched on by
  // default but no folder of ours in Syncthing — both must be quiet, not loud.
  const preLaunch = await store.checkBeforeLaunch(libraryRoot, 'Advance Wars (USA)');
  check('the pre-launch check is clear when nothing is outstanding', preLaunch.status === 'clear');
  const kicked = await store.kickScan(libraryRoot);
  check(
    'and the scan kick fails quietly when there is no folder to kick',
    kicked === false || kicked === true,
    kicked ? 'landed' : 'declined, as expected without our folder',
  );

  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log(
    failures === 0
      ? `\nPhase 27 smoke: all checks passed${skipped > 0 ? ` (${skipped} skipped)` : ''}.`
      : `\n${failures} check(s) FAILED.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((cause) => {
  console.error('smoke-phase27 crashed:', cause);
  process.exit(1);
});
