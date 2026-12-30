import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import type { TLSSocket } from 'node:tls';

import { sameDeviceId } from '../../src/shared/sync/device-id';
import type { SyncthingPresence } from '../../src/shared/sync/sync-status';
import {
  configRequest,
  healthRequest,
  isSyncthingHealth,
  parseSystemStatus,
  statusRequest,
  versionRequest,
} from '../../src/shared/sync/syncthing-api';
import { readOwnName } from '../../src/shared/sync/syncthing-overview';
import { parseRemoteAddress } from '../../src/shared/sync/syncthing-remote';
import type { ConnectRemoteResult, SyncthingRemote } from '../../src/shared/sync/syncthing-remote';
import { writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';
import { SyncthingClient } from './syncthing-client';
import type { HttpFetch } from './syncthing-client';

/**
 * Other machines whose Syncthing the tab manages, and the way to talk to them.
 *
 * An API key is full control of that Syncthing, so three things hold here: it is
 * stored encrypted, it never goes to the renderer, and it is only ever sent to
 * the machine it was given for. Syncthing's certificate is self-signed, so no
 * authority can vouch for it; the one seen when the machine was added is
 * remembered, and a different one later is refused before anything is sent.
 */
interface StoredRemote extends SyncthingRemote {
  readonly apiKey: string;
  /** SHA-256 of the certificate that machine presented when it was added. */
  readonly fingerprint: string;
}

/** Electron's `safeStorage`, handed in so this can run without Electron. */
export interface Cipher {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(bytes: Buffer): string;
}

export interface SyncthingRemotesDeps {
  readonly userDataPath: string;
  readonly cipher: Cipher;
  readonly logger: Logger;
}

const FILE_NAME = 'syncthing-remotes.bin';
const CONNECT_TIMEOUT_MS = 6_000;

export class SyncthingRemotes {
  readonly #deps: SyncthingRemotesDeps;
  readonly #filePath: string;
  #loaded: Promise<readonly StoredRemote[]> | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: SyncthingRemotesDeps) {
    this.#deps = deps;
    this.#filePath = path.join(deps.userDataPath, FILE_NAME);
  }

  async list(): Promise<readonly SyncthingRemote[]> {
    return (await this.#stored()).map(({ id, name, baseUrl }) => ({ id, name, baseUrl }));
  }

  /** `undefined` for a machine that is not, or no longer, connected here. */
  async connect(
    id: string,
  ): Promise<
    { remote: SyncthingRemote; presence: SyncthingPresence; client?: SyncthingClient } | undefined
  > {
    const stored = (await this.#stored()).find((entry) => entry.id === id);
    if (stored === undefined) {
      return undefined;
    }
    const { name, baseUrl } = stored;
    const client = this.#client(stored);
    const presence = await probe(client);
    const remote = { id, name, baseUrl };
    if (presence.status !== 'ready') {
      return { remote, presence };
    }
    // Behind a tunnel or a reused address the same URL can become another
    // machine, and a change meant for one must not land on the other.
    if (presence.myId === undefined || !sameDeviceId(presence.myId, id)) {
      return {
        remote,
        presence: {
          status: 'unreachable',
          baseUrl,
          reason: 'A different Syncthing now answers at its address.',
        },
      };
    }
    return { remote, presence, client };
  }

  async add(address: string, apiKey: string, localId?: string): Promise<ConnectRemoteResult> {
    const refuse = async (message: string): Promise<ConnectRemoteResult> => ({
      ok: false,
      message,
      remotes: await this.list(),
    });
    const baseUrl = parseRemoteAddress(address);
    if (baseUrl === undefined) {
      return refuse('That is not an address. Type its IP address, such as 192.168.1.50.');
    }
    let fingerprint: string | undefined;
    try {
      const socket = await openTls(baseUrl);
      fingerprint = socket.getPeerCertificate().fingerprint256;
      socket.destroy();
    } catch (cause) {
      return refuse(`Nothing answered at ${baseUrl}. ${describe(cause)}`);
    }
    if (fingerprint === undefined || fingerprint === '') {
      // Nothing to pin means nothing to recognise it by, and the key goes next.
      return refuse(`${baseUrl} did not show a certificate, so its identity cannot be checked.`);
    }
    const client = this.#client({ baseUrl, apiKey: apiKey.trim(), fingerprint });
    const presence = await probe(client);
    if (presence.status === 'unauthorised') {
      return refuse('Syncthing answered, but rejected the API key. Copy it again.');
    }
    if (presence.status !== 'ready' || presence.myId === undefined) {
      return refuse(
        presence.status === 'unreachable' ? presence.reason : 'Syncthing did not answer properly.',
      );
    }
    const id = presence.myId;
    if (localId !== undefined && sameDeviceId(localId, id)) {
      return refuse("That is this PC's own Syncthing, which is already here.");
    }
    const config = await client.send(configRequest());
    const name =
      (config.ok ? readOwnName(config.value, id) : undefined) ?? new URL(baseUrl).hostname;

    const saved = await this.#change((current) => [
      ...current.filter((entry) => entry.id !== id),
      { id, name, baseUrl, apiKey: apiKey.trim(), fingerprint },
    ]);
    this.#deps.logger.info('Connected to another Syncthing');
    return {
      ok: true,
      message: saved
        ? `Connected to ${name}.`
        : `Connected to ${name} until the app closes. This system cannot store its key safely.`,
      remotes: await this.list(),
      id,
    };
  }

  async forget(id: string): Promise<readonly SyncthingRemote[]> {
    await this.#change((current) => current.filter((entry) => entry.id !== id));
    return this.list();
  }

  /** Keeps the switcher's name in step when the machine is renamed. */
  async rename(id: string, name: string): Promise<void> {
    await this.#change((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, name } : entry)),
    );
  }

  #client(remote: Pick<StoredRemote, 'baseUrl' | 'apiKey' | 'fingerprint'>): SyncthingClient {
    return new SyncthingClient({
      fetch: pinnedFetch(remote.fingerprint),
      baseUrl: remote.baseUrl,
      apiKey: remote.apiKey,
      logger: this.#deps.logger,
    });
  }

  #stored(): Promise<readonly StoredRemote[]> {
    return (this.#loaded ??= this.#load());
  }

  async #load(): Promise<readonly StoredRemote[]> {
    const { cipher, logger } = this.#deps;
    try {
      const bytes = await readFile(this.#filePath);
      const parsed: unknown = JSON.parse(cipher.decryptString(bytes));
      return Array.isArray(parsed) ? parsed.filter(isStoredRemote) : [];
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'ENOENT') {
        logger.warn('Could not read the other Syncthing machines', { cause: describe(cause) });
      }
      return [];
    }
  }

  /** False when the change holds only until the app closes. */
  #change(edit: (current: readonly StoredRemote[]) => readonly StoredRemote[]): Promise<boolean> {
    const run = this.#queue.then(async () => {
      const next = edit(await this.#stored());
      const { cipher } = this.#deps;
      const canStore = cipher.isEncryptionAvailable();
      if (canStore) {
        await writeFileAtomic(this.#filePath, cipher.encryptString(JSON.stringify(next)));
      }
      this.#loaded = Promise.resolve(next);
      return canStore;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

async function probe(client: SyncthingClient): Promise<SyncthingPresence> {
  const { baseUrl } = client;
  const health = await client.send(healthRequest());
  if (!health.ok || !isSyncthingHealth(health.value)) {
    return {
      status: 'unreachable',
      baseUrl,
      reason: health.ok ? 'What answers there is not Syncthing.' : health.error.message,
    };
  }
  const [status, version] = await Promise.all([
    client.send(statusRequest()),
    client.send<{ version?: unknown }>(versionRequest()),
  ]);
  if (!status.ok) {
    return status.error.kind === 'unauthorised'
      ? { status: 'unauthorised', baseUrl }
      : { status: 'unreachable', baseUrl, reason: status.error.message };
  }
  const myId = parseSystemStatus(status.value).myID;
  const text = version.ok ? version.value?.version : undefined;
  return {
    status: 'ready',
    baseUrl,
    ...(typeof text === 'string' ? { version: text } : {}),
    ...(myId === undefined ? {} : { myId }),
  };
}

/**
 * Opens TLS to a machine whose certificate no authority signed. Node's own check
 * is off because it could only ever fail; with `fingerprint` given, the exact
 * certificate is required instead, before the socket is handed to anyone.
 */
function openTls(baseUrl: string, fingerprint?: string, signal?: AbortSignal): Promise<TLSSocket> {
  const url = new URL(baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host,
      port: Number(url.port === '' ? 443 : url.port),
      rejectUnauthorized: false,
    });
    const fail = (cause: Error): void => {
      signal?.removeEventListener('abort', abort);
      socket.destroy();
      reject(new Error(describe(cause)));
    };
    const abort = (): void => fail(new Error('It took too long to answer.'));
    socket.setTimeout(CONNECT_TIMEOUT_MS, abort);
    socket.once('error', fail);
    signal?.addEventListener('abort', abort);
    if (signal?.aborted === true) {
      abort();
      return;
    }
    socket.once('secureConnect', () => {
      if (fingerprint !== undefined && socket.getPeerCertificate().fingerprint256 !== fingerprint) {
        fail(
          new Error(
            'Its certificate has changed, so the key was not sent. If you reinstalled Syncthing there, disconnect it and connect again.',
          ),
        );
        return;
      }
      signal?.removeEventListener('abort', abort);
      socket.off('error', fail);
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}

/** One socket per request, never pooled: a pooled one could skip the check. */
function pinnedFetch(fingerprint: string): HttpFetch {
  return async (url, init = {}) => {
    const socket = await openTls(url, fingerprint, init.signal);
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        url.replace(/^https:/, 'http:'),
        {
          method: init.method ?? 'GET',
          headers: { ...init.headers, Connection: 'close' },
          createConnection: () => socket,
          ...(init.signal === undefined ? {} : { signal: init.signal }),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', (cause) => {
            socket.destroy();
            reject(cause);
          });
          response.on('end', () => {
            socket.destroy();
            const status = response.statusCode ?? 0;
            const body = Buffer.concat(chunks).toString('utf8');
            resolve({ status, ok: status >= 200 && status < 300, text: async () => body });
          });
        },
      );
      outgoing.on('error', (cause) => {
        socket.destroy();
        reject(cause);
      });
      outgoing.end(init.body);
    });
  };
}

function isStoredRemote(value: unknown): value is StoredRemote {
  const raw = (value ?? {}) as Record<string, unknown>;
  return ['id', 'name', 'baseUrl', 'apiKey', 'fingerprint'].every(
    (key) => typeof raw[key] === 'string' && raw[key] !== '',
  );
}

function describe(cause: unknown): string {
  const code = (cause as { code?: string } | null)?.code;
  switch (code) {
    case 'ECONNREFUSED':
      return 'The machine is there, but Syncthing is not open to the network on that port.';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'No machine with that name was found. Try its IP address.';
    default:
      return cause instanceof Error ? cause.message : String(cause);
  }
}
