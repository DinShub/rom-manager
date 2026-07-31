import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { baseUrlFor, emptySyncthingConfig, parseSyncthingConfig } from '../../src/shared/sync/syncthing-config';
import type { SyncthingConfig } from '../../src/shared/sync/syncthing-config';
import type { Logger } from '../logger';

/**
 * Finding Syncthing's home (§23.10, task 27.4).
 *
 * Thin by construction: it tries a list of paths in order, reads whichever file
 * exists, and hands the bytes to the pure parser. It decides nothing — including
 * that not finding one is a *problem*. **Not installed is a normal answer**
 * (§23.1), and the caller's response to it is the manual and a link, never an
 * error dialog.
 *
 * The API key is **re-read here every time and never persisted** (§23.10). A key
 * rotated in Syncthing's own UI therefore needs no action from the user, and a
 * copy of somebody's credential never lands in `settings.json` — which is a
 * plain-text file this app deliberately keeps free of secrets.
 */

export interface SyncthingHome {
  /** The folder holding `config.xml`, `cert.pem` and the rest. */
  readonly home: string;
  readonly configPath: string;
  readonly config: SyncthingConfig;
}

export interface LocateOptions {
  /** A folder the user pointed at, tried first (§23.10's escape hatch). */
  readonly override?: string;
  /** Injectable for the tests and the smoke script. */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The candidate list, in order and with the reason each is on it. Exported so
 * the *"not installed"* panel can say where it looked rather than merely that it
 * failed — which is the difference between a dead end and a next step.
 */
export function candidateHomes(env: NodeJS.ProcessEnv = process.env): string[] {
  const local = env['LOCALAPPDATA'];
  const roaming = env['APPDATA'];
  const home = env['USERPROFILE'] ?? env['HOME'];
  const candidates: string[] = [];
  if (local !== undefined && local.trim() !== '') {
    // The documented Windows location.
    candidates.push(path.join(local, 'Syncthing'));
    // SyncTrayzor keeps its own home, which is where most Windows users land.
    candidates.push(path.join(local, 'SyncTrayzor', 'syncthing'));
  }
  if (roaming !== undefined && roaming.trim() !== '') {
    // Older installs and some wrappers.
    candidates.push(path.join(roaming, 'Syncthing'));
  }
  if (home !== undefined && home.trim() !== '') {
    // Where a non-Windows build would put it; harmless to try.
    candidates.push(path.join(home, '.config', 'syncthing'));
    candidates.push(path.join(home, '.local', 'state', 'syncthing'));
  }
  return candidates;
}

/** The `config.xml` inside a Syncthing home. */
export function configPathFor(home: string): string {
  return path.join(home, 'config.xml');
}

/** The certificate the device id is derived from (§23.11). */
export function certificatePathFor(home: string): string {
  return path.join(home, 'cert.pem');
}

/**
 * Probes the candidates in order; **first that parses wins**. A file that exists
 * but is malformed does not stop the search — a half-written config in one
 * location should not hide a good one in the next.
 */
export async function locateSyncthing(
  options: LocateOptions = {},
): Promise<{ found?: SyncthingHome; searched: readonly string[] }> {
  const env = options.env ?? process.env;
  const homes = [
    ...(options.override === undefined || options.override.trim() === ''
      ? []
      : [options.override.trim()]),
    ...candidateHomes(env),
  ];
  const searched: string[] = [];
  for (const home of homes) {
    const configPath = configPathFor(home);
    searched.push(configPath);
    const text = await readTextFile(configPath);
    if (text === undefined) {
      continue;
    }
    const config = parseSyncthingConfig(text);
    // A config with neither a key nor an address is not a Syncthing home, even
    // if something at that path parsed as XML.
    if (config.apiKey === undefined && config.baseUrl === undefined) {
      continue;
    }
    return { found: { home, configPath, config }, searched };
  }
  return { searched };
}

/** Re-reads a known home — the path a rotated key takes back into the app. */
export async function readSyncthingConfig(home: string): Promise<SyncthingConfig> {
  const text = await readTextFile(configPathFor(home));
  return text === undefined ? emptySyncthingConfig() : parseSyncthingConfig(text);
}

/** The certificate's PEM text, or `undefined` when there is none to read. */
export async function readCertificate(home: string): Promise<string | undefined> {
  return readTextFile(certificatePathFor(home));
}

/**
 * A card in a reader (§23.12). muOS bind-mounts `syncthing` from
 * `<SD>/MUOS/syncthing`, so a card the user has plugged in *is* the device's
 * config — readable with no network, no daemon, and no pairing.
 *
 * **Read-only, always.** Editing a config whose daemon is not running to be told
 * means the daemon overwrites it on next start, silently discarding whatever the
 * app wrote — so the app reads the card and asks the *running* device to change.
 */
export function muosSyncthingHome(cardRoot: string): string {
  return path.join(cardRoot, 'MUOS', 'syncthing');
}

/** The card's synced save tree — the other end of §23.4's folder pair. */
export function muosSaveRoot(cardRoot: string): string {
  return path.join(cardRoot, 'MUOS', 'save');
}

/**
 * Reads a muOS card's Syncthing configuration, if that card has one. Every
 * failure — no card, no `MUOS/`, Syncthing never enabled — is the same normal
 * answer: `undefined`, and the user follows §23.16's instructions by hand.
 */
export async function readMuosCard(
  cardRoot: string,
  logger?: Logger,
): Promise<{ home: string; config: SyncthingConfig; certificate?: string } | undefined> {
  const home = muosSyncthingHome(cardRoot);
  const text = await readTextFile(configPathFor(home));
  if (text === undefined) {
    logger?.info('No Syncthing config on the card', { home });
    return undefined;
  }
  const certificate = await readCertificate(home);
  return {
    home,
    config: parseSyncthingConfig(text),
    ...(certificate === undefined ? {} : { certificate }),
  };
}

/** The base URL for a device on the network — muOS binds its GUI on 7070 (§23.12). */
export function deviceBaseUrl(address: string): string | undefined {
  const value = address.trim();
  return baseUrlFor(value.includes(':') || value.startsWith('http') ? value : `${value}:7070`);
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}
