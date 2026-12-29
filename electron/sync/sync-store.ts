import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { LibraryIndex } from '../../src/shared/library/library-index';
import { resolveCore } from '../../src/shared/launch/core-table';
import type { CoreInfoIndex } from '../../src/shared/launch/core-info';
import {
  checkDerivedId,
  derFromPem,
  deviceIdFromHash,
  formatDeviceId,
  isValidDeviceId,
} from '../../src/shared/sync/device-id';
import { joinSavesToLibrary, saveDirsFor } from '../../src/shared/sync/save-layout';
import { proposeAdoption } from '../../src/shared/sync/sync-adopt';
import type { AdoptionProposal } from '../../src/shared/sync/sync-adopt';
import type { SaveDirPair, SaveJoinGame } from '../../src/shared/sync/save-layout';
import { describeSaveMigration, planSaveMigration } from '../../src/shared/sync/save-migration';
import type { SaveMigrationPlan } from '../../src/shared/sync/save-migration';
import {
  ignoreLinesOf,
  ignoreTextOf,
  mergeIgnoreFile,
  savestateIgnorePattern,
} from '../../src/shared/sync/stignore';
import {
  addDeviceRequest,
  configRequest,
  eventsRequest,
  connectionsRequest,
  createFolderRequest,
  dbCompletionRequest,
  dbNeedRequest,
  dbStatusRequest,
  healthRequest,
  isSyncthingHealth,
  ignoresRequest,
  liveShareEntries,
  parseConnections,
  parseEvents,
  parseFolderCompletion,
  parseFolderStatus,
  parseIgnores,
  parseNeededFiles,
  parseSystemStatus,
  scanRequest,
  setIgnoresRequest,
  shareFolderRequest,
  statusRequest,
  versionRequest,
} from '../../src/shared/sync/syncthing-api';
import {
  describeFolderElsewhere,
  describeFolderProblems,
  describeTlsFailure,
  foldersCarryingSaves,
  guiTransportFor,
  isHomeEndpoint,
  resolveSavesFolder,
} from '../../src/shared/sync/syncthing-config';
import type {
  SyncthingConfig,
  SyncthingFolderConfig,
} from '../../src/shared/sync/syncthing-config';
import {
  isSyncConfigured,
  proposedSavesPath,
  resolveSaveDirs,
  savesFolderId,
  usesAdoptedFolders,
} from '../../src/shared/sync/sync-settings';
import type { SyncSettings } from '../../src/shared/sync/sync-settings';
import {
  checkOutstandingSaves,
  findSaveConflicts,
  reduceEvents,
  summariseTransfer,
} from '../../src/shared/sync/sync-status';
import type {
  EventCursor,
  PreLaunchSaveCheck,
  SyncthingPresence,
} from '../../src/shared/sync/sync-status';
import type {
  ConfigureFolderResult,
  MigrateSavesResult,
  PairRequest,
  PairResult,
  SaveScanResult,
  SyncPeer,
  SyncStatus,
} from '../../src/shared/sync/sync-ipc';
import { writeFileAtomic } from '../fs-atomic';
import type { IndexStore } from '../library/index-store';
import { listLegacySaves, scanSaves } from '../library/save-scanner';
import type { Logger } from '../logger';
import type { RetroArchInstaller } from '../launch/retroarch-install';
import type { SettingsStore } from '../settings-store';
import { moveSaveWithoutOverwrite } from './save-move';
import { SyncthingClient, pinnedHttpsFetch } from './syncthing-client';
import type { HttpFetch, SyncthingOutcome } from './syncthing-client';
import {
  locateSyncthing,
  readGuiCertificate,
  readMuosCard,
  readSyncthingConfig,
} from './syncthing-locator';
import type { SyncthingHome } from './syncthing-locator';

/**
 * Everything the app does *with* Syncthing (§23, task 27.5–27.8).
 *
 * The posture is §21.7's, applied to a daemon with its own TLS identity and its
 * own release cadence: **read it, cooperate with it, never manage it.** So this
 * store creates one folder, shares it, writes a fenced ignore block and asks for
 * a scan — and never installs, starts, stops, restarts or deletes anything.
 *
 * Two design points that are easy to get backwards:
 *
 * - **Adopt before create.** A user who already syncs their saves by hand has a
 *   folder for it. Creating a second one over the same path is an error
 *   Syncthing rejects, and *replacing* theirs would discard settings they chose.
 *   So an existing folder at the path is adopted, its problems are reported
 *   (§23.4), and it is left alone.
 * - **Pair PC-first.** `cluster/pending/devices` only lists devices that already
 *   tried to connect, which they do only if they already know this PC's id — so
 *   it can never be step one (§23.11). The PC learns the handheld's id from the
 *   card, adds it, shares, and *then* the handheld gets its two prompts.
 */

export interface SyncStoreDeps {
  readonly settings: SettingsStore;
  readonly indexes: IndexStore;
  readonly logger: Logger;
  readonly fetch: HttpFetch;
  readonly userDataPath: string;
  /** For the core display names §23.2's second join needs (§22.2). */
  readonly installer?: RetroArchInstaller;
}

/** How long each `/rest/events` wait blocks for. */
const EVENT_POLL_SECONDS = 55;

export class SyncStore {
  readonly #deps: SyncStoreDeps;
  /** The located home, cached for the session; the *key* is re-read every time. */
  #home: SyncthingHome | undefined;
  #searched: readonly string[] = [];
  /** §23.11's long poll — at most one, for as long as the panel is open. */
  #watching = false;
  #watchAbort: AbortController | undefined;

  constructor(deps: SyncStoreDeps) {
    this.#deps = deps;
  }

  /* ---------------------------------------------------------------------- */
  /* Detection                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Finds Syncthing and asks it two separate questions (§23.10): is anything
   * listening (`/rest/noauth/health`, no key needed), and does it accept our key.
   * Conflating them produces the single least useful error message available.
   */
  async probe(): Promise<SyncthingPresence> {
    const settings = await this.#deps.settings.read();
    const manual = settings.sync.manualEndpoint;
    const located = await locateSyncthing();
    this.#searched = located.searched;
    this.#home = located.found;

    const baseUrl = manual ?? located.found?.config.baseUrl;
    if (baseUrl === undefined) {
      return { status: 'not-installed', searched: located.searched };
    }

    const client = await this.#clientFor(baseUrl, located.found?.config);
    const health = await client.send(healthRequest());
    if (!health.ok) {
      if (health.error.kind !== 'unreachable') {
        return { status: 'unreachable', baseUrl, reason: health.error.message };
      }
      // Nothing listening and a certificate refused are different answers with
      // different fixes; both used to read "not running" (review M19).
      const tls = /^https:/i.test(baseUrl) ? describeTlsFailure(health.error.message) : undefined;
      return tls === undefined
        ? { status: 'not-running', baseUrl }
        : { status: 'unreachable', baseUrl, reason: tls };
    }
    // A 200 on that port is not proof of Syncthing, and the *next* call sends
    // the API key. Whatever else has bound 8384 — another app's admin page, a
    // dev server — would have received it.
    if (!isSyncthingHealth(health.value)) {
      return {
        status: 'unreachable',
        baseUrl,
        reason: 'Something is listening on that port, but it is not Syncthing.',
      };
    }

    const status = await client.send(statusRequest());
    if (!status.ok) {
      return status.error.kind === 'unauthorised'
        ? { status: 'unauthorised', baseUrl }
        : { status: 'unreachable', baseUrl, reason: status.error.message };
    }
    const version = await client.send(versionRequest());
    const myId = parseSystemStatus(status.value).myID;
    const versionString =
      version.ok && typeof (version.value as { version?: unknown })?.version === 'string'
        ? (version.value as { version: string }).version
        : undefined;
    return {
      status: 'ready',
      baseUrl,
      ...(versionString === undefined ? {} : { version: versionString }),
      ...(myId === undefined ? {} : { myId }),
    };
  }

  /**
   * The daemon and a client for it, for the Syncthing tab — which asks different
   * questions of the same daemon and must not find it, or its key, another way.
   */
  async connect(): Promise<{ presence: SyncthingPresence; client?: SyncthingClient }> {
    const presence = await this.probe();
    return presence.status === 'ready'
      ? { presence, client: await this.#clientFor(presence.baseUrl) }
      : { presence };
  }

  /** The whole panel in one call — probe, folder, transfer, peers, migration. */
  async status(rootPath: string): Promise<SyncStatus> {
    const settings = await this.#deps.settings.read();
    const dirs = resolveSaveDirs(settings.sync, rootPath);
    // Unconfigured, report RetroArch's own directories: the app is not choosing
    // them, but "where do my saves go?" is the first question this panel is
    // opened with, and it has the answer.
    const shown = dirs ?? (await this.#retroarchSaveDirs());
    const sharedSavesPath = proposedSavesPath(settings.sync, rootPath);
    const configured = isSyncConfigured(settings.sync);
    const folderId = savesFolderId(settings.sync);
    const presence = await this.probe();
    const migration = dirs === undefined ? undefined : await this.#migrationOffer(dirs);

    const base = {
      presence,
      sharedSavesPath,
      ...(shown === undefined ? {} : { saveDir: shown.saveDir, stateDir: shown.stateDir }),
      configured,
      adopted: usesAdoptedFolders(settings.sync),
      folderId,
      folderProblems: [] as readonly string[],
      peers: [] as readonly SyncPeer[],
      ...(migration === undefined ? {} : { migration }),
    };
    if (presence.status !== 'ready') {
      return base;
    }

    const config = await this.#config(presence.baseUrl);
    // Task 27.12: before offering to create anything, ask the inverse question —
    // does Syncthing already sync the folders this user's saves live in? For a
    // setup built by hand the answer is usually yes, and adopting it moves
    // nothing, re-shares nothing, and re-pairs nothing.
    const adoption = configured ? undefined : await this.#proposeAdoption(config);
    const match = resolveSavesFolder(config, {
      folderId,
      paths: [...(dirs === undefined ? [] : [dirs.saveDir]), sharedSavesPath],
    });
    if (match.kind === 'elsewhere') {
      // The app's folder id, syncing some other path (review M18). Not shown as
      // the folder in use — that would read as healthy — but said out loud.
      return {
        ...base,
        folderId: match.folder.id,
        folderProblems: [describeFolderElsewhere(match.folder, dirs?.saveDir ?? match.expected)],
        ...(adoption === undefined ? {} : { adoption }),
      };
    }
    if (match.kind === 'none') {
      return { ...base, ...(adoption === undefined ? {} : { adoption }) };
    }
    const folder = match.folder;

    const client = await this.#clientFor(presence.baseUrl);
    const [statusResult, connectionsResult] = await Promise.all([
      client.send(dbStatusRequest(folder.id)),
      client.send(connectionsRequest()),
    ]);
    const connections = connectionsResult.ok ? parseConnections(connectionsResult.value) : {};
    const names = new Map(config.devices.map((device) => [device.id, device.name]));
    const myId = presence.myId;

    const peers: SyncPeer[] = [];
    for (const id of folder.deviceIds) {
      if (myId !== undefined && id === myId) {
        continue; // this machine is not a peer of itself
      }
      const completion = await client.send(dbCompletionRequest(folder.id, id));
      const parsed = completion.ok ? parseFolderCompletion(completion.value) : undefined;
      peers.push({
        id,
        name: names.get(id) ?? formatDeviceId(id).slice(0, 7),
        connected: connections[id] === true,
        ...(parsed?.remoteState === undefined ? {} : { remoteState: parsed.remoteState }),
      });
    }

    const first = peers[0];
    return {
      presence,
      sharedSavesPath,
      ...(shown === undefined ? {} : { saveDir: shown.saveDir, stateDir: shown.stateDir }),
      configured,
      adopted: usesAdoptedFolders(settings.sync),
      folderId: folder.id,
      folder,
      folderProblems: describeFolderProblems(folder),
      transfer: summariseTransfer({
        ...(statusResult.ok ? { status: parseFolderStatus(statusResult.value) } : {}),
        ...(first === undefined
          ? {}
          : {
              deviceConnected: first.connected,
              deviceName: first.name,
              ...(first.remoteState === undefined
                ? {}
                : {
                    completion: {
                      completion: 0,
                      needBytes: 0,
                      needItems: 0,
                      remoteState: first.remoteState,
                    },
                  }),
            }),
      }),
      peers,
      ...(migration === undefined ? {} : { migration }),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* The folder pair (§23.4, §23.5)                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * Creates the saves folder, or adopts the one already covering that path.
   *
   * Never `PUT /rest/config` and never a delete: an adopted folder keeps every
   * setting its owner chose, and what is wrong with it for this purpose is
   * *reported* (§23.4) rather than corrected behind their back.
   */
  async configureFolder(rootPath: string): Promise<ConfigureFolderResult> {
    const settings = await this.#deps.settings.read();
    const sharedSavesPath = proposedSavesPath(settings.sync, rootPath);
    const wantedId = savesFolderId(settings.sync);
    const presence = await this.probe();
    if (presence.status !== 'ready') {
      return {
        ok: false,
        action: 'failed',
        folderId: wantedId,
        problems: [],
        message: 'Syncthing is not reachable, so no folder was created.',
      };
    }

    // The folder must exist before Syncthing is pointed at it, or it refuses.
    const dirs = saveDirsFor(sharedSavesPath);
    await mkdir(dirs.saveDir, { recursive: true }).catch(() => undefined);
    await mkdir(dirs.stateDir, { recursive: true }).catch(() => undefined);

    const config = await this.#config(presence.baseUrl);
    const match = resolveSavesFolder(config, { folderId: wantedId, paths: [sharedSavesPath] });
    if (match.kind === 'elsewhere') {
      // Same id, different path (review M18). Adopting it recorded the new path
      // while Syncthing went on syncing the old one; creating another with the
      // same id is an error Syncthing rejects. Neither is the app's call to make.
      return {
        ok: false,
        action: 'failed',
        folderId: match.folder.id,
        problems: [],
        message: describeFolderElsewhere(match.folder, sharedSavesPath),
      };
    }
    const existing = match.kind === 'match' ? match.folder : undefined;
    if (existing !== undefined) {
      await this.#rememberFolder(existing.id, sharedSavesPath);
      const problems = describeFolderProblems(existing);
      return {
        ok: true,
        action: 'adopted',
        folderId: existing.id,
        problems,
        message:
          problems.length === 0
            ? `Using the folder Syncthing already has for this path ("${existing.label || existing.id}").`
            : `Using the folder Syncthing already has for this path ("${existing.label || existing.id}"), but it is not set up the way save syncing wants.`,
      };
    }

    const client = await this.#clientFor(presence.baseUrl);
    const created = await client.send(
      createFolderRequest({
        id: wantedId,
        label: 'ROM Manager saves',
        path: sharedSavesPath,
        deviceIds: settings.sync.deviceIds,
      }),
    );
    if (!created.ok) {
      return {
        ok: false,
        action: 'failed',
        folderId: wantedId,
        problems: [],
        message: `Syncthing would not create the folder: ${created.error.message}`,
      };
    }
    await this.#rememberFolder(wantedId, sharedSavesPath);
    this.#deps.logger.info('Created the Syncthing saves folder', {
      folderId: wantedId,
      sharedSavesPath,
    });
    return {
      ok: true,
      action: 'created',
      folderId: wantedId,
      problems: [],
      message: `Created "${wantedId}" in Syncthing, syncing both ways with versioning on.`,
    };
  }

  /**
   * Writes the fenced ignore block (§23.8) through Syncthing, so it reloads the
   * patterns itself; a direct file write is the fallback for a daemon that
   * refused, since `.stignore` is a plain file at the folder root.
   */
  async writeIgnores(rootPath: string): Promise<{ ok: boolean; message: string }> {
    const settings = await this.#deps.settings.read();
    const dirs = resolveSaveDirs(settings.sync, rootPath);
    const presence = await this.probe();

    let folderId = '';
    let existing: string[] = [];
    let client: SyncthingClient | undefined;
    let folderPath: string | undefined;
    if (presence.status === 'ready') {
      const config = await this.#config(presence.baseUrl);
      const match = resolveSavesFolder(config, {
        folderId: savesFolderId(settings.sync),
        paths: [
          ...(dirs === undefined ? [] : [dirs.saveDir]),
          proposedSavesPath(settings.sync, rootPath),
        ],
      });
      if (match.kind === 'elsewhere') {
        // M18's conflict: the app's id on somebody else's folder. Its ignore list
        // is not this app's to write.
        return {
          ok: false,
          message: describeFolderElsewhere(match.folder, dirs?.saveDir ?? match.expected),
        };
      }
      if (match.kind === 'match') {
        client = await this.#clientFor(presence.baseUrl);
        folderId = match.folder.id;
        // Syncthing is the authority on where its own folder is, and `.stignore`
        // lives at *that* root — not at `<shared>/file`, which is where this used
        // to write it, and where Syncthing never looks.
        folderPath = match.folder.path;
        const current = await client.send(ignoresRequest(folderId));
        if (current.ok) {
          existing = parseIgnores(current.value);
        }
      }
    }
    // Without a reachable daemon, the app's own layout is the only shape it can
    // assume — and for that one the folder root is the shared path itself.
    const stignoreRoot =
      folderPath ?? settings.sync.sharedSavesPath ?? proposedSavesPath(settings.sync, rootPath);

    // The opt-out has to be expressed relative to the folder root, which for an
    // adopted layout is not `/state`.
    const savestatePattern =
      dirs === undefined ? undefined : savestateIgnorePattern(stignoreRoot, dirs.stateDir);
    if (settings.sync.syncSavestates === false && savestatePattern === undefined) {
      return {
        ok: false,
        message:
          'Your savestates are not inside the folder Syncthing shares, so they cannot be ' +
          'excluded from it. They are not being synced by this folder either way.',
      };
    }
    const options = {
      syncSavestates: settings.sync.syncSavestates,
      ...(savestatePattern === undefined ? {} : { savestatePattern }),
    };
    if (existing.length === 0) {
      // Either Syncthing is not reachable or it has no folder yet; the file on
      // disk is still the truth, and merging into it preserves user lines.
      existing = ignoreLinesOf((await readTextFile(path.join(stignoreRoot, '.stignore'))) ?? '');
    }

    const merged = mergeIgnoreFile(existing, options);
    if (client !== undefined) {
      const written = await client.send(setIgnoresRequest(folderId, merged.lines));
      if (written.ok) {
        return {
          ok: true,
          message: `Ignore patterns written${merged.preservedCount > 0 ? `, keeping ${merged.preservedCount} of your own lines` : ''}.`,
        };
      }
    }
    try {
      await writeFileAtomic(path.join(stignoreRoot, '.stignore'), ignoreTextOf(merged.lines));
      return { ok: true, message: 'Ignore patterns written to .stignore.' };
    } catch (cause) {
      return { ok: false, message: `Could not write .stignore: ${String(cause)}` };
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Pairing (§23.11, §23.12)                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Adds the handheld and shares the folder with it — **PC first**, which is the
   * only order that works (§23.11).
   *
   * A device id read off a card is cross-checked against the single `<device>`
   * entry a fresh config carries, so a wrong derivation is caught here rather
   * than shipped as a device that never connects. A pasted id is validated by
   * its own check characters before it is written anywhere.
   */
  async pair(request: PairRequest): Promise<PairResult> {
    const learned = await this.#learnDeviceId(request);
    if (learned.deviceId === undefined) {
      return learned;
    }
    const presence = await this.probe();
    if (presence.status !== 'ready') {
      return {
        ok: false,
        deviceId: learned.deviceId,
        message: `Found the device id, but Syncthing is not reachable to add it. Add ${learned.deviceId} by hand in Syncthing's own UI.`,
        ...(learned.source === undefined ? {} : { source: learned.source }),
        ...(learned.check === undefined ? {} : { check: learned.check }),
      };
    }

    const client = await this.#clientFor(presence.baseUrl);
    const name =
      request.name?.trim() === '' || request.name === undefined
        ? 'muOS handheld'
        : request.name.trim();
    const config = await this.#config(presence.baseUrl);
    if (!config.devices.some((device) => device.id === learned.deviceId)) {
      const added = await client.send(addDeviceRequest(learned.deviceId, name));
      if (!added.ok) {
        return {
          ok: false,
          deviceId: learned.deviceId,
          message: `Syncthing would not add the device: ${added.error.message}`,
        };
      }
    }
    // The device is in Syncthing now, whatever happens to the shares below — and
    // a saves folder set up later is created already shared with it.
    await this.#rememberDevice(learned.deviceId);
    const learnedFields = {
      deviceId: learned.deviceId,
      ...(learned.source === undefined ? {} : { source: learned.source }),
      ...(learned.check === undefined ? {} : { check: learned.check }),
    };

    // Every folder the saves travel through — two for an adopted saves + states
    // pair, whose states folder used to be left unshared (review, Low).
    const settings = await this.#deps.settings.read();
    const dirs =
      resolveSaveDirs(settings.sync, request.rootPath) ??
      saveDirsFor(proposedSavesPath(settings.sync, request.rootPath));
    const folders = foldersCarryingSaves(config, {
      folderId: savesFolderId(settings.sync),
      directories: [
        dirs.saveDir,
        // Savestates the user chose not to sync are not shared either.
        ...(settings.sync.syncSavestates === false ? [] : [dirs.stateDir]),
      ],
    });
    if (folders.length === 0) {
      // Said plainly: this used to report "shared the saves folder" with no
      // folder there to share.
      return {
        ok: false,
        ...learnedFields,
        message:
          'Added the handheld to Syncthing, but there is no saves folder to share with it yet. ' +
          'Set up the saves folder, then pair again.',
      };
    }

    const shared: string[] = [];
    const failures: string[] = [];
    for (const folder of folders) {
      if (folder.deviceIds.includes(learned.deviceId)) {
        shared.push(labelOf(folder));
        continue;
      }
      const outcome = await this.#shareFolder(client, folder.id, learned.deviceId);
      if (outcome.ok) {
        shared.push(labelOf(folder));
      } else {
        failures.push(`"${labelOf(folder)}": ${outcome.error.message}`);
      }
    }
    if (failures.length > 0) {
      return {
        ok: false,
        ...learnedFields,
        message:
          `Added the device${shared.length === 0 ? '' : `, and shared ${quoteList(shared)}`}, but ` +
          `sharing ${failures.length === 1 ? 'a folder' : `${failures.length} folders`} failed: ${failures.join('; ')}`,
      };
    }
    return {
      ok: true,
      ...learnedFields,
      message:
        folders.length === 1
          ? 'Added the handheld and shared the saves folder. The device will now show two prompts — ' +
            'accept the new device, then the new folder — and its path there is /run/muos/storage/save.'
          : `Added the handheld and shared ${quoteList(shared)}. The device will now show a prompt ` +
            'for the new device, then one for each new folder.',
    };
  }

  /** §23.11 step 1: the id from the card, or the one the user pasted. */
  async #learnDeviceId(request: { cardRoot?: string; deviceId?: string }): Promise<PairResult> {
    const pasted = request.deviceId?.trim();
    if (pasted !== undefined && pasted !== '') {
      if (!isValidDeviceId(pasted)) {
        return {
          ok: false,
          message:
            'That is not a valid device id — the check characters do not match, so a character was mistyped.',
        };
      }
      return { ok: true, deviceId: formatDeviceId(pasted), source: 'pasted', message: '' };
    }

    const cardRoot = request.cardRoot?.trim();
    if (cardRoot === undefined || cardRoot === '') {
      return { ok: false, message: 'No device id was given and no card was pointed at.' };
    }
    const card = await readMuosCard(cardRoot, this.#deps.logger);
    if (card === undefined) {
      return {
        ok: false,
        message:
          'That card has no Syncthing configuration — turn Syncthing on on the handheld ' +
          '(Configuration ▸ Web Services ▸ Syncthing) once, then try again.',
      };
    }
    const der = card.certificate === undefined ? undefined : derFromPem(card.certificate);
    if (der === undefined) {
      // The config still lists the device's own id, which is the whole point of
      // §23.11's cross-check — here it becomes the answer rather than the check.
      const own = card.config.devices[0]?.id;
      return own === undefined
        ? { ok: false, message: "The card's Syncthing configuration has no device id to read." }
        : {
            ok: true,
            deviceId: formatDeviceId(own),
            source: 'card',
            check: 'unconfirmed',
            message: '',
          };
    }
    const derived = deviceIdFromHash(new Uint8Array(createHash('sha256').update(der).digest()));
    if (derived === undefined) {
      return { ok: false, message: "Could not derive a device id from the card's certificate." };
    }
    const check = checkDerivedId(
      derived,
      card.config.devices.map((device) => device.id),
    );
    if (check.status === 'mismatch') {
      // Trust the config over the derivation: the file is what the daemon reads.
      this.#deps.logger.warn('Derived device id did not match the card config', {});
      return {
        ok: true,
        deviceId: check.configured,
        source: 'card',
        check: 'mismatch',
        message: '',
      };
    }
    return { ok: true, deviceId: check.id, source: 'card', check: check.status, message: '' };
  }

  /* ---------------------------------------------------------------------- */
  /* The scan kick and the pre-launch check (§23.5, §23.6)                   */
  /* ---------------------------------------------------------------------- */

  /**
   * §23.6's kick: tell Syncthing to look at the folder now, rather than up to an
   * hour from now.
   *
   * **Best-effort throughout** — a failed kick is a log line, never a failed
   * launch and never a dialog. The sync still happens on the next interval; the
   * kick only makes it prompt. muOS performs the mirror image at every launch.
   */
  async kickScan(rootPath: string): Promise<boolean> {
    const settings = await this.#deps.settings.read();
    if (!settings.sync.scanAfterPlay) {
      return false;
    }
    const presence = await this.probe();
    if (presence.status !== 'ready') {
      return false;
    }
    const client = await this.#clientFor(presence.baseUrl);
    const folderIds = await this.#savesFolderIds(settings.sync, rootPath, presence.baseUrl);
    let asked = false;
    for (const folderId of folderIds) {
      const outcome = await client.send(scanRequest(folderId));
      if (outcome.ok) {
        asked = true;
        this.#deps.logger.info('Asked Syncthing to rescan the saves folder', { folderId });
      } else {
        this.#deps.logger.info('Syncthing scan kick did not land', {
          folderId,
          reason: outcome.error.message,
        });
      }
    }
    return asked;
  }

  /**
   * The folders this library's saves really sync through — never the app's id on
   * a folder somewhere else (M18), whose state says nothing about these saves.
   */
  async #savesFolderIds(
    sync: SyncSettings,
    rootPath: string,
    baseUrl: string,
  ): Promise<readonly string[]> {
    const dirs = resolveSaveDirs(sync, rootPath) ?? saveDirsFor(proposedSavesPath(sync, rootPath));
    return foldersCarryingSaves(await this.#config(baseUrl), {
      folderId: savesFolderId(sync),
      directories: [dirs.saveDir, ...(sync.syncSavestates === false ? [] : [dirs.stateDir])],
    }).map((folder) => folder.id);
  }

  /**
   * §23.5's pre-launch check. Advisory, always (Q33): the caller shows a warning
   * with *wait* and *play anyway*, and both are real choices.
   */
  async checkBeforeLaunch(rootPath: string, basename: string): Promise<PreLaunchSaveCheck> {
    const settings = await this.#deps.settings.read();
    if (!settings.sync.warnOnOutstanding) {
      return { status: 'clear' };
    }
    const presence = await this.probe();
    if (presence.status !== 'ready') {
      // Not reachable is not a reason to warn — most people never install
      // Syncthing at all, and a warning they cannot act on is noise.
      return { status: 'clear' };
    }
    const client = await this.#clientFor(presence.baseUrl);
    const folderIds = await this.#savesFolderIds(settings.sync, rootPath, presence.baseUrl);
    for (const folderId of folderIds) {
      const status = await client.send(dbStatusRequest(folderId));
      if (!status.ok) {
        continue;
      }
      const parsed = parseFolderStatus(status.value);
      if (parsed.needFiles === 0 && parsed.needBytes === 0) {
        continue;
      }
      const need = await client.send(dbNeedRequest(folderId));
      const verdict = checkOutstandingSaves({
        basename,
        needed: need.ok ? parseNeededFiles(need.value) : [],
        reachable: need.ok,
      });
      if (verdict.status !== 'clear') {
        return verdict;
      }
    }
    return { status: 'clear' };
  }

  /* ---------------------------------------------------------------------- */
  /* Saves in the library (§23.9) and the Q31 migration                      */
  /* ---------------------------------------------------------------------- */

  /** The join §23.9's surfaces read: matched games, orphans, core mismatches. */
  async scanSaves(rootPath: string): Promise<SaveScanResult> {
    const settings = await this.#deps.settings.read();
    // Not configured? Read where RetroArch itself writes, so the details pane
    // and the maintenance views still show the user's real saves rather than an
    // empty folder the app has not started using.
    const dirs = resolveSaveDirs(settings.sync, rootPath) ?? (await this.#retroarchSaveDirs());
    if (dirs === undefined) {
      return { matched: [], orphans: [], coreMismatches: [], conflicts: [] };
    }
    const [listing, index, info] = await Promise.all([
      scanSaves(dirs),
      this.#deps.indexes.load(rootPath),
      this.#coreInfo(),
    ]);
    const join = joinSavesToLibrary(gamesOf(index, settings.sync), listing.entries, { info });
    // Both halves of the listing, not just the conflict copies. `findSaveConflicts`
    // pairs a `.sync-conflict-…` file with the file it is a copy of by looking
    // the original up *in the list it is given* — so handing it only the
    // conflicts meant the original was never there to find, and every conflict
    // fell through to the "its original is gone" branch and paired with itself.
    // The resolution dialog then showed the same file, the same size and the
    // same timestamp on both sides, which is unanswerable.
    return {
      ...join,
      conflicts: findSaveConflicts([...listing.entries, ...listing.conflicts]),
    };
  }

  /**
   * Q31's migration, performed only when asked. Each move is `rename` first —
   * the same disk is the common case and it is atomic — falling back to
   * copy-verify-remove for a cross-volume move, which is what a library on `D:`
   * syncing into a folder on `C:` needs and what this used not to do: `rename`
   * threw `EXDEV`, every file was logged as "could not move", and the summary
   * still read like a migration.
   *
   * A destination that exists is never overwritten — and that is now enforced by
   * the move itself (review H8), not only by the preview: a file that arrived
   * after the plan was made (a Syncthing pull) is refused at the moment of the
   * move and counted with the skips.
   */
  async migrateSaves(rootPath: string): Promise<MigrateSavesResult> {
    const settings = await this.#deps.settings.read();
    const dirs = resolveSaveDirs(settings.sync, rootPath);
    if (dirs === undefined) {
      return { moved: 0, skipped: 0, failed: 0, message: 'Save syncing is not set up yet.' };
    }
    const plan = await this.#migrationPlan(dirs);
    if (plan.empty) {
      return { moved: 0, skipped: 0, failed: 0, message: 'There was nothing to move.' };
    }
    let moved = 0;
    let failed = 0;
    let refused = 0;
    for (const move of plan.moves) {
      try {
        if ((await moveSaveWithoutOverwrite(move.from, move.to)) === 'moved') {
          moved += 1;
        } else {
          refused += 1;
          this.#deps.logger.info('A save appeared at the destination; left both alone', {
            from: move.from,
            to: move.to,
          });
        }
      } catch (cause) {
        failed += 1;
        this.#deps.logger.warn('Could not move a save', { from: move.from, cause: String(cause) });
      }
    }
    const skipped = plan.skipped.length + refused;
    this.#deps.logger.info('Migrated saves into the shared folder', { moved, failed, skipped });
    return {
      moved,
      skipped,
      failed,
      message: `Moved ${moved} file${moved === 1 ? '' : 's'} into ${dirs.saveDir}.${
        skipped === 0 ? '' : ` ${skipped} were already there and were left alone.`
      }${
        // Said out loud rather than left in the log: a file that would not move
        // is still in its old folder, so it is not being synced.
        failed === 0 ? '' : ` ${failed} could not be moved and are still where they were.`
      }`,
    };
  }

  async #migrationOffer(
    dirs: SaveDirPair,
  ): Promise<{ plan: SaveMigrationPlan; summary: string } | undefined> {
    const plan = await this.#migrationPlan(dirs);
    return plan.empty ? undefined : { plan, summary: describeSaveMigration(plan, dirs.saveDir) };
  }

  async #migrationPlan(dirs: SaveDirPair): Promise<SaveMigrationPlan> {
    const legacySaveDir = path.join(this.#deps.userDataPath, 'retroarch-saves');
    const legacyStateDir = path.join(this.#deps.userDataPath, 'retroarch-states');
    // What is already at the destination, walked by the **same** walker as the
    // legacy folders and so to the same depth. It used to be the save scanner's
    // two-level view while the legacy side went four deep, so a nested save that
    // was already there was planned as a move — and moved over (review H8).
    const [saves, states, existingSaves, existingStates] = await Promise.all([
      listLegacySaves(legacySaveDir),
      listLegacySaves(legacyStateDir),
      listLegacySaves(dirs.saveDir),
      listLegacySaves(dirs.stateDir),
    ]);
    return planSaveMigration({
      legacySaveDir,
      legacyStateDir,
      saveDir: dirs.saveDir,
      stateDir: dirs.stateDir,
      files: [
        ...saves.map((file) => ({ kind: 'save' as const, ...file })),
        ...states.map((file) => ({ kind: 'state' as const, ...file })),
      ],
      existing: [
        ...existingSaves.map((file) => `${dirs.saveDir}/${file.relativePath}`),
        ...existingStates.map((file) => `${dirs.stateDir}/${file.relativePath}`),
      ],
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Adopting a setup the user already has (task 27.12)                      */
  /* ---------------------------------------------------------------------- */

  /**
   * Where the user's own RetroArch writes saves today, with the `:` install-root
   * token resolved — the number every adoption decision turns on.
   *
   * `undefined` when there is no install to read, which is a normal answer for
   * someone who only ever uses a custom emulator.
   */
  async #retroarchSaveDirs(): Promise<SaveDirPair | undefined> {
    return this.#deps.installer?.configuredSaveDirs();
  }

  /**
   * The existing setup worth offering, if there is one (task 27.12).
   *
   * This is the question Phase 27 forgot to ask. It asked *"does Syncthing have
   * a folder at the path I chose?"* — and for someone who had already set this
   * up by hand the answer was no, so the app proposed creating a second folder
   * beside their working one. Asking it the other way round costs one config
   * read and turns that user's first impression from "set this up" into "you are
   * already set up".
   */
  async #proposeAdoption(config: SyncthingConfig): Promise<AdoptionProposal | undefined> {
    const dirs = await this.#retroarchSaveDirs();
    if (dirs === undefined) {
      return undefined;
    }
    const presence = await this.probe();
    return proposeAdoption({
      folders: config.folders,
      retroarchSaveDir: dirs.saveDir,
      retroarchStateDir: dirs.stateDir,
      ...(presence.status === 'ready' && presence.myId !== undefined
        ? { myId: presence.myId }
        : {}),
      problemsFor: describeFolderProblems,
    });
  }

  /**
   * Takes the user's existing folders as the app's own.
   *
   * Writes settings and nothing else — no folder is created, no share list is
   * touched, no device is added. That is the whole point: everything it needs
   * already exists, and the only thing that changes is that the app now *knows*
   * where the saves go and will keep writing them there rather than somewhere
   * of its own choosing.
   *
   * §23 is explicit that adopting "re-shares nothing" — so the review's "share on
   * adopt as well" is deliberately not done here. A handheld is given the adopted
   * folders by pairing it, which shares every folder carrying saves or states.
   * `smoke-phase27` guards that this sends Syncthing nothing but reads.
   */
  async adopt(rootPath: string): Promise<ConfigureFolderResult> {
    const presence = await this.probe();
    if (presence.status !== 'ready') {
      return {
        ok: false,
        action: 'failed',
        folderId: '',
        problems: [],
        message: 'Syncthing is not reachable, so there is nothing to adopt.',
      };
    }
    const proposal = await this.#proposeAdoption(await this.#config(presence.baseUrl));
    if (proposal === undefined) {
      return {
        ok: false,
        action: 'failed',
        folderId: '',
        problems: [],
        message: 'Syncthing is not syncing the folders your saves are in.',
      };
    }

    // How *their* RetroArch lays out that folder, recorded now rather than
    // assumed later (§23.3). The saves already in there were sorted — or not —
    // by this setting, and a managed launch has to look where they actually are.
    const sortSavesByCore = (await this.#deps.installer?.sortsSavesByCore()) ?? true;

    await this.#deps.settings.update((current) => ({
      ...current,
      sync: {
        ...current.sync,
        saveDir: proposal.saves.directory,
        stateDir: proposal.states.directory,
        sortSavesByCore,
        // The save folder's id is the one every §23.5/§23.6 call uses; a
        // two-folder setup's state folder rides along with the same peers.
        folderId: proposal.saves.folderId,
        sharedSavesPath: undefined,
        deviceIds: [...new Set([...current.sync.deviceIds, ...proposal.pairedDeviceIds])],
      },
    }));
    this.#deps.logger.info('Adopted an existing Syncthing setup', {
      saveDir: proposal.saves.directory,
      stateDir: proposal.states.directory,
      folderId: proposal.saves.folderId,
      peers: proposal.pairedDeviceIds.length,
      sortSavesByCore,
    });

    const problems = [...new Set([...proposal.saves.problems, ...proposal.states.problems])];
    return {
      ok: true,
      action: 'adopted',
      folderId: proposal.saves.folderId,
      problems,
      message:
        problems.length === 0
          ? 'Using the folders Syncthing already has. Nothing moved, and the device stays paired.'
          : 'Using the folders Syncthing already has, exactly as you set them up. Nothing moved.',
    };
  }

  /* ---------------------------------------------------------------------- */
  /* The event long poll (§23.11)                                            */
  /* ---------------------------------------------------------------------- */

  /**
   * Watches Syncthing's own event stream while the panel that shows it is open.
   *
   * A long poll rather than a timer: `/rest/events` blocks until something
   * happens, so an idle folder costs one open connection and no work at all,
   * while a transfer surfaces in about as long as it takes to start. `since`
   * tracking is what makes that safe — and a **discontinuity resolves to one
   * full re-read, never a patched number**, because a byte count that quietly
   * stopped being true is worse than a moment's "checking…".
   *
   * Started and stopped by the renderer, and idempotent in both directions: this
   * is a subscription, not a task (§23.14), so there is nothing here to cancel
   * and nothing to report as progress.
   */
  watch(rootPath: string, onChanged: (status: SyncStatus) => void): void {
    if (this.#watching) {
      return;
    }
    this.#watching = true;
    this.#watchAbort = new AbortController();
    void this.#watchLoop(rootPath, onChanged, this.#watchAbort.signal).finally(() => {
      this.#watching = false;
    });
  }

  /** Stops the poll. Safe to call when nothing is watching. */
  unwatch(): void {
    this.#watchAbort?.abort();
    this.#watchAbort = undefined;
    this.#watching = false;
  }

  async #watchLoop(
    rootPath: string,
    onChanged: (status: SyncStatus) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const presence = await this.probe();
    if (presence.status !== 'ready') {
      return;
    }
    const client = await this.#clientFor(presence.baseUrl);
    // `since: 0` means "whatever is current", so the first poll never replays
    // the daemon's whole history at a panel that just opened.
    let cursor: EventCursor = { since: 0 };

    while (!signal.aborted) {
      const outcome = await client.send(eventsRequest(cursor.since, EVENT_POLL_SECONDS), {
        signal,
        // Longer than the poll itself, or the client would abort every wait.
        timeoutMs: (EVENT_POLL_SECONDS + 10) * 1_000,
      });
      if (signal.aborted) {
        return;
      }
      if (!outcome.ok) {
        // A daemon that went away is a normal thing to notice, not an error to
        // raise: stop watching and leave the panel showing what it last knew.
        this.#deps.logger.debug('Syncthing event poll ended', { reason: outcome.error.kind });
        return;
      }
      const reduction = reduceEvents(cursor, parseEvents(outcome.value));
      cursor = reduction.cursor;
      if (
        reduction.folders.length === 0 &&
        reduction.devices.length === 0 &&
        !reduction.needsFullRead
      ) {
        continue; // the poll simply timed out with nothing to say
      }
      try {
        onChanged(await this.status(rootPath));
      } catch (cause) {
        this.#deps.logger.debug('Could not refresh sync status', { cause: String(cause) });
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Plumbing                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * A client for `baseUrl`, carrying what the located home vouches for — its
   * API key, and for an HTTPS GUI its own certificate — **only when `baseUrl`
   * is that home's endpoint**. A manual endpoint pointing anywhere else used to
   * be sent this machine's key (review, Low); it now gets no key it was not
   * issued for, and no certificate that is not its own.
   *
   * The config is re-read every time unless the caller just read it, so a
   * rotated key needs no user action (§23.10).
   */
  async #clientFor(baseUrl: string, preloaded?: SyncthingConfig): Promise<SyncthingClient> {
    const home = this.#home;
    const config =
      home === undefined ? undefined : (preloaded ?? (await readSyncthingConfig(home.home)));
    const homeBaseUrl = config?.baseUrl ?? home?.config.baseUrl;
    const apiKey = isHomeEndpoint(baseUrl, homeBaseUrl) ? config?.apiKey : undefined;
    const fetch =
      home !== undefined && guiTransportFor(baseUrl, homeBaseUrl) === 'pinned-https'
        ? ((await this.#pinnedFetch(home.home)) ?? this.#deps.fetch)
        : this.#deps.fetch;
    return new SyncthingClient({
      fetch,
      baseUrl,
      ...(apiKey === undefined ? {} : { apiKey }),
      logger: this.#deps.logger,
    });
  }

  /**
   * The transport for the local daemon's HTTPS GUI, trusting exactly the
   * certificate Syncthing generated for it (review M19). `undefined` — and so
   * the ordinary transport, whose refusal the probe reports as a TLS problem —
   * when there is no certificate to read.
   */
  async #pinnedFetch(home: string): Promise<HttpFetch | undefined> {
    const certificate = await readGuiCertificate(home);
    if (certificate === undefined) {
      return undefined;
    }
    try {
      return pinnedHttpsFetch(certificate);
    } catch (cause) {
      this.#deps.logger.debug('Could not read the Syncthing GUI certificate', {
        cause: String(cause),
      });
      return undefined;
    }
  }

  /**
   * Adds a device to a folder's share list without disturbing the entries already
   * on it — the list as Syncthing has it now, not as it was when pairing began.
   *
   * The PATCH replaces the `devices` array whole, so the daemon's current
   * entries are read first and sent back as they were — an untrusted device
   * keeps its encryption password ({@link shareFolderRequest}). When they cannot
   * be read, nothing is written: a share list sent blind could strip one.
   */
  async #shareFolder(
    client: SyncthingClient,
    folderId: string,
    deviceId: string,
  ): Promise<SyncthingOutcome<unknown>> {
    const live = await client.send(configRequest());
    if (!live.ok) {
      return live;
    }
    const current = liveShareEntries(live.value, folderId);
    if (current === undefined) {
      return {
        ok: false,
        error: {
          kind: 'not-found',
          message: 'Syncthing did not list the folder, so its share list was left as it was.',
        },
      };
    }
    const shared = current.flatMap((entry) => {
      const id = (entry as { deviceID?: unknown } | null)?.deviceID;
      return typeof id === 'string' ? [id] : [];
    });
    return client.send(shareFolderRequest(folderId, [...new Set([...shared, deviceId])], current));
  }

  async #config(baseUrl: string): Promise<SyncthingConfig> {
    // The daemon's live view, which may be ahead of the file on disk; the file
    // is the fallback, and it is what supplies the key in the first place.
    const client = await this.#clientFor(baseUrl);
    const outcome = await client.send(configRequest());
    if (outcome.ok) {
      const parsed = parseLiveConfig(outcome.value);
      if (parsed !== undefined) {
        return parsed;
      }
    }
    return this.#home === undefined
      ? { folders: [], devices: [], malformed: false }
      : readSyncthingConfig(this.#home.home);
  }

  async #coreInfo(): Promise<CoreInfoIndex> {
    const installer = this.#deps.installer;
    if (installer === undefined) {
      return {};
    }
    const root = await installer.installRoot();
    return root === undefined ? {} : installer.readCoreInfo(root);
  }

  /**
   * Records the folder **and** the path it covers. Both, always: a folder id
   * with no path leaves `resolveSaveDirs` answering "not configured", so the
   * override never takes effect — configured-looking and doing nothing.
   */
  async #rememberFolder(folderId: string, sharedSavesPath: string): Promise<void> {
    await this.#deps.settings.update((current) => ({
      ...current,
      sync: {
        ...current.sync,
        folderId,
        sharedSavesPath,
        // A created folder replaces an adopted pair, not sits beside it.
        saveDir: undefined,
        stateDir: undefined,
      },
    }));
  }

  async #rememberDevice(deviceId: string): Promise<void> {
    await this.#deps.settings.update((current) => ({
      ...current,
      sync: {
        ...current.sync,
        deviceIds: [...new Set([...current.sync.deviceIds, deviceId])],
      },
    }));
  }

  /** Where the app looked for Syncthing — shown when it found nothing. */
  get searchedPaths(): readonly string[] {
    return this.#searched;
  }
}

function labelOf(folder: SyncthingFolderConfig): string {
  return folder.label === '' ? folder.id : folder.label;
}

function quoteList(labels: readonly string[]): string {
  const quoted = labels.map((label) => `"${label}"`);
  return quoted.length <= 1
    ? (quoted[0] ?? '')
    : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** The games the join needs, with the core each would launch on (§23.2). */
function gamesOf(index: LibraryIndex | undefined, _sync: SyncSettings): SaveJoinGame[] {
  if (index === undefined) {
    return [];
  }
  const games: SaveJoinGame[] = [];
  for (const [system, list] of Object.entries(index.games)) {
    const core = resolveCore(system);
    for (const game of list) {
      games.push({
        system,
        basename: game.basename,
        romPath: game.romPath,
        ...(core === undefined ? {} : { core }),
      });
    }
  }
  return games;
}

/**
 * `GET /rest/config` answers JSON with the same shape as the XML, so the same
 * `SyncthingConfig` can be built from it — which keeps every caller reading one
 * type whether the answer came from the daemon or from the file.
 */
function parseLiveConfig(value: unknown): SyncthingConfig | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const folders = Array.isArray(raw['folders']) ? raw['folders'] : undefined;
  const devices = Array.isArray(raw['devices']) ? raw['devices'] : undefined;
  if (folders === undefined || devices === undefined) {
    return undefined;
  }
  return {
    folders: folders.map((entry) => {
      const folder = entry as Record<string, unknown>;
      const versioning = folder['versioning'] as Record<string, unknown> | undefined;
      const type = typeof versioning?.['type'] === 'string' ? (versioning['type'] as string) : '';
      return {
        id: String(folder['id'] ?? ''),
        label: String(folder['label'] ?? ''),
        path: String(folder['path'] ?? ''),
        type: String(folder['type'] ?? 'sendreceive'),
        paused: folder['paused'] === true,
        fsWatcherEnabled: folder['fsWatcherEnabled'] !== false,
        ...(type === '' ? {} : { versioning: type }),
        deviceIds: Array.isArray(folder['devices'])
          ? folder['devices']
              .map((device) => String((device as Record<string, unknown>)['deviceID'] ?? ''))
              .filter((id) => id !== '')
          : [],
      };
    }),
    devices: devices.map((entry) => {
      const device = entry as Record<string, unknown>;
      return { id: String(device['deviceID'] ?? ''), name: String(device['name'] ?? '') };
    }),
    malformed: false,
  };
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}
