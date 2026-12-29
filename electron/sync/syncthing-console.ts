import { randomInt } from 'node:crypto';

import { formatDeviceId, sameDeviceId } from '../../src/shared/sync/device-id';
import {
  addDeviceRequest,
  configRequest,
  connectionsRequest,
  dbCompletionRequest,
  dbStatusRequest,
  deviceStatsRequest,
  discoveryRequest,
  dismissDeviceRequest,
  dismissFolderRequest,
  eventsRequest,
  folderErrorsRequest,
  ignoresRequest,
  newFolderRequest,
  parseEvents,
  parseFolderStatus,
  parseIgnores,
  patchDeviceRequest,
  patchFolderRequest,
  patchOptionsRequest,
  pendingDevicesRequest,
  pendingFoldersRequest,
  removeDeviceRequest,
  removeFolderRequest,
  restartRequiredRequest,
  scanRequest,
  setIgnoresRequest,
} from '../../src/shared/sync/syncthing-api';
import type { SyncthingRequest } from '../../src/shared/sync/syncthing-api';
import type { SyncthingPresence } from '../../src/shared/sync/sync-status';
import { describeConnection, isRemotePath } from '../../src/shared/sync/syncthing-remote';
import type { ConnectRemoteResult, SyncthingRemote } from '../../src/shared/sync/syncthing-remote';
import {
  buildOverview,
  changedShareList,
  deviceIdProblem,
  emptyOverview,
  folderPatch,
  optionsPatch,
  readShares,
  shortId,
} from '../../src/shared/sync/syncthing-overview';
import type {
  PcSettings,
  SyncthingAction,
  SyncthingActionResult,
  SyncthingOverview,
} from '../../src/shared/sync/syncthing-overview';
import { pathKey } from '../../src/shared/library/paths';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';
import type { SyncStore } from './sync-store';
import type { SyncthingClient } from './syncthing-client';
import type { SyncthingRemotes } from './syncthing-remotes';

/**
 * The Syncthing tab's half of the main process: the whole daemon, rather than
 * the one folder `SyncStore` looks after.
 *
 * It reads everything and changes one thing at a time, always because the user
 * clicked it. It still never installs, starts, stops or restarts the daemon, and
 * nothing here touches a synced file — removing a folder removes it from
 * Syncthing's configuration and leaves what is on disk.
 */

export interface SyncthingConsoleDeps {
  /** Finds the daemon and its key, so there is one way of doing that. */
  readonly sync: Pick<SyncStore, 'connect'>;
  readonly remotes: SyncthingRemotes;
  readonly settings: Pick<SettingsStore, 'read' | 'update'>;
  readonly logger: Logger;
}

const WATCHED_EVENTS = [
  'StateChanged',
  'FolderSummary',
  'FolderCompletion',
  'FolderErrors',
  'FolderPaused',
  'FolderResumed',
  'DeviceConnected',
  'DeviceDisconnected',
  'DevicePaused',
  'DeviceResumed',
  'ConfigSaved',
  'PendingDevicesChanged',
  'PendingFoldersChanged',
] as const;

/** An idle daemon still gets a fresh look this often, for "last seen". */
const EVENT_POLL_SECONDS = 30;
/** A busy sync sends events in bursts; one re-read answers all of them. */
const MIN_REFRESH_GAP_MS = 1_500;
/** How soon a daemon that is not running is looked for again. */
const RETRY_MS = 5_000;

const SCAN_REFUSAL_MS = 1_000;
const SCAN_TIMEOUT_MS = 30 * 60_000;

/** One daemon, found and ready to be asked; `client` only when it answered. */
interface Connection {
  readonly presence: SyncthingPresence;
  readonly client?: SyncthingClient;
  /** Absent for this PC's own. */
  readonly remote?: SyncthingRemote;
}

type Ready = Connection & { readonly client: SyncthingClient };

type Outcome = { readonly ok: boolean; readonly message: string };

export class SyncthingConsole {
  readonly #deps: SyncthingConsoleDeps;
  #watch: AbortController | undefined;
  /** Whose Syncthing the running watch follows. */
  #watched: string | undefined;
  /** Changes run one after another: a share list is read, edited and written back. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Folders here that hold saves. The id is the same on every machine. */
  #savesFolderIds: readonly string[] = [];

  constructor(deps: SyncthingConsoleDeps) {
    this.#deps = deps;
  }

  /** `target` is another machine's device ID everywhere here; without one, this PC. */
  async #connect(target: string | undefined): Promise<Connection> {
    if (target === undefined) {
      return this.#deps.sync.connect();
    }
    return (
      (await this.#deps.remotes.connect(target)) ?? {
        presence: { status: 'unreachable', baseUrl: '', reason: 'It is no longer connected here.' },
        remote: { id: target, name: 'that machine', baseUrl: '' },
      }
    );
  }

  remotes(): Promise<readonly SyncthingRemote[]> {
    return this.#deps.remotes.list();
  }

  async addRemote(address: string, apiKey: string): Promise<ConnectRemoteResult> {
    const { presence } = await this.#deps.sync.connect();
    const localId = presence.status === 'ready' ? presence.myId : undefined;
    return this.#deps.remotes.add(address, apiKey, localId);
  }

  forgetRemote(id: string): Promise<readonly SyncthingRemote[]> {
    return this.#deps.remotes.forget(id);
  }

  async overview(target?: string): Promise<SyncthingOverview> {
    return this.#read(await this.#connect(target));
  }

  async #read({ presence, client, remote }: Connection): Promise<SyncthingOverview> {
    const whose = remote === undefined ? {} : { remote };
    if (client === undefined) {
      return { ...emptyOverview(presence), ...whose };
    }
    const ask = async (request: SyncthingRequest): Promise<unknown> => {
      const answer = await client.send(request);
      return answer.ok ? answer.value : undefined;
    };

    const config = await client.send(configRequest());
    if (!config.ok) {
      // Everything below hangs off this answer. Without it the tab would show an
      // empty Syncthing, which reads as "your folders are gone".
      return {
        ...emptyOverview({
          status: 'unreachable',
          baseUrl: client.baseUrl,
          reason: config.error.message,
        }),
        ...whose,
      };
    }
    const myId = presence.status === 'ready' ? presence.myId : undefined;
    const shares = readShares(config.value, myId).filter((folder) => !folder.paused);
    const [
      connections,
      stats,
      pendingDevices,
      pendingFolders,
      discovery,
      restartRequired,
      statuses,
      settings,
    ] = await Promise.all([
      ask(connectionsRequest()),
      ask(deviceStatsRequest()),
      ask(pendingDevicesRequest()),
      ask(pendingFoldersRequest()),
      ask(discoveryRequest()),
      ask(restartRequiredRequest()),
      Promise.all(shares.map(async ({ id }) => [id, await ask(dbStatusRequest(id))] as const)),
      this.#deps.settings.read(),
    ]);

    const connected = connectedIds(connections);
    const [errors, completions] = await Promise.all([
      Promise.all(
        statuses
          .filter(([, status]) => parseFolderStatus(status).pullErrors > 0)
          .map(async ([id]) => [id, await ask(folderErrorsRequest(id))] as const),
      ),
      Promise.all(
        shares.flatMap((folder) =>
          folder.deviceIds
            .filter((device) => connected.has(device))
            .map(
              async (device) =>
                [device, folder.id, await ask(dbCompletionRequest(folder.id, device))] as const,
            ),
        ),
      ),
    ]);
    const completion: Record<string, Record<string, unknown>> = {};
    for (const [device, folder, answer] of completions) {
      if (answer !== undefined) {
        (completion[device] ??= {})[folder] = answer;
      }
    }

    const { sync } = settings;
    const overview = buildOverview({
      presence,
      config: config.value,
      connections,
      stats,
      pendingDevices,
      pendingFolders,
      discovery,
      restartRequired,
      folderStatus: Object.fromEntries(statuses),
      folderErrors: Object.fromEntries(errors),
      completion,
      saves: {
        folderIds: [
          ...(sync.folderId === undefined ? [] : [sync.folderId]),
          ...(remote === undefined ? [] : this.#savesFolderIds),
        ],
        // Paths on this PC, which mean nothing on another machine.
        directories:
          remote === undefined
            ? [sync.sharedSavesPath, sync.saveDir, sync.stateDir].filter(
                (entry) => entry !== undefined,
              )
            : [],
      },
    });
    if (remote === undefined) {
      this.#savesFolderIds = overview.folders
        .filter((folder) => folder.carriesSaves)
        .map((folder) => folder.id);
    }
    return { ...overview, ...whose };
  }

  async act(action: SyncthingAction, target?: string): Promise<SyncthingActionResult> {
    const run = this.#queue.then(async (): Promise<Outcome> => {
      const { presence, client, remote } = await this.#connect(target);
      if (client === undefined) {
        return { ok: false, message: describeConnection(presence, remote) };
      }
      const to: Ready = { presence, client, ...(remote === undefined ? {} : { remote }) };
      const outcome = await this.#perform(to, action);
      this.#deps.logger.info('Syncthing change', { kind: action.kind, ok: outcome.ok });
      return outcome;
    });
    this.#queue = run.catch(() => undefined);
    const outcome = await run;
    return { ...outcome, overview: await this.overview(target) };
  }

  async #perform(to: Ready, action: SyncthingAction): Promise<Outcome> {
    const { client } = to;
    switch (action.kind) {
      case 'add-device':
        return this.#addDevice(to, action);
      case 'edit-device':
        return send(
          client,
          // The settings use Syncthing's own names for a device's fields.
          patchDeviceRequest(action.deviceId, { ...action.change }),
          'Device settings saved.',
        );
      case 'edit-folder':
        return this.#editFolder(client, action);
      case 'edit-pc':
        return this.#editPc(to, action.change);
      case 'pause-device':
        return send(
          client,
          patchDeviceRequest(action.deviceId, { paused: action.paused }),
          action.paused ? 'Device paused.' : 'Device resumed.',
        );
      case 'remove-device':
        return this.#removeDevice(to, action.deviceId);
      case 'dismiss-device':
        return send(client, dismissDeviceRequest(action.deviceId), 'Request dismissed.');
      case 'add-folder':
        return this.#addFolder(to, action);
      case 'share-folder':
        return share(client, action.folderId, action.deviceId, action.shared);
      case 'pause-folder':
        return send(
          client,
          patchFolderRequest(action.folderId, { paused: action.paused }),
          action.paused ? 'Folder paused.' : 'Folder resumed.',
        );
      case 'rescan-folder':
        return this.#rescan(client, action.folderId);
      case 'remove-folder':
        return send(
          client,
          removeFolderRequest(action.folderId),
          `Folder removed from Syncthing. Its files are still on ${place(to)}.`,
        );
      case 'dismiss-folder':
        return send(
          client,
          dismissFolderRequest(action.folderId, action.deviceId),
          'Request dismissed.',
        );
    }
  }

  /** `undefined` when Syncthing will not say, so nobody edits a blank by mistake. */
  async ignoreLines(folderId: string, target?: string): Promise<readonly string[] | undefined> {
    const { client } = await this.#connect(target);
    const answer = await client?.send(ignoresRequest(folderId));
    return answer?.ok === true ? parseIgnores(answer.value) : undefined;
  }

  async #editFolder(
    client: SyncthingClient,
    action: Extract<SyncthingAction, { kind: 'edit-folder' }>,
  ): Promise<Outcome> {
    const saved: Outcome = { ok: true, message: 'Folder settings saved.' };
    const change = folderPatch(action.change);
    if (Object.keys(change).length > 0) {
      const outcome = await send(client, patchFolderRequest(action.folderId, change), '');
      if (!outcome.ok) {
        return outcome;
      }
    }
    if (action.ignoreLines !== undefined) {
      const outcome = await send(
        client,
        setIgnoresRequest(action.folderId, action.ignoreLines),
        '',
      );
      if (!outcome.ok) {
        return { ok: false, message: `The ignore patterns were not saved: ${outcome.message}` };
      }
    }
    return saved;
  }

  async #editPc(to: Ready, change: Partial<PcSettings>): Promise<Outcome> {
    const { client, presence, remote } = to;
    const saved: Outcome = { ok: true, message: 'Settings saved.' };
    if (change.name !== undefined) {
      const myId = presence.status === 'ready' ? presence.myId : undefined;
      if (myId === undefined) {
        return { ok: false, message: `Syncthing did not say which device is ${place(to)}.` };
      }
      const outcome = await send(client, patchDeviceRequest(myId, { name: change.name }), '');
      if (!outcome.ok) {
        return outcome;
      }
      if (remote !== undefined) {
        await this.#deps.remotes.rename(remote.id, change.name);
      }
    }
    const options = optionsPatch(change);
    return Object.keys(options).length === 0
      ? saved
      : send(client, patchOptionsRequest(options), saved.message);
  }

  async #addDevice(
    to: Ready,
    action: Extract<SyncthingAction, { kind: 'add-device' }>,
  ): Promise<Outcome> {
    const { client } = to;
    const problem = deviceIdProblem(action.deviceId, await this.#read(to));
    if (problem !== undefined) {
      return { ok: false, message: problem };
    }
    const id = formatDeviceId(action.deviceId);
    const name = action.name === '' ? shortId(id) : action.name;
    const added = await send(client, addDeviceRequest(id, name), '');
    if (!added.ok) {
      return added;
    }
    const failures: string[] = [];
    for (const folderId of action.folderIds) {
      const shared = await share(client, folderId, id, true);
      if (!shared.ok) {
        failures.push(shared.message);
      }
    }
    return failures.length > 0
      ? {
          ok: false,
          message: `Added "${name}", but not every folder was shared with it: ${failures.join(' ')}`,
        }
      : { ok: true, message: `Added "${name}". Accept ${place(to)} on that device to finish.` };
  }

  /**
   * Syncthing answers a scan request only when the scan is over, which on a big
   * folder is minutes. Wait long enough to hear a refusal, then leave it to it —
   * the folder's own state shows the rest.
   */
  async #rescan(client: SyncthingClient, folderId: string): Promise<Outcome> {
    const started: Outcome = { ok: true, message: 'Checking for changes.' };
    const scan = client.send(scanRequest(folderId), { timeoutMs: SCAN_TIMEOUT_MS });
    return Promise.race([
      scan.then((answer) => (answer.ok ? started : { ok: false, message: answer.error.message })),
      pause(SCAN_REFUSAL_MS, new AbortController().signal).then(() => started),
    ]);
  }

  async #removeDevice({ client, remote }: Ready, deviceId: string): Promise<Outcome> {
    const outcome = await send(client, removeDeviceRequest(deviceId), 'Device removed.');
    if (outcome.ok && remote === undefined) {
      // The app shares a new saves folder with the devices it remembers, so one
      // that was removed has to be forgotten here too.
      await this.#deps.settings.update((current) => ({
        ...current,
        sync: {
          ...current.sync,
          deviceIds: current.sync.deviceIds.filter((id) => !sameDeviceId(id, deviceId)),
        },
      }));
    }
    return outcome;
  }

  async #addFolder(
    to: Ready,
    action: Extract<SyncthingAction, { kind: 'add-folder' }>,
  ): Promise<Outcome> {
    // POST replaces a folder that has the same id, so an existing one has to be
    // caught here rather than left for Syncthing to refuse.
    const { client, remote } = to;
    const overview = await this.#read(to);
    if (overview.presence.status !== 'ready') {
      return { ok: false, message: describeConnection(overview.presence, remote) };
    }
    if (remote !== undefined && !isRemotePath(action.path)) {
      return {
        ok: false,
        message: `Type the whole path on ${remote.name}, starting with / or ~/.`,
      };
    }
    const id = action.folderId ?? newFolderId();
    const clash = overview.folders.find(
      (folder) => folder.id === id || pathKey(folder.path) === pathKey(action.path),
    );
    if (clash !== undefined) {
      return { ok: false, message: `Syncthing already syncs ${clash.path}, as "${clash.label}".` };
    }
    const label = action.label === '' ? id : action.label;
    return send(
      client,
      newFolderRequest({
        id,
        label,
        path: action.path,
        type: action.type,
        keepOldCopies: action.keepOldCopies,
        deviceIds: action.deviceIds,
      }),
      `Now syncing "${label}".`,
    );
  }

  /* ---------------------------------------------------------------------- */

  /**
   * Pushes a fresh overview whenever Syncthing says something changed, for as
   * long as the tab is open. Unlike `SyncStore.watch` it outlives the daemon: the
   * tab is where someone looks while starting Syncthing, so it keeps trying.
   */
  watch(onChanged: (overview: SyncthingOverview) => void, target?: string): void {
    if (this.#watch !== undefined && this.#watched === target) {
      return;
    }
    this.unwatch();
    this.#watched = target;
    const controller = new AbortController();
    this.#watch = controller;
    void this.#watchLoop(onChanged, target, controller.signal);
  }

  unwatch(): void {
    this.#watch?.abort();
    this.#watch = undefined;
  }

  async #watchLoop(
    onChanged: (overview: SyncthingOverview) => void,
    target: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const push = async (): Promise<boolean> => {
      const overview = await this.overview(target);
      if (!signal.aborted) {
        onChanged(overview);
      }
      return overview.presence.status === 'ready';
    };
    while (!signal.aborted) {
      try {
        if (await push()) {
          await this.#followEvents(push, target, signal);
        }
      } catch (cause) {
        this.#deps.logger.debug('Syncthing watch failed', { cause: String(cause) });
      }
      await pause(RETRY_MS, signal);
    }
  }

  /** Returns when the daemon stops answering; event ids start over after that. */
  async #followEvents(
    push: () => Promise<boolean>,
    target: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const { client } = await this.#connect(target);
    let since = 0;
    while (client !== undefined && !signal.aborted) {
      const answer = await client.send(
        eventsRequest(since, EVENT_POLL_SECONDS, WATCHED_EVENTS),
        // Longer than the poll itself, or every quiet wait would be cut short.
        { signal, timeoutMs: (EVENT_POLL_SECONDS + 10) * 1_000 },
      );
      if (!answer.ok || signal.aborted) {
        if (!signal.aborted) {
          await push();
        }
        return;
      }
      since = parseEvents(answer.value).at(-1)?.id ?? since;
      if (!(await push())) {
        return;
      }
      await pause(MIN_REFRESH_GAP_MS, signal);
    }
  }
}

const place = ({ remote }: Connection): string => remote?.name ?? 'this PC';

async function send(
  client: SyncthingClient,
  request: SyncthingRequest,
  done: string,
): Promise<Outcome> {
  const answer = await client.send(request);
  return answer.ok ? { ok: true, message: done } : { ok: false, message: answer.error.message };
}

async function share(
  client: SyncthingClient,
  folderId: string,
  deviceId: string,
  shared: boolean,
): Promise<Outcome> {
  const config = await client.send(configRequest());
  if (!config.ok) {
    return { ok: false, message: config.error.message };
  }
  // The PATCH replaces the list, so the entries go back whole: one can carry an
  // encryption password that a bare id would erase.
  const entries = changedShareList(config.value, folderId, deviceId, shared);
  if (entries === undefined) {
    return { ok: false, message: 'Syncthing no longer has that folder.' };
  }
  return send(
    client,
    patchFolderRequest(folderId, { devices: entries }),
    shared ? 'Folder shared. Accept it on the other device.' : 'Folder no longer shared.',
  );
}

function connectedIds(connections: unknown): Set<string> {
  const entries = Object.entries(
    (connections as { connections?: Record<string, { connected?: unknown }> } | undefined)
      ?.connections ?? {},
  );
  return new Set(entries.filter(([, entry]) => entry?.connected === true).map(([id]) => id));
}

/** `abcde-fghij`, the shape Syncthing's own page generates. */
function newFolderId(): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz2345679';
  const part = (): string =>
    Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
  return `${part()}-${part()}`;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish);
  });
}
