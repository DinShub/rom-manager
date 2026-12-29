import type { SyncthingPresence } from './sync-status';
import { describePresence } from './sync-status';

/**
 * Other machines whose own Syncthing the tab can manage, a Raspberry Pi that
 * holds the saves for everything else being the case it was written for.
 *
 * What is here is all the renderer ever learns about one. The API key and the
 * certificate stay in the main process (`electron/sync/syncthing-remotes.ts`).
 */
export interface SyncthingRemote {
  /** Its device ID, so the same machine cannot be added twice. */
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
}

export interface ConnectRemoteResult {
  readonly ok: boolean;
  readonly message: string;
  readonly remotes: readonly SyncthingRemote[];
  /** The machine that was added, when one was. */
  readonly id?: string;
}

const DEFAULT_GUI_PORT = '8384';

/**
 * What someone types for the other machine, as the URL to use, or `undefined`.
 *
 * Always HTTPS. The key gives full control of that Syncthing and this crosses a
 * network, and Syncthing answers HTTPS on the same port whether or not its own
 * "Use HTTPS" box is ticked, so there is no case for sending it in the clear.
 */
export function parseRemoteAddress(text: string): string | undefined {
  const match = /^(?:https?:\/\/)?([^\s/?#@]+)\/?$/i.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  try {
    const url = new URL(`https://${match[1]}`);
    // URL drops ":443" as the default, so it is read from what was typed.
    const port = /:(\d+)$/.exec(match[1] ?? '')?.[1] ?? DEFAULT_GUI_PORT;
    return url.hostname === '' ? undefined : `https://${url.hostname}:${port}`;
  } catch {
    return undefined;
  }
}

/** `describePresence` speaks of this PC, which is wrong for another machine. */
export function describeConnection(
  presence: SyncthingPresence,
  remote: SyncthingRemote | undefined,
): string {
  if (remote === undefined) {
    return describePresence(presence);
  }
  switch (presence.status) {
    case 'ready':
      return `Connected to Syncthing ${presence.version ?? ''} on ${remote.name}.`.replace(
        '  ',
        ' ',
      );
    case 'unauthorised':
      return `${remote.name} rejected the API key. Disconnect it, then connect again with its current key.`;
    case 'unreachable':
      return `Could not reach ${remote.name}. ${presence.reason}`;
    case 'not-running':
    case 'not-installed':
      return `Syncthing is not answering on ${remote.name}.`;
  }
}

/** A path on another machine is typed, so a relative one has to be caught. */
export function isRemotePath(path: string): boolean {
  return /^(\/|~\/|[a-z]:[\\/])\S/i.test(path);
}
