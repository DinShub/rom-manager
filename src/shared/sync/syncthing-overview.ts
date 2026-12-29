import { isAbsolutePath } from '../library/paths';
import { formatDeviceId, isValidDeviceId, sameDeviceId } from './device-id';
import type { NewFolderType } from './syncthing-api';
import { coversPath } from './syncthing-config';
import type { SyncthingRemote } from './syncthing-remote';
import type { SyncthingPresence } from './sync-status';

/**
 * What the Syncthing tab shows, and what it can ask for.
 *
 * Settings ▸ Saves & sync answers one question — *are my saves syncing?* — and so
 * looks at one folder. This is the other view: everything the daemon has, for
 * someone who already runs Syncthing and would rather not open its web page to
 * add a device or see why a folder is stuck.
 *
 * Pure. `electron/sync/syncthing-console.ts` collects the raw answers and
 * {@link buildOverview} turns them into this. Every reader is tolerant, because
 * this is another program's JSON and it changes between versions.
 */

/** What the settings dialogs edit. Limits are in KiB/s, and 0 means no limit. */
export interface DeviceSettings {
  readonly name: string;
  /** `dynamic` finds the device by itself; anything else is `tcp://host:port`. */
  readonly addresses: readonly string[];
  readonly compression: Compression;
  /** Devices it knows are added here as well. */
  readonly introducer: boolean;
  readonly autoAcceptFolders: boolean;
  readonly maxSendKbps: number;
  readonly maxRecvKbps: number;
}

export type Compression = 'metadata' | 'always' | 'never';

/** `external` runs the user's own command; it is shown and never written. */
export type VersioningKind = 'none' | 'trashcan' | 'simple' | 'staggered' | 'external';

export interface FolderVersioning {
  readonly kind: VersioningKind;
  /** Copies kept, for `simple`. */
  readonly keep: number;
  /** Days kept, for `trashcan` and `staggered`; 0 means for ever. */
  readonly days: number;
}

export type PullOrder =
  'random' | 'alphabetic' | 'smallestFirst' | 'largestFirst' | 'oldestFirst' | 'newestFirst';

export interface FolderSettings {
  readonly label: string;
  readonly type: NewFolderType;
  readonly watchForChanges: boolean;
  /** Seconds between full scans; 0 turns them off. */
  readonly rescanSeconds: number;
  readonly versioning: FolderVersioning;
  readonly order: PullOrder;
  readonly ignorePermissions: boolean;
}

export interface PcSettings {
  readonly name: string;
  readonly localDiscovery: boolean;
  readonly globalDiscovery: boolean;
  readonly relays: boolean;
  readonly natTraversal: boolean;
  readonly maxSendKbps: number;
  readonly maxRecvKbps: number;
  readonly listenAddresses: readonly string[];
}

export interface SyncthingDeviceView {
  readonly id: string;
  readonly name: string;
  readonly paused: boolean;
  readonly connected: boolean;
  readonly address?: string;
  /** ISO time; absent for a device that has never connected. */
  readonly lastSeen?: string;
  /** How much of what is shared with it the device has. Only while connected. */
  readonly percent?: number;
  readonly needBytes: number;
  /** Shared folders the device itself has not accepted yet. */
  readonly notAccepted: readonly string[];
  readonly settings: DeviceSettings;
}

export interface SyncthingFolderView {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly type: string;
  readonly paused: boolean;
  /** Syncthing's own word: `idle`, `scanning`, `syncing`, `error`… */
  readonly state?: string;
  /** The folder as a whole cannot run — its path is gone, say. */
  readonly error?: string;
  readonly globalBytes: number;
  readonly globalFiles: number;
  readonly needBytes: number;
  readonly needItems: number;
  /** Files that would not sync, with the reason, capped by the request. */
  readonly fileErrors: readonly { readonly path: string; readonly error: string }[];
  readonly errorCount: number;
  readonly keepsOldCopies: boolean;
  /** Other devices only; this PC is always part of its own folders. */
  readonly deviceIds: readonly string[];
  /** True for the folder the app's own launches write saves into. */
  readonly carriesSaves: boolean;
  readonly settings: FolderSettings;
}

export interface PendingDevice {
  readonly id: string;
  readonly name?: string;
}

export interface PendingFolder {
  readonly id: string;
  readonly label: string;
  readonly deviceId: string;
  readonly deviceName: string;
  /** This PC already has the folder, so accepting means sharing it back. */
  readonly alreadyHere: boolean;
  /**
   * `receive` — the other device wants this PC to hold an encrypted copy.
   * `password` — the other device's copy is encrypted and a password has to be
   * typed, which this tab does not do.
   */
  readonly encryption?: 'receive' | 'password';
}

export interface SyncthingOverview {
  /** Whose Syncthing this is; absent for this PC's own. */
  readonly remote?: SyncthingRemote;
  readonly presence: SyncthingPresence;
  /** This PC's own settings; its name is what the other devices see. */
  readonly pc?: PcSettings;
  /** A saved setting that Syncthing only picks up when it next starts. */
  readonly restartNeeded: boolean;
  readonly devices: readonly SyncthingDeviceView[];
  readonly folders: readonly SyncthingFolderView[];
  readonly pendingDevices: readonly PendingDevice[];
  readonly pendingFolders: readonly PendingFolder[];
  /** Seen on the network and not added yet. */
  readonly nearbyIds: readonly string[];
}

export type SyncthingAction =
  | {
      readonly kind: 'add-device';
      readonly deviceId: string;
      readonly name: string;
      readonly folderIds: readonly string[];
    }
  /** The edit actions carry only what changed, so nothing else is written back. */
  | {
      readonly kind: 'edit-device';
      readonly deviceId: string;
      readonly change: Partial<DeviceSettings>;
    }
  | {
      readonly kind: 'edit-folder';
      readonly folderId: string;
      readonly change: Partial<FolderSettings>;
      /** The whole `.stignore`, line by line, when it was edited. */
      readonly ignoreLines?: readonly string[];
    }
  | { readonly kind: 'edit-pc'; readonly change: Partial<PcSettings> }
  | { readonly kind: 'pause-device'; readonly deviceId: string; readonly paused: boolean }
  | { readonly kind: 'remove-device'; readonly deviceId: string }
  | { readonly kind: 'dismiss-device'; readonly deviceId: string }
  | {
      readonly kind: 'add-folder';
      /** Given when accepting an offer: both ends must use the same id. */
      readonly folderId?: string;
      readonly label: string;
      readonly path: string;
      readonly type: NewFolderType;
      readonly keepOldCopies: boolean;
      readonly deviceIds: readonly string[];
    }
  | {
      readonly kind: 'share-folder';
      readonly folderId: string;
      readonly deviceId: string;
      readonly shared: boolean;
    }
  | { readonly kind: 'pause-folder'; readonly folderId: string; readonly paused: boolean }
  | { readonly kind: 'rescan-folder'; readonly folderId: string }
  | { readonly kind: 'remove-folder'; readonly folderId: string }
  | { readonly kind: 'dismiss-folder'; readonly folderId: string; readonly deviceId: string };

export interface SyncthingActionResult {
  readonly ok: boolean;
  readonly message: string;
  readonly overview: SyncthingOverview;
}

const FOLDER_TYPES = ['sendreceive', 'sendonly', 'receiveonly', 'receiveencrypted'] as const;
const COMPRESSIONS = ['metadata', 'always', 'never'] as const;
const VERSIONINGS = ['none', 'trashcan', 'simple', 'staggered', 'external'] as const;
const PULL_ORDERS = [
  'random',
  'alphabetic',
  'smallestFirst',
  'largestFirst',
  'oldestFirst',
  'newestFirst',
] as const;
const SECONDS_PER_DAY = 86_400;

/** The tab with nothing in it — what every state but `ready` shows. */
export function emptyOverview(presence: SyncthingPresence): SyncthingOverview {
  return {
    presence,
    restartNeeded: false,
    devices: [],
    folders: [],
    pendingDevices: [],
    pendingFolders: [],
    nearbyIds: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Raw answers → the view                                                      */
/* -------------------------------------------------------------------------- */

export interface OverviewAnswers {
  readonly presence: SyncthingPresence;
  readonly config: unknown;
  readonly connections?: unknown;
  readonly stats?: unknown;
  readonly pendingDevices?: unknown;
  readonly pendingFolders?: unknown;
  readonly discovery?: unknown;
  readonly restartRequired?: unknown;
  /** Folder id → `db/status`. */
  readonly folderStatus: Readonly<Record<string, unknown>>;
  /** Folder id → `folder/errors`. */
  readonly folderErrors: Readonly<Record<string, unknown>>;
  /** Device id → folder id → `db/completion`. */
  readonly completion: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly saves: {
    readonly folderIds: readonly string[];
    readonly directories: readonly string[];
  };
}

/** What a daemon calls itself, which other devices see when it is added. */
export function readOwnName(config: unknown, myId: string): string | undefined {
  const me = list(record(config)['devices'])
    .map(record)
    .find((device) => device['deviceID'] === myId);
  return text(me?.['name']);
}

/** Folders and who they are shared with, before anything else is asked. */
export function readShares(
  config: unknown,
  myId: string | undefined,
): { readonly id: string; readonly paused: boolean; readonly deviceIds: readonly string[] }[] {
  return list(record(config)['folders'])
    .map(record)
    .map((folder) => ({
      id: text(folder['id']) ?? '',
      paused: folder['paused'] === true,
      deviceIds: list(folder['devices'])
        .map((entry) => text(record(entry)['deviceID']) ?? '')
        .filter((id) => id !== '' && id !== myId),
    }))
    .filter((folder) => folder.id !== '');
}

export function buildOverview(answers: OverviewAnswers): SyncthingOverview {
  const { presence } = answers;
  const myId = presence.status === 'ready' ? presence.myId : undefined;
  const config = record(answers.config);
  const configured = list(config['devices']).map(record);
  const connections = record(record(answers.connections)['connections']);
  const stats = record(answers.stats);
  const shares = readShares(config, myId);
  // The deepest folder over each save directory is the one it syncs through. An id
  // on its own counts only where no directory is known (another machine's folders):
  // here, the app's id on some other path is a conflict, not where the saves go.
  const savesIds = new Set(answers.saves.directories.length === 0 ? answers.saves.folderIds : []);
  for (const directory of answers.saves.directories) {
    const over = list(config['folders'])
      .map(record)
      .map((raw) => ({ id: text(raw['id']), path: text(raw['path']) ?? '' }))
      .filter((folder) => coversPath(folder.path, directory))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (over?.id !== undefined) {
      savesIds.add(over.id);
    }
  }

  const folders = list(config['folders'])
    .map(record)
    .flatMap((raw): SyncthingFolderView[] => {
      const id = text(raw['id']);
      if (id === undefined) {
        return [];
      }
      const status = record(answers.folderStatus[id]);
      const path = text(raw['path']) ?? '';
      const state = text(status['state']);
      const error = text(status['error']);
      const fileErrors = list(record(answers.folderErrors[id])['errors'])
        .map(record)
        .map((entry) => ({ path: text(entry['path']) ?? '', error: text(entry['error']) ?? '' }));
      return [
        {
          id,
          label: text(raw['label']) ?? id,
          path,
          type: text(raw['type']) ?? 'sendreceive',
          paused: raw['paused'] === true,
          ...(state === undefined ? {} : { state }),
          ...(error === undefined ? {} : { error }),
          globalBytes: number(status['globalBytes']),
          globalFiles: number(status['globalFiles']),
          needBytes: number(status['needBytes']),
          // `needFiles` leaves out deletions, so a folder waiting only to delete
          // something would read as finished.
          needItems: number(status['needTotalItems']) || number(status['needFiles']),
          fileErrors,
          errorCount: Math.max(number(status['pullErrors']), fileErrors.length),
          keepsOldCopies: text(record(raw['versioning'])['type']) !== undefined,
          deviceIds: shares.find((share) => share.id === id)?.deviceIds ?? [],
          carriesSaves: savesIds.has(id),
          settings: readFolderSettings(raw, id),
        },
      ];
    })
    .sort((a, b) => a.label.localeCompare(b.label));

  const labels = new Map(folders.map((folder) => [folder.id, folder.label]));
  const devices = configured
    .flatMap((raw): SyncthingDeviceView[] => {
      const id = text(raw['deviceID']);
      if (id === undefined || id === myId) {
        return [];
      }
      const connection = record(connections[id]);
      const connected = connection['connected'] === true;
      const address = connected ? text(connection['address']) : undefined;
      const lastSeen = seenAt(record(stats[id])['lastSeen']);
      return [
        {
          id,
          name: text(raw['name']) ?? shortId(id),
          paused: raw['paused'] === true,
          connected,
          ...(address === undefined ? {} : { address }),
          ...(lastSeen === undefined ? {} : { lastSeen }),
          ...(connected
            ? progressOf(answers.completion[id] ?? {}, labels)
            : { needBytes: 0, notAccepted: [] }),
          settings: readDeviceSettings(raw, id),
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const names = new Map(devices.map((device) => [device.id, device.name]));
  const me = configured.find((device) => device['deviceID'] === myId);
  const pendingDevices = Object.entries(record(answers.pendingDevices)).map(
    ([id, entry]): PendingDevice => {
      const name = text(record(entry)['name']);
      return { id, ...(name === undefined ? {} : { name }) };
    },
  );
  const known = [...(myId === undefined ? [] : [myId]), ...names.keys()];

  return {
    presence,
    ...(me === undefined ? {} : { pc: readPcSettings(me, record(config['options'])) }),
    restartNeeded: record(answers.restartRequired)['requiresRestart'] === true,
    devices,
    folders,
    pendingDevices,
    pendingFolders: readPendingFolders(answers.pendingFolders, folders, names),
    nearbyIds: Object.keys(record(answers.discovery)).filter(
      (id) => !known.includes(id) && !pendingDevices.some((pending) => pending.id === id),
    ),
  };
}

function readDeviceSettings(raw: Record<string, unknown>, id: string): DeviceSettings {
  return {
    name: text(raw['name']) ?? shortId(id),
    addresses: strings(raw['addresses']),
    compression: COMPRESSIONS.find((entry) => entry === raw['compression']) ?? 'metadata',
    introducer: raw['introducer'] === true,
    autoAcceptFolders: raw['autoAcceptFolders'] === true,
    maxSendKbps: number(raw['maxSendKbps']),
    maxRecvKbps: number(raw['maxRecvKbps']),
  };
}

function readFolderSettings(raw: Record<string, unknown>, id: string): FolderSettings {
  return {
    label: text(raw['label']) ?? id,
    type: FOLDER_TYPES.find((entry) => entry === raw['type']) ?? 'sendreceive',
    watchForChanges: raw['fsWatcherEnabled'] !== false,
    rescanSeconds: number(raw['rescanIntervalS']),
    versioning: readVersioning(record(raw['versioning'])),
    order: PULL_ORDERS.find((entry) => entry === raw['order']) ?? 'random',
    ignorePermissions: raw['ignorePerms'] === true,
  };
}

function readVersioning(raw: Record<string, unknown>): FolderVersioning {
  // Syncthing keeps these numbers as strings.
  const params = record(raw['params']);
  const kind = VERSIONINGS.find((entry) => entry === raw['type']) ?? 'none';
  const keep = Number.parseInt(String(params['keep']), 10);
  const days =
    kind === 'staggered'
      ? Number.parseInt(String(params['maxAge']), 10) / SECONDS_PER_DAY
      : Number.parseInt(String(params['cleanoutDays']), 10);
  return {
    kind,
    keep: Number.isNaN(keep) ? 10 : keep,
    days: Number.isNaN(days) ? (kind === 'staggered' ? 365 : 0) : Math.round(days),
  };
}

function readPcSettings(me: Record<string, unknown>, options: Record<string, unknown>): PcSettings {
  return {
    name: text(me['name']) ?? '',
    localDiscovery: options['localAnnounceEnabled'] !== false,
    globalDiscovery: options['globalAnnounceEnabled'] !== false,
    relays: options['relaysEnabled'] !== false,
    natTraversal: options['natEnabled'] !== false,
    maxSendKbps: number(options['maxSendKbps']),
    maxRecvKbps: number(options['maxRecvKbps']),
    listenAddresses: strings(options['listenAddresses']),
  };
}

/** One device's share of every folder it is in, as one figure. */
function progressOf(
  completion: Readonly<Record<string, unknown>>,
  labels: ReadonlyMap<string, string>,
): { percent?: number; needBytes: number; notAccepted: string[] } {
  let global = 0;
  let needBytes = 0;
  let needItems = 0;
  let accepted = 0;
  const notAccepted: string[] = [];
  for (const [folderId, value] of Object.entries(completion)) {
    const raw = record(value);
    if (raw['remoteState'] === 'notSharing') {
      // Counting it would hold the device below 100% for a folder it never took.
      notAccepted.push(labels.get(folderId) ?? folderId);
      continue;
    }
    accepted += 1;
    global += number(raw['globalBytes']);
    needBytes += number(raw['needBytes']);
    needItems += number(raw['needItems']) + number(raw['needDeletes']);
  }
  if (accepted === 0) {
    return { needBytes: 0, notAccepted };
  }
  // 100 only when nothing is left: rounding 99.96 up would say "done" too early.
  const percent =
    needBytes === 0 && needItems === 0
      ? 100
      : Math.min(99, Math.floor(global === 0 ? 99 : ((global - needBytes) / global) * 100));
  return { percent: Math.max(0, percent), needBytes, notAccepted };
}

function readPendingFolders(
  value: unknown,
  folders: readonly SyncthingFolderView[],
  names: ReadonlyMap<string, string>,
): PendingFolder[] {
  return Object.entries(record(value)).flatMap(([id, entry]) =>
    Object.entries(record(record(entry)['offeredBy'])).map(([deviceId, offer]): PendingFolder => {
      const raw = record(offer);
      const encryption =
        raw['receiveEncrypted'] === true
          ? 'receive'
          : raw['remoteEncrypted'] === true
            ? 'password'
            : undefined;
      return {
        id,
        label: text(raw['label']) ?? id,
        deviceId,
        deviceName: names.get(deviceId) ?? shortId(deviceId),
        alreadyHere: folders.some((folder) => folder.id === id),
        ...(encryption === undefined ? {} : { encryption }),
      };
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Words                                                                       */
/* -------------------------------------------------------------------------- */

export interface StateLine {
  readonly tone: 'ok' | 'busy' | 'idle' | 'problem';
  readonly text: string;
}

export function describeFolder(folder: SyncthingFolderView): StateLine {
  if (folder.paused) {
    return { tone: 'idle', text: 'Paused' };
  }
  if (folder.error !== undefined || folder.state === 'error') {
    return { tone: 'problem', text: folder.error ?? 'Stopped by an error' };
  }
  if (folder.state === undefined) {
    return { tone: 'idle', text: 'Status unknown' };
  }
  if (folder.state.startsWith('scan')) {
    return { tone: 'busy', text: 'Checking for changes' };
  }
  if (folder.state.startsWith('sync')) {
    return { tone: 'busy', text: `Syncing, ${folderPercent(folder)}%` };
  }
  if (folder.errorCount > 0) {
    return { tone: 'problem', text: `${count(folder.errorCount, 'file')} could not sync` };
  }
  if (folder.needItems > 0) {
    return { tone: 'busy', text: `Waiting for ${count(folder.needItems, 'change')}` };
  }
  return folder.deviceIds.length === 0
    ? { tone: 'idle', text: 'Not shared with any device' }
    : { tone: 'ok', text: 'Up to date' };
}

export function folderPercent(folder: SyncthingFolderView): number {
  return folder.globalBytes === 0
    ? 0
    : Math.min(
        99,
        Math.max(
          0,
          Math.floor(((folder.globalBytes - folder.needBytes) / folder.globalBytes) * 100),
        ),
      );
}

export function describeDevice(device: SyncthingDeviceView, now: Date = new Date()): StateLine {
  if (device.paused) {
    return { tone: 'idle', text: 'Paused' };
  }
  if (!device.connected) {
    // Offline is a normal state for a handheld, never an error (§23.11).
    return {
      tone: 'idle',
      text:
        device.lastSeen === undefined
          ? 'Offline, never connected'
          : `Offline, last seen ${ago(new Date(device.lastSeen), now)}`,
    };
  }
  if (device.percent === undefined) {
    return { tone: 'ok', text: 'Connected' };
  }
  return device.percent === 100
    ? { tone: 'ok', text: 'Connected, up to date' }
    : { tone: 'busy', text: `Connected, ${device.percent}% synced` };
}

export function describeFolderType(type: string): string {
  switch (type) {
    case 'sendonly':
      return 'Send only';
    case 'receiveonly':
      return 'Receive only';
    case 'receiveencrypted':
      return 'Receive, encrypted';
    default:
      return 'Send and receive';
  }
}

/** The first group — how Syncthing's own page abbreviates an id. */
export function shortId(id: string): string {
  return id.slice(0, 7);
}

function ago(then: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${count(minutes, 'minute')} ago`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${count(hours, 'hour')} ago` : `${count(Math.floor(hours / 24), 'day')} ago`;
}

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

/* -------------------------------------------------------------------------- */
/* Asking for a change                                                         */
/* -------------------------------------------------------------------------- */

/**
 * An action as it arrived over IPC, or `undefined` for anything incomplete.
 * Checked rather than trusted: these end in a write to another program's
 * configuration, and a blank id there means something different from "nothing".
 */
export function parseSyncthingAction(value: unknown): SyncthingAction | undefined {
  const raw = record(value);
  const kind = raw['kind'];
  const deviceId = text(raw['deviceId'])?.trim();
  const folderId = text(raw['folderId'])?.trim();
  const flag = (key: string): boolean | undefined =>
    typeof raw[key] === 'boolean' ? raw[key] : undefined;

  switch (kind) {
    case 'add-device':
      return deviceId === undefined
        ? undefined
        : {
            kind,
            deviceId,
            name: text(raw['name'])?.trim() ?? '',
            folderIds: strings(raw['folderIds']),
          };
    case 'edit-device': {
      const change = parseDeviceChange(record(raw['change']));
      return deviceId === undefined || change === undefined
        ? undefined
        : { kind, deviceId, change };
    }
    case 'edit-folder': {
      const change = parseFolderChange(record(raw['change']));
      const lines = raw['ignoreLines'];
      if (folderId === undefined || change === undefined) {
        return undefined;
      }
      return {
        kind,
        folderId,
        change,
        // Blank lines are part of the user's file, so they are kept.
        ...(Array.isArray(lines)
          ? { ignoreLines: lines.filter((line): line is string => typeof line === 'string') }
          : {}),
      };
    }
    case 'edit-pc': {
      const change = parsePcChange(record(raw['change']));
      return change === undefined ? undefined : { kind, change };
    }
    case 'pause-device': {
      const paused = flag('paused');
      return deviceId === undefined || paused === undefined
        ? undefined
        : { kind, deviceId, paused };
    }
    case 'remove-device':
    case 'dismiss-device':
      return deviceId === undefined ? undefined : { kind, deviceId };
    case 'add-folder': {
      const path = text(raw['path'])?.trim();
      const type = FOLDER_TYPES.find((entry) => entry === raw['type']);
      if (path === undefined || !isAbsolutePath(path) || type === undefined) {
        return undefined;
      }
      return {
        kind,
        ...(folderId === undefined ? {} : { folderId }),
        label: text(raw['label'])?.trim() ?? '',
        path,
        type,
        keepOldCopies: flag('keepOldCopies') ?? true,
        deviceIds: strings(raw['deviceIds']),
      };
    }
    case 'share-folder': {
      const shared = flag('shared');
      return folderId === undefined || deviceId === undefined || shared === undefined
        ? undefined
        : { kind, folderId, deviceId, shared };
    }
    case 'pause-folder': {
      const paused = flag('paused');
      return folderId === undefined || paused === undefined
        ? undefined
        : { kind, folderId, paused };
    }
    case 'rescan-folder':
    case 'remove-folder':
      return folderId === undefined ? undefined : { kind, folderId };
    case 'dismiss-folder':
      return folderId === undefined || deviceId === undefined
        ? undefined
        : { kind, folderId, deviceId };
    default:
      return undefined;
  }
}

type Check = (value: unknown) => boolean;

const isFlag: Check = (value) => typeof value === 'boolean';
const isWords: Check = (value) => text(value) !== undefined;
const isCount: Check = (value) => Number.isInteger(value) && (value as number) >= 0;
const isAddressList: Check = (value) =>
  Array.isArray(value) && value.length > 0 && value.every(isWords);
const oneOf =
  (options: readonly string[]): Check =>
  (value) =>
    options.includes(value as string);

const DEVICE_CHECKS: Record<keyof DeviceSettings, Check> = {
  name: isWords,
  addresses: isAddressList,
  compression: oneOf(COMPRESSIONS),
  introducer: isFlag,
  autoAcceptFolders: isFlag,
  maxSendKbps: isCount,
  maxRecvKbps: isCount,
};

const FOLDER_CHECKS: Record<keyof FolderSettings, Check> = {
  label: isWords,
  // An encrypted folder cannot become an ordinary one, or the reverse, in place.
  type: oneOf(FOLDER_TYPES.filter((type) => type !== 'receiveencrypted')),
  watchForChanges: isFlag,
  rescanSeconds: isCount,
  versioning: (value) => {
    const raw = record(value);
    return (
      oneOf(VERSIONINGS.filter((kind) => kind !== 'external'))(raw['kind']) &&
      isCount(raw['keep']) &&
      (raw['kind'] !== 'simple' || (raw['keep'] as number) > 0) &&
      isCount(raw['days'])
    );
  },
  order: oneOf(PULL_ORDERS),
  ignorePermissions: isFlag,
};

const PC_CHECKS: Record<keyof PcSettings, Check> = {
  name: isWords,
  localDiscovery: isFlag,
  globalDiscovery: isFlag,
  relays: isFlag,
  natTraversal: isFlag,
  maxSendKbps: isCount,
  maxRecvKbps: isCount,
  listenAddresses: isAddressList,
};

const parseDeviceChange = (raw: Record<string, unknown>) =>
  checked<DeviceSettings>(raw, DEVICE_CHECKS);
const parseFolderChange = (raw: Record<string, unknown>) =>
  checked<FolderSettings>(raw, FOLDER_CHECKS);
const parsePcChange = (raw: Record<string, unknown>) => checked<PcSettings>(raw, PC_CHECKS);

/** The known fields of `raw`, or `undefined` if any holds a value it may not. */
function checked<T>(
  raw: Record<string, unknown>,
  checks: Record<keyof T & string, Check>,
): Partial<T> | undefined {
  const keys = (Object.keys(checks) as (keyof T & string)[]).filter(
    (key) => raw[key] !== undefined,
  );
  return keys.every((key) => checks[key](raw[key]))
    ? (Object.fromEntries(keys.map((key) => [key, raw[key]])) as Partial<T>)
    : undefined;
}

/** The fields of `next` that differ from `before` — what an edit sends. */
export function changedFields<T extends object>(before: T, next: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(next).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key as keyof T]),
    ),
  ) as Partial<T>;
}

/** A folder change in Syncthing's own field names. */
export function folderPatch(change: Partial<FolderSettings>): Record<string, unknown> {
  const { label, type, watchForChanges, rescanSeconds, versioning, order, ignorePermissions } =
    change;
  return defined({
    label,
    type,
    fsWatcherEnabled: watchForChanges,
    rescanIntervalS: rescanSeconds,
    versioning: versioning === undefined ? undefined : versioningBody(versioning),
    order,
    ignorePerms: ignorePermissions,
  });
}

/** This PC's options in Syncthing's own field names; its name lives on its device entry. */
export function optionsPatch(change: Partial<PcSettings>): Record<string, unknown> {
  return defined({
    localAnnounceEnabled: change.localDiscovery,
    globalAnnounceEnabled: change.globalDiscovery,
    relaysEnabled: change.relays,
    natEnabled: change.natTraversal,
    maxSendKbps: change.maxSendKbps,
    maxRecvKbps: change.maxRecvKbps,
    listenAddresses: change.listenAddresses,
  });
}

function versioningBody(versioning: FolderVersioning): Record<string, unknown> {
  switch (versioning.kind) {
    case 'simple':
      return {
        type: 'simple',
        params: { keep: String(versioning.keep), cleanoutDays: String(versioning.days) },
      };
    case 'trashcan':
      return { type: 'trashcan', params: { cleanoutDays: String(versioning.days) } };
    case 'staggered':
      return {
        type: 'staggered',
        params: { maxAge: String(versioning.days * SECONDS_PER_DAY) },
      };
    default:
      return { type: '' };
  }
}

function defined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** Why a pasted id cannot be added, or `undefined` when it can. */
export function deviceIdProblem(
  id: string,
  overview: Pick<SyncthingOverview, 'devices' | 'presence' | 'remote'>,
): string | undefined {
  if (!isValidDeviceId(id)) {
    return 'That is not a valid device ID. Check for a missing or mistyped character.';
  }
  const { presence } = overview;
  if (
    presence.status === 'ready' &&
    presence.myId !== undefined &&
    sameDeviceId(presence.myId, id)
  ) {
    return `That is ${overview.remote?.name ?? 'this PC'}'s own ID. Use the one shown on the other device.`;
  }
  const existing = overview.devices.find((device) => sameDeviceId(device.id, id));
  return existing === undefined ? undefined : `That device is already here, as "${existing.name}".`;
}

/**
 * A folder's share list with one device added or taken away, every other entry
 * exactly as Syncthing gave it. `undefined` when the config does not hold the
 * folder, so nothing is written from a list that could not be read.
 */
export function changedShareList(
  config: unknown,
  folderId: string,
  deviceId: string,
  shared: boolean,
): readonly unknown[] | undefined {
  const folder = list(record(config)['folders'])
    .map(record)
    .find((entry) => entry['id'] === folderId);
  if (folder === undefined || !Array.isArray(folder['devices'])) {
    return undefined;
  }
  const entries: readonly unknown[] = folder['devices'];
  const isTarget = (entry: unknown): boolean =>
    sameDeviceId(text(record(entry)['deviceID']) ?? '', deviceId);
  if (!shared) {
    return entries.filter((entry) => !isTarget(entry));
  }
  return entries.some(isTarget) ? entries : [...entries, { deviceID: formatDeviceId(deviceId) }];
}

/* -------------------------------------------------------------------------- */

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function strings(value: unknown): string[] {
  return list(value).filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
  );
}

/** Syncthing writes the epoch for "never", which is not a time anyone was seen. */
function seenAt(value: unknown): string | undefined {
  const at = text(value);
  const time = at === undefined ? Number.NaN : Date.parse(at);
  return at === undefined || Number.isNaN(time) || time <= 86_400_000 ? undefined : at;
}
