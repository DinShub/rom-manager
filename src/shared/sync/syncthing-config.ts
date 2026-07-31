import { pathKey } from '../library/paths';
import { childElements, firstChildElement, parseXml, rootElement, textOf } from '../library/xml';
import type { XmlElement } from '../library/xml';

/**
 * Reading Syncthing's `config.xml` (§23.10, task 27.4).
 *
 * The front door is two values — the GUI address and the API key — and they live
 * in a file the app can read. That is not a hack: **muOS's own scripts `sed` the
 * same element out of the same file** before curling the REST API (§23.15), so
 * this is the documented way to talk to a local Syncthing, used by the firmware
 * on the other end of the sync.
 *
 * Pure, and built on §6's tolerant XML reader, which matters more here than it
 * looks: this file belongs to another program, it is rewritten whenever that
 * program feels like it, and it may be read mid-write. Nothing here throws — a
 * config that cannot be understood comes back as far as it parsed, and
 * *not found* is a normal answer leading to the manual (§23.16), never an error.
 *
 * Shapes are taken from a real Windows config (version 52) rather than from the
 * documentation: `<folder>` and `<device>` are **direct children of
 * `<configuration>`**, folder settings are **attributes**, a folder's share list
 * is its nested `<device>` children, and versioning is *off* when `<versioning>`
 * has no `<type>` — which is what the live config on the machine this was
 * written on looked like, and precisely the state §23.4 warns about.
 */

/** What one `<folder>` says about itself, as far as this app cares. */
export interface SyncthingFolderConfig {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  /** `sendreceive` | `sendonly` | `receiveonly` — §23.4 requires the first. */
  readonly type: string;
  readonly paused: boolean;
  readonly fsWatcherEnabled: boolean;
  /**
   * The versioning strategy, or `undefined` for none. §23.4 calls this the
   * single most important setting in the section: with no send-only side, it is
   * the *whole* safety mechanism.
   */
  readonly versioning?: string;
  /** Device ids this folder is shared with. */
  readonly deviceIds: readonly string[];
}

export interface SyncthingDeviceConfig {
  readonly id: string;
  readonly name: string;
}

export interface SyncthingConfig {
  /** `<configuration version="…">` — recorded, never acted on. */
  readonly version?: string;
  /** As written: `127.0.0.1:8384`, `0.0.0.0:8384`, `:8384`. */
  readonly guiAddress?: string;
  /** The address made reachable — see `baseUrlFor`. */
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly folders: readonly SyncthingFolderConfig[];
  readonly devices: readonly SyncthingDeviceConfig[];
  /** True when the document did not parse cleanly; the rest is what survived. */
  readonly malformed: boolean;
}

/** An empty config — the shape *not found* and *unparseable* both produce. */
export function emptySyncthingConfig(): SyncthingConfig {
  return { folders: [], devices: [], malformed: false };
}

/**
 * Parses a `config.xml`. Never throws: a truncated file yields whatever elements
 * closed, flagged `malformed`, exactly as §6 treats a half-written gamelist.
 */
export function parseSyncthingConfig(text: string): SyncthingConfig {
  const document = parseXml(text);
  const root = rootElement(document);
  if (root === undefined || root.name.toLowerCase() !== 'configuration') {
    return { ...emptySyncthingConfig(), malformed: true };
  }

  const gui = firstChildElement(root, 'gui');
  const address = gui === undefined ? undefined : trimmed(textOf(elementOf(gui, 'address')));
  const apiKey = gui === undefined ? undefined : trimmed(textOf(elementOf(gui, 'apikey')));
  const tls = gui !== undefined && attribute(gui, 'tls') === 'true';
  const baseUrl = address === undefined ? undefined : baseUrlFor(address, tls);
  const version = trimmed(attribute(root, 'version') ?? '');

  return {
    ...(version === undefined ? {} : { version }),
    ...(address === undefined ? {} : { guiAddress: address }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKey === undefined ? {} : { apiKey }),
    folders: childElements(root, 'folder').map(readFolder).filter((folder) => folder.id !== ''),
    devices: childElements(root, 'device').map(readDevice).filter((device) => device.id !== ''),
    malformed: document.malformed === true,
  };
}

/**
 * A GUI address as a URL the app can actually reach.
 *
 * `0.0.0.0` and `::` mean *listening on everything*, which is not an address to
 * connect to — the loopback is. Getting this wrong produces a connection that
 * fails on some machines and works on others, which is the worst kind of bug to
 * be told about second-hand.
 */
export function baseUrlFor(address: string, tls = false): string | undefined {
  const value = address.trim();
  if (value === '') {
    return undefined;
  }
  const scheme = tls ? 'https' : 'http';
  // Already a URL (a manual override may be typed as one).
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return `${url.protocol}//${normaliseHost(url.hostname)}${url.port === '' ? '' : `:${url.port}`}`;
    } catch {
      return undefined;
    }
  }
  const { host, port } = splitHostPort(value);
  if (port !== '' && !/^\d+$/.test(port)) {
    return undefined;
  }
  return `${scheme}://${normaliseHost(host)}${port === '' ? '' : `:${port}`}`;
}

/**
 * Splits `host:port`, which needs a rule because IPv6 is full of colons: a bare
 * `::` is the wildcard address, not a host called `:`. Brackets decide when they
 * are there, one colon means a port, and anything else is all host.
 */
function splitHostPort(value: string): { host: string; port: string } {
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1) {
      return { host: value, port: '' };
    }
    const rest = value.slice(close + 1);
    return { host: value.slice(0, close + 1), port: rest.startsWith(':') ? rest.slice(1) : '' };
  }
  const first = value.indexOf(':');
  if (first === -1 || first !== value.lastIndexOf(':')) {
    return { host: value, port: '' };
  }
  return { host: value.slice(0, first), port: value.slice(first + 1) };
}

/** Any wildcard bind, and an empty host, resolve to the loopback. */
function normaliseHost(host: string): string {
  const value = host.trim().replace(/^\[|\]$/g, '');
  if (value === '' || value === '0.0.0.0' || value === '::' || value === '[::]') {
    return '127.0.0.1';
  }
  return value.includes(':') ? `[${value}]` : value;
}

/**
 * The folder already syncing a path, if there is one — §23.5's **adopt before
 * create**. Creating a second folder over a path Syncthing already has is an
 * error it rejects, and adopting is what a user who set this up by hand wants.
 */
export function findFolderByPath(
  config: SyncthingConfig,
  path: string,
): SyncthingFolderConfig | undefined {
  const wanted = pathKey(path);
  return config.folders.find((folder) => pathKey(folder.path) === wanted);
}

/** The folder with this id, if any — the other half of adoption. */
export function findFolderById(
  config: SyncthingConfig,
  id: string,
): SyncthingFolderConfig | undefined {
  const wanted = id.trim().toLowerCase();
  return config.folders.find((folder) => folder.id.toLowerCase() === wanted);
}

/**
 * What is wrong with a folder for save syncing, in the user's words. Empty means
 * nothing is. Reported rather than fixed: an adopted folder is the user's, and
 * silently switching someone's `sendonly` backup to `sendreceive` would be the
 * app changing a decision it did not make.
 */
export function describeFolderProblems(folder: SyncthingFolderConfig): string[] {
  const problems: string[] = [];
  if (folder.type !== 'sendreceive') {
    problems.push(
      `it is "${folder.type}", so saves would only travel one way — a session on ` +
        `the other device would be discarded rather than synced`,
    );
  }
  if (folder.versioning === undefined) {
    problems.push(
      'file versioning is off — with no send-only side, versioning is the whole ' +
        'safety net, and ten copies of a save cost kilobytes',
    );
  }
  if (folder.paused) {
    problems.push('it is paused, so nothing is being transferred at all');
  }
  return problems;
}

function readFolder(element: XmlElement): SyncthingFolderConfig {
  // The strategy is an **attribute** on `<versioning>` — the live config's
  // versioning-off folders still carry a `<versioning>` block full of cleanup
  // settings, so the block's presence proves nothing. A `<type>` child is
  // accepted too, since older configs wrote it that way.
  const versioning = firstChildElement(element, 'versioning');
  const type =
    versioning === undefined
      ? undefined
      : (trimmed(attribute(versioning, 'type') ?? '') ??
        trimmed(textOf(elementOf(versioning, 'type'))));
  return {
    id: attribute(element, 'id') ?? '',
    label: attribute(element, 'label') ?? '',
    path: attribute(element, 'path') ?? '',
    type: attribute(element, 'type') ?? 'sendreceive',
    paused: booleanChild(element, 'paused'),
    // Syncthing's own default is on; absent therefore reads as on.
    fsWatcherEnabled: attribute(element, 'fsWatcherEnabled') !== 'false',
    ...(type === undefined ? {} : { versioning: type }),
    deviceIds: childElements(element, 'device')
      .map((device) => attribute(device, 'id') ?? '')
      .filter((id) => id !== ''),
  };
}

function readDevice(element: XmlElement): SyncthingDeviceConfig {
  return {
    id: attribute(element, 'id') ?? '',
    name: attribute(element, 'name') ?? '',
  };
}

/** A child element's value, via a throwaway empty element so `textOf` is safe. */
function elementOf(parent: XmlElement, name: string): XmlElement {
  return (
    firstChildElement(parent, name) ?? { kind: 'element', name, attributes: [], children: [] }
  );
}

function booleanChild(element: XmlElement, name: string): boolean {
  return trimmed(textOf(elementOf(element, name))) === 'true';
}

function attribute(element: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  return element.attributes.find((entry) => entry.name.toLowerCase() === lower)?.value;
}

function trimmed(value: string): string | undefined {
  const text = value.trim();
  return text === '' ? undefined : text;
}
