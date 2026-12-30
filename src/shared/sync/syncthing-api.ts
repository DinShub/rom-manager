/**
 * Syncthing's REST API, as pure request descriptions and response parsers
 * (§23.10, task 27.4).
 *
 * The transport is one `fetch` in `electron/sync/syncthing-client.ts`; every
 * decision about *what* to ask and *what an answer means* lives here, where it
 * is unit-testable against recorded bodies rather than a running daemon.
 *
 * The endpoint list is **data, not convention** ({@link SYNCTHING_ENDPOINTS}),
 * because §23.10's most important content is what is *absent*:
 *
 * - no `PUT /rest/config` — one stale read and the app has silently reverted a
 *   change the user made in Syncthing's own UI;
 * - no `POST /rest/db/override` — on a `sendreceive` folder that **discards the
 *   other device's changes**, which is precisely the data loss this whole
 *   section exists to prevent;
 * - no `/rest/system/restart` or `/shutdown` — the daemon's lifetime is not this
 *   app's to decide.
 *
 * The Syncthing tab (tier 4) does edit the daemon's configuration, because
 * managing devices and folders without opening Syncthing's own page is what it is
 * for. It stays inside the same line: every write names one device or one folder,
 * and only ever follows a click. Removing either changes Syncthing's
 * configuration and leaves the files on disk alone.
 *
 * A test asserts every request this module can build is in the table, so the
 * refusals stay refusals as the file grows.
 */

/** Every endpoint §23.10 allows, with the tier that introduced it. */
export const SYNCTHING_ENDPOINTS = [
  { method: 'GET', path: '/rest/noauth/health', tier: 1 },
  { method: 'GET', path: '/rest/system/version', tier: 1 },
  { method: 'GET', path: '/rest/system/status', tier: 1 },
  { method: 'GET', path: '/rest/system/connections', tier: 1 },
  { method: 'GET', path: '/rest/config', tier: 1 },
  { method: 'GET', path: '/rest/db/status', tier: 2 },
  { method: 'GET', path: '/rest/db/completion', tier: 2 },
  { method: 'GET', path: '/rest/db/need', tier: 2 },
  { method: 'POST', path: '/rest/db/scan', tier: 2 },
  { method: 'GET', path: '/rest/events', tier: 2 },
  { method: 'POST', path: '/rest/config/folders', tier: 3 },
  { method: 'PATCH', path: '/rest/config/folders', tier: 3 },
  { method: 'GET', path: '/rest/db/ignores', tier: 3 },
  { method: 'POST', path: '/rest/db/ignores', tier: 3 },
  { method: 'GET', path: '/rest/svc/deviceid', tier: 3 },
  { method: 'POST', path: '/rest/config/devices', tier: 3 },
  { method: 'GET', path: '/rest/cluster/pending/devices', tier: 3 },
  { method: 'GET', path: '/rest/config/restart-required', tier: 3 },
  { method: 'PATCH', path: '/rest/config/devices', tier: 4 },
  { method: 'DELETE', path: '/rest/config/devices', tier: 4 },
  { method: 'PATCH', path: '/rest/config/options', tier: 4 },
  { method: 'DELETE', path: '/rest/config/folders', tier: 4 },
  { method: 'DELETE', path: '/rest/cluster/pending/devices', tier: 4 },
  { method: 'GET', path: '/rest/cluster/pending/folders', tier: 4 },
  { method: 'DELETE', path: '/rest/cluster/pending/folders', tier: 4 },
  { method: 'GET', path: '/rest/folder/errors', tier: 4 },
  { method: 'GET', path: '/rest/stats/device', tier: 4 },
  { method: 'GET', path: '/rest/system/discovery', tier: 4 },
] as const;

export type SyncthingMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface SyncthingRequest {
  readonly method: SyncthingMethod;
  /** Path only; the client joins it to the base URL. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  /** JSON body for POST/PATCH; absent for GET and for the ignores text write. */
  readonly body?: unknown;
  /** `/rest/noauth/health` is the one request that needs no key (§23.10). */
  readonly needsKey: boolean;
}

/** True when a request only touches an endpoint §23.10 allows. */
export function isAllowedRequest(request: SyncthingRequest): boolean {
  return SYNCTHING_ENDPOINTS.some(
    (endpoint) =>
      endpoint.method === request.method &&
      (endpoint.path === request.path || request.path.startsWith(`${endpoint.path}/`)),
  );
}

/* -------------------------------------------------------------------------- */
/* Tier 1 — is it there, who am I, what does it already have                   */
/* -------------------------------------------------------------------------- */

/** Needs no key, so *"is it running"* and *"is my key right"* stay separate. */
export function healthRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/noauth/health', needsKey: false };
}

/**
 * Whether a `/rest/noauth/health` body actually came from Syncthing.
 *
 * The probe used to treat **any HTTP 200 on that port** as "Syncthing is here",
 * and the very next call sends the API key. Ports are not reserved: a dev
 * server, another app's admin interface, or anything else that happened to bind
 * 8384 would answer 200 and be handed the user's Syncthing credentials.
 *
 * Syncthing answers `{"status":"OK"}`. Requiring that is cheap, and a service
 * that is not Syncthing has no reason to produce it.
 */
export function isSyncthingHealth(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  const status = (body as { status?: unknown }).status;
  return typeof status === 'string' && status.toUpperCase() === 'OK';
}

export function versionRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/system/version', needsKey: true };
}

/** Carries `myID` — the id the handheld needs, shown with a copy button (§23.11). */
export function statusRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/system/status', needsKey: true };
}

export function configRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/config', needsKey: true };
}

export function connectionsRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/system/connections', needsKey: true };
}

/* -------------------------------------------------------------------------- */
/* Tier 2 — what is outstanding, and the kick                                  */
/* -------------------------------------------------------------------------- */

export function dbStatusRequest(folder: string): SyncthingRequest {
  return { method: 'GET', path: '/rest/db/status', query: { folder }, needsKey: true };
}

export function dbCompletionRequest(folder: string, device?: string): SyncthingRequest {
  return {
    method: 'GET',
    path: '/rest/db/completion',
    query: { folder, ...(device === undefined ? {} : { device }) },
    needsKey: true,
  };
}

/** *Which* files are outstanding — so the warning can name the game (§23.5). */
export function dbNeedRequest(folder: string, page = 1, perpage = 100): SyncthingRequest {
  return {
    method: 'GET',
    path: '/rest/db/need',
    query: { folder, page: String(page), perpage: String(perpage) },
    needsKey: true,
  };
}

/** §23.6's kick at session end. muOS performs the mirror image at every launch. */
export function scanRequest(folder: string, subpath?: string): SyncthingRequest {
  return {
    method: 'POST',
    path: '/rest/db/scan',
    query: { folder, ...(subpath === undefined || subpath === '' ? {} : { sub: subpath }) },
    needsKey: true,
  };
}

/**
 * The long poll behind the transfer panel (§23.11). `since` is tracked by the
 * caller; a gap in the ids resolves to one full re-read rather than a number
 * that quietly stopped being true.
 */
export function eventsRequest(
  since: number,
  timeoutSeconds = 60,
  events: readonly string[] = [
    'FolderSummary',
    'StateChanged',
    'ItemFinished',
    'DeviceConnected',
    'DeviceDisconnected',
  ],
): SyncthingRequest {
  return {
    method: 'GET',
    path: '/rest/events',
    query: {
      since: String(Math.max(0, Math.trunc(since))),
      timeout: String(Math.max(1, Math.trunc(timeoutSeconds))),
      events: events.join(','),
    },
    needsKey: true,
  };
}

/* -------------------------------------------------------------------------- */
/* Tier 3 — create the folder, share it, pair                                  */
/* -------------------------------------------------------------------------- */

/** The folder body §23.4 specifies, every field inverted from §19's. */
export interface SavesFolderInput {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly deviceIds?: readonly string[];
  /** How many old copies versioning keeps. §23.4 says ~10; a save is kilobytes. */
  readonly keepVersions?: number;
}

export function savesFolderBody(input: SavesFolderInput): Record<string, unknown> {
  return {
    id: input.id,
    label: input.label,
    path: input.path,
    // There is no source of truth for a save — that is the feature. `sendonly`
    // would silently discard whichever device the user played on second.
    type: 'sendreceive',
    devices: (input.deviceIds ?? []).map((deviceID) => ({ deviceID })),
    // muOS documents that *Watch for Changes* only works on FAT32; on exFAT it
    // never fires. §23.6's explicit kick replaces it.
    fsWatcherEnabled: false,
    rescanIntervalS: 3600,
    // With no send-only side this **is** the safety mechanism (§23.4). Params
    // are strings — Syncthing's own config writes them that way.
    versioning: {
      type: 'simple',
      params: { keep: String(input.keepVersions ?? 10) },
      cleanupIntervalS: 3600,
    },
  };
}

export function createFolderRequest(input: SavesFolderInput): SyncthingRequest {
  return {
    method: 'POST',
    path: '/rest/config/folders',
    body: savesFolderBody(input),
    needsKey: true,
  };
}

/**
 * Adds a device to an existing folder's share list — a **partial** body, which
 * is why this is `PATCH` and not the `PUT` §23.10 refuses: the app states the
 * one field it means to change and leaves every other setting the user chose.
 *
 * A PATCH still replaces the `devices` array whole, though, and each entry in
 * it carries more than an id — an untrusted device's `encryptionPassword`, an
 * `introducedBy`. So `current` — the folder's entries as the daemon holds them
 * ({@link liveShareEntries}) — are sent back exactly as they were, and only a
 * device new to the folder is written as a bare id. Without it, sharing an
 * adopted folder with a handheld would silently strip the encryption from a
 * device the user set up as untrusted.
 */
export function shareFolderRequest(
  folderId: string,
  deviceIds: readonly string[],
  current: readonly unknown[] = [],
): SyncthingRequest {
  return {
    method: 'PATCH',
    path: `/rest/config/folders/${encodeURIComponent(folderId)}`,
    body: { devices: deviceIds.map((deviceID) => entryFor(current, deviceID) ?? { deviceID }) },
    needsKey: true,
  };
}

/**
 * A folder's `devices` entries from a `GET /rest/config` answer, untouched —
 * the input {@link shareFolderRequest} needs to keep them. `undefined` when the
 * answer does not have the folder, so a caller can refuse to write a share list
 * it could not read first.
 *
 * Kept as raw values on purpose, and never on `SyncthingFolderConfig`: that type
 * crosses IPC to the renderer, and these entries can hold encryption passwords.
 */
export function liveShareEntries(
  config: unknown,
  folderId: string,
): readonly unknown[] | undefined {
  const folders = (config as { folders?: unknown } | null)?.folders;
  if (!Array.isArray(folders)) {
    return undefined;
  }
  const folder = folders.find((entry) => (entry as { id?: unknown } | null)?.id === folderId) as
    { devices?: unknown } | undefined;
  return Array.isArray(folder?.devices) ? folder.devices : undefined;
}

function entryFor(current: readonly unknown[], deviceId: string): unknown {
  const wanted = deviceId.toUpperCase();
  return current.find((entry) => {
    const id = (entry as { deviceID?: unknown } | null)?.deviceID;
    return typeof id === 'string' && id.toUpperCase() === wanted;
  });
}

export function ignoresRequest(folder: string): SyncthingRequest {
  return { method: 'GET', path: '/rest/db/ignores', query: { folder }, needsKey: true };
}

/**
 * Writes `.stignore` **through Syncthing** so it reloads the patterns itself
 * (§23.8); the direct file write is the fallback, in the store.
 */
export function setIgnoresRequest(folder: string, lines: readonly string[]): SyncthingRequest {
  return {
    method: 'POST',
    path: '/rest/db/ignores',
    query: { folder },
    body: { ignore: [...lines] },
    needsKey: true,
  };
}

/** Validates a pasted id before it is written anywhere (§23.11). */
export function deviceIdRequest(id: string): SyncthingRequest {
  return { method: 'GET', path: '/rest/svc/deviceid', query: { id }, needsKey: true };
}

export function addDeviceRequest(deviceId: string, name: string): SyncthingRequest {
  return {
    method: 'POST',
    path: '/rest/config/devices',
    body: { deviceID: deviceId, name, addresses: ['dynamic'], autoAcceptFolders: false },
    needsKey: true,
  };
}

/**
 * Devices that have *tried to connect*. §23.11's warning applies: they only do
 * that if they already know this PC's id, so this is the *second* handheld's
 * path and the post-reset one — never the first step.
 */
export function pendingDevicesRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/cluster/pending/devices', needsKey: true };
}

export function restartRequiredRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/config/restart-required', needsKey: true };
}

/* -------------------------------------------------------------------------- */
/* Tier 4 — the Syncthing tab                                                  */
/* -------------------------------------------------------------------------- */

/** The folder types the tab can create, in Syncthing's own words. */
export type NewFolderType = 'sendreceive' | 'sendonly' | 'receiveonly' | 'receiveencrypted';

export interface NewFolderInput {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly type: NewFolderType;
  /** Simple versioning, ten copies — what the saves folder uses too (§23.4). */
  readonly keepOldCopies: boolean;
  readonly deviceIds: readonly string[];
}

/** Everything left out here takes the default the user set in Syncthing. */
export function newFolderRequest(input: NewFolderInput): SyncthingRequest {
  return {
    method: 'POST',
    path: '/rest/config/folders',
    body: {
      id: input.id,
      label: input.label,
      path: input.path,
      type: input.type,
      devices: input.deviceIds.map((deviceID) => ({ deviceID })),
      ...(input.keepOldCopies
        ? { versioning: { type: 'simple', params: { keep: '10' }, cleanupIntervalS: 3600 } }
        : {}),
    },
    needsKey: true,
  };
}

/** Only the fields named in `change` move; Syncthing keeps the rest. */
export function patchDeviceRequest(
  deviceId: string,
  change: Readonly<Record<string, unknown>>,
): SyncthingRequest {
  return { method: 'PATCH', path: configItem('devices', deviceId), body: change, needsKey: true };
}

export function patchFolderRequest(
  folderId: string,
  change: Readonly<Record<string, unknown>>,
): SyncthingRequest {
  return { method: 'PATCH', path: configItem('folders', folderId), body: change, needsKey: true };
}

/** Settings for this PC as a whole. The web page's own address and login are not among them. */
export function patchOptionsRequest(change: Readonly<Record<string, unknown>>): SyncthingRequest {
  return { method: 'PATCH', path: '/rest/config/options', body: change, needsKey: true };
}

export function removeDeviceRequest(deviceId: string): SyncthingRequest {
  return { method: 'DELETE', path: configItem('devices', deviceId), needsKey: true };
}

export function removeFolderRequest(folderId: string): SyncthingRequest {
  return { method: 'DELETE', path: configItem('folders', folderId), needsKey: true };
}

/** Folders another device has offered and this one has not accepted. */
export function pendingFoldersRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/cluster/pending/folders', needsKey: true };
}

/** Forgets the request. Syncthing asks again the next time the device connects. */
export function dismissDeviceRequest(device: string): SyncthingRequest {
  return {
    method: 'DELETE',
    path: '/rest/cluster/pending/devices',
    query: { device },
    needsKey: true,
  };
}

export function dismissFolderRequest(folder: string, device: string): SyncthingRequest {
  return {
    method: 'DELETE',
    path: '/rest/cluster/pending/folders',
    query: { folder, device },
    needsKey: true,
  };
}

export function folderErrorsRequest(folder: string): SyncthingRequest {
  return {
    method: 'GET',
    path: '/rest/folder/errors',
    query: { folder, page: '1', perpage: '20' },
    needsKey: true,
  };
}

export function deviceStatsRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/stats/device', needsKey: true };
}

/** Devices seen on the network — so one can be picked rather than typed. */
export function discoveryRequest(): SyncthingRequest {
  return { method: 'GET', path: '/rest/system/discovery', needsKey: true };
}

/**
 * One item's path. A blank id would name the whole collection, which for a
 * DELETE is not a mistake to leave to the other end to catch.
 */
function configItem(collection: 'devices' | 'folders', id: string): string {
  if (id.trim() === '') {
    throw new Error(`A ${collection} request needs an id.`);
  }
  return `/rest/config/${collection}/${encodeURIComponent(id)}`;
}

/* -------------------------------------------------------------------------- */
/* Parsers — every one tolerant, because this is another program's JSON         */
/* -------------------------------------------------------------------------- */

export interface SystemStatus {
  /** This machine's device id — every manual fallback needs it (§23.11). */
  readonly myID?: string;
  readonly uptimeSeconds?: number;
}

export function parseSystemStatus(value: unknown): SystemStatus {
  const raw = asRecord(value);
  const myID = asString(raw['myID']);
  const uptime = asNumber(raw['uptime']);
  return {
    ...(myID === undefined ? {} : { myID }),
    ...(uptime === undefined ? {} : { uptimeSeconds: uptime }),
  };
}

/** `GET /rest/db/status` — what this device still has to do for a folder. */
export interface FolderStatus {
  /** `idle` | `scanning` | `syncing` | `error` … — Syncthing's own word. */
  readonly state?: string;
  readonly needBytes: number;
  readonly needFiles: number;
  readonly globalBytes: number;
  readonly localBytes: number;
  readonly pullErrors: number;
}

export function parseFolderStatus(value: unknown): FolderStatus {
  const raw = asRecord(value);
  const state = asString(raw['state']);
  return {
    ...(state === undefined ? {} : { state }),
    needBytes: asNumber(raw['needBytes']) ?? 0,
    needFiles: asNumber(raw['needFiles']) ?? 0,
    globalBytes: asNumber(raw['globalBytes']) ?? 0,
    localBytes: asNumber(raw['localBytes']) ?? 0,
    pullErrors: asNumber(raw['pullErrors']) ?? 0,
  };
}

/** `GET /rest/db/completion` — how far along the *other* device is. */
export interface FolderCompletion {
  readonly completion: number;
  readonly needBytes: number;
  readonly needItems: number;
  /**
   * `valid` once the remote accepted the share; `notSharing` until it does, and
   * `paused` when it has. §23.11: confirm this rather than assuming acceptance.
   */
  readonly remoteState?: string;
}

export function parseFolderCompletion(value: unknown): FolderCompletion {
  const raw = asRecord(value);
  const remoteState = asString(raw['remoteState']);
  return {
    completion: asNumber(raw['completion']) ?? 0,
    needBytes: asNumber(raw['needBytes']) ?? 0,
    needItems: asNumber(raw['needItems']) ?? 0,
    ...(remoteState === undefined ? {} : { remoteState }),
  };
}

/** `GET /rest/db/need` — the file names, which is what lets a warning name a game. */
export function parseNeededFiles(value: unknown): string[] {
  const raw = asRecord(value);
  const names: string[] = [];
  for (const key of ['progress', 'queued', 'rest']) {
    const list = raw[key];
    if (!Array.isArray(list)) {
      continue;
    }
    for (const entry of list) {
      const name = asString(asRecord(entry)['name']);
      if (name !== undefined) {
        names.push(name);
      }
    }
  }
  return names;
}

/** One `/rest/events` entry, reduced to what the transfer panel reads. */
export interface SyncthingEvent {
  readonly id: number;
  readonly type: string;
  readonly time?: string;
  readonly folder?: string;
  readonly device?: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export function parseEvents(value: unknown): SyncthingEvent[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const events: SyncthingEvent[] = [];
  for (const entry of value) {
    const raw = asRecord(entry);
    const id = asNumber(raw['id']);
    const type = asString(raw['type']);
    if (id === undefined || type === undefined) {
      continue;
    }
    const data = asRecord(raw['data']);
    const time = asString(raw['time']);
    const folder = asString(data['folder']) ?? asString(raw['folder']);
    const device = asString(data['device']) ?? asString(raw['device']);
    events.push({
      id,
      type,
      ...(time === undefined ? {} : { time }),
      ...(folder === undefined ? {} : { folder }),
      ...(device === undefined ? {} : { device }),
      data,
    });
  }
  return events;
}

/** `GET /rest/system/connections` — which peers are connected right now. */
export function parseConnections(value: unknown): Record<string, boolean> {
  const connections = asRecord(asRecord(value)['connections']);
  const result: Record<string, boolean> = {};
  for (const [device, entry] of Object.entries(connections)) {
    result[device] = asRecord(entry)['connected'] === true;
  }
  return result;
}

/** `GET /rest/db/ignores` — the patterns as stored, before any merge. */
export function parseIgnores(value: unknown): string[] {
  const raw = asRecord(value);
  const lines = raw['ignore'];
  return Array.isArray(lines)
    ? lines.filter((line): line is string => typeof line === 'string')
    : [];
}

/** `GET /rest/cluster/pending/devices` — id → the name it announced itself as. */
export function parsePendingDevices(value: unknown): { id: string; name?: string }[] {
  return Object.entries(asRecord(value)).map(([id, entry]) => {
    const name = asString(asRecord(entry)['name']);
    return { id, ...(name === undefined ? {} : { name }) };
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
