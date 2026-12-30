import { describeSyncConflict, isSyncConflictFile } from './sync-artefacts';
import { saveBasenameOf } from './save-layout';
import type { SaveKind } from './save-layout';
import type { FolderCompletion, FolderStatus, SyncthingEvent } from './syncthing-api';

/**
 * Status shapes, the event reducer, and the two conflict surfaces (§23.5,
 * §23.11, task 27.7).
 *
 * Pure, and deliberately opinionated about two things.
 *
 * **Not installed is a normal answer**, not an error: it leads to the manual
 * (§23.16) and a link, because §23.1 refuses to bundle, install or manage
 * Syncthing at all. The union below therefore has as many healthy "no" states as
 * it does "yes" ones.
 *
 * **A conflict among saves means the user played in two places**, which is a
 * normal thing to do on a plane and then at a desk. So conflicts are handled
 * rather than prevented, and never resolved automatically — a bigger `.srm` is
 * not a newer one, and a later mtime may be muOS's `savestate_auto_save` on exit
 * rather than any progress at all.
 */

/** What probing found, in the order the UI cares about (§23.10). */
export type SyncthingPresence =
  | { readonly status: 'not-installed'; readonly searched: readonly string[] }
  | { readonly status: 'not-running'; readonly baseUrl: string }
  | { readonly status: 'unauthorised'; readonly baseUrl: string }
  | { readonly status: 'unreachable'; readonly baseUrl: string; readonly reason: string }
  | {
      readonly status: 'ready';
      readonly baseUrl: string;
      readonly version?: string;
      /** This machine's id — every manual fallback needs it (§23.11). */
      readonly myId?: string;
    };

/** The one-line status the settings panel and the help page share. */
export function describePresence(presence: SyncthingPresence): string {
  switch (presence.status) {
    case 'not-installed':
      return 'Syncthing is not installed on this PC — the guide explains how to set it up, and the app works fine without it.';
    case 'not-running':
      return `Syncthing is installed but not running (nothing is listening on ${presence.baseUrl}).`;
    case 'unauthorised':
      return 'Syncthing is running but rejected the API key — it may have been rotated; reopen this panel to re-read it.';
    case 'unreachable':
      return `Could not reach Syncthing at ${presence.baseUrl} — ${presence.reason}`;
    case 'ready':
      return presence.version === undefined
        ? `Connected to Syncthing at ${presence.baseUrl}.`
        : `Connected to Syncthing ${presence.version} at ${presence.baseUrl}.`;
  }
}

/** True when the app can talk to the daemon at all. */
export function isReady(
  presence: SyncthingPresence,
): presence is Extract<SyncthingPresence, { status: 'ready' }> {
  return presence.status === 'ready';
}

/* -------------------------------------------------------------------------- */
/* The pre-launch check — the only moment a conflict can still be avoided       */
/* -------------------------------------------------------------------------- */

/**
 * §23.5's first surface. **Never blocks** (Q33, resolved: never): blocking would
 * prevent one unrecoverable case and also stop someone playing on a plane
 * because a handheld they do not have with them is unreachable. So the launch
 * always proceeds if the user says so, and this is a warning with two buttons.
 */
export type PreLaunchSaveCheck =
  | { readonly status: 'clear' }
  | { readonly status: 'unknown'; readonly reason: string }
  | {
      readonly status: 'outstanding';
      readonly files: readonly string[];
      readonly message: string;
    };

export interface PreLaunchInput {
  /** The ROM basename about to be launched — §23.2's third join. */
  readonly basename: string;
  /** Paths from `db/need`, relative to the folder root. */
  readonly needed: readonly string[];
  /** Absent when `db/need` could not be read; that is `unknown`, not `clear`. */
  readonly reachable?: boolean;
  /** The peer's name, for a message that says *which* device (§23.11). */
  readonly deviceName?: string;
}

/**
 * Whether the handheld has changes for *this game* that have not arrived yet.
 *
 * Scoped to the one game deliberately. A folder that is merely "not in sync"
 * says nothing about whether the save about to be loaded is stale, and warning
 * on every launch during any transfer is a warning people learn to click
 * through — which costs exactly the case this is here to catch.
 */
export function checkOutstandingSaves(input: PreLaunchInput): PreLaunchSaveCheck {
  if (input.reachable === false) {
    return {
      status: 'unknown',
      reason: 'Syncthing could not be asked, so there may be changes on the other device.',
    };
  }
  const wanted = input.basename.trim().toLowerCase();
  if (wanted === '') {
    return { status: 'clear' };
  }
  const files = input.needed.filter((path) => {
    const name = path.split(/[\\/]/).pop() ?? '';
    return saveBasenameOf(name).toLowerCase() === wanted;
  });
  if (files.length === 0) {
    return { status: 'clear' };
  }
  const who = input.deviceName ?? 'the other device';
  return {
    status: 'outstanding',
    files,
    message:
      `${who} has changes for ${input.basename} that haven't arrived yet. ` +
      `Playing now will most likely create a conflict copy you have to sort out later.`,
  };
}

/* -------------------------------------------------------------------------- */
/* Conflicts, after the fact                                                    */
/* -------------------------------------------------------------------------- */

/** One side of a conflict, described well enough to choose between them (§23.5). */
export interface ConflictSide {
  readonly path: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  /** The short device id from the conflict copy's name, when it carries one. */
  readonly device?: string;
}

export interface SaveConflict {
  readonly kind: SaveKind;
  readonly basename: string;
  /** The file that kept the original name — this device's copy. */
  readonly mine: ConflictSide;
  /** The losing copy Syncthing renamed. */
  readonly theirs: ConflictSide;
}

export interface ConflictListingEntry {
  readonly kind: SaveKind;
  readonly path: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/**
 * Pairs each conflict copy with the file it is a copy of.
 *
 * A conflict copy whose original is gone is still reported — with `mine`
 * standing in as the same entry — because the copy is the user's only remaining
 * save, and dropping it from the list is how it gets deleted by accident.
 */
export function findSaveConflicts(listing: readonly ConflictListingEntry[]): SaveConflict[] {
  const byName = new Map(listing.map((entry) => [entry.fileName.toLowerCase(), entry]));
  const conflicts: SaveConflict[] = [];
  for (const entry of listing) {
    if (!isSyncConflictFile(entry.fileName)) {
      continue;
    }
    const described = describeSyncConflict(entry.fileName);
    const originalName = described?.originalName ?? entry.fileName;
    const original = byName.get(originalName.toLowerCase());
    const theirs: ConflictSide = {
      path: entry.path,
      fileName: entry.fileName,
      sizeBytes: entry.sizeBytes,
      mtimeMs: entry.mtimeMs,
      ...(described?.device === undefined ? {} : { device: described.device }),
    };
    conflicts.push({
      kind: entry.kind,
      basename: saveBasenameOf(originalName),
      mine:
        original === undefined
          ? theirs
          : {
              path: original.path,
              fileName: original.fileName,
              sizeBytes: original.sizeBytes,
              mtimeMs: original.mtimeMs,
            },
      theirs,
    });
  }
  return conflicts;
}

/**
 * Both sides in one sentence — and the two warnings that stop a bad guess.
 *
 * The app does not choose, and this says why in the place where someone is
 * about to choose badly: an `.srm` is usually a fixed size, so bigger is not
 * newer, and muOS writes a savestate on *every* exit, so a later timestamp may
 * be the handheld being put down rather than any progress at all.
 */
export function describeSaveConflict(conflict: SaveConflict): string {
  const mine = `${formatBytes(conflict.mine.sizeBytes)}, ${formatWhen(conflict.mine.mtimeMs)}`;
  const theirsWho =
    conflict.theirs.device === undefined ? 'the other device' : conflict.theirs.device;
  const theirs = `${formatBytes(conflict.theirs.sizeBytes)}, ${formatWhen(conflict.theirs.mtimeMs)}`;
  return (
    `${conflict.basename}: this PC's copy (${mine}) and ${theirsWho}'s (${theirs}). ` +
    `Neither is automatically right — a bigger save file is not a newer one, and a ` +
    `later time may just be the handheld saving as it was put down.`
  );
}

/* -------------------------------------------------------------------------- */
/* The transfer panel                                                           */
/* -------------------------------------------------------------------------- */

export interface TransferSummary {
  /** `in-sync` | `transferring` | `waiting` | `error` — what the panel shows. */
  readonly state: 'in-sync' | 'transferring' | 'waiting' | 'not-shared' | 'error';
  readonly line: string;
  readonly percent?: number;
}

export interface TransferInput {
  readonly status?: FolderStatus;
  readonly completion?: FolderCompletion;
  /** False is a **normal state**, named as such (§23.11) — not a failure. */
  readonly deviceConnected?: boolean;
  readonly deviceName?: string;
}

/**
 * The passive panel's one line (§23.11). It is a panel and not a task, because
 * a task is a cancellable unit of work the app performs, and the app is not
 * performing this one — offering to cancel somebody else's transfer would be a
 * button that lies.
 */
export function summariseTransfer(input: TransferInput): TransferSummary {
  const who = input.deviceName ?? 'the handheld';
  if (input.status?.pullErrors !== undefined && input.status.pullErrors > 0) {
    return {
      state: 'error',
      line: `Syncthing reported ${input.status.pullErrors} file ${input.status.pullErrors === 1 ? 'error' : 'errors'} in this folder — open its own UI for the details.`,
    };
  }
  if (input.completion?.remoteState === 'notSharing') {
    return {
      state: 'not-shared',
      line: `Waiting for ${who} to accept the shared folder — it has to be accepted on the device itself.`,
    };
  }
  if (input.deviceConnected === false) {
    // Not an error. Saves are small and the device will catch up by itself.
    return {
      state: 'waiting',
      line: `Waiting for ${who} — it will pull the changes when it next connects.`,
    };
  }
  const needBytes = input.status?.needBytes ?? 0;
  const needFiles = input.status?.needFiles ?? 0;
  if (needFiles > 0 || needBytes > 0) {
    const percent = input.completion?.completion;
    return {
      state: 'transferring',
      line: `Syncing ${needFiles} ${needFiles === 1 ? 'file' : 'files'} with ${who}…`,
      ...(percent === undefined
        ? {}
        : { percent: Math.max(0, Math.min(100, Math.round(percent))) }),
    };
  }
  return { state: 'in-sync', line: `Saves are in sync with ${who}.` };
}

/* -------------------------------------------------------------------------- */
/* The event stream                                                             */
/* -------------------------------------------------------------------------- */

export interface EventCursor {
  /** The last event id seen; `0` means "start from now". */
  readonly since: number;
}

export interface EventReduction {
  readonly cursor: EventCursor;
  /** Folder ids whose summary changed — the panel refreshes just these. */
  readonly folders: readonly string[];
  /** Device ids whose connectedness changed. */
  readonly devices: readonly string[];
  /**
   * True when the id sequence broke, so the panel must re-read everything
   * rather than patch. A discontinuity resolves to **one full re-read, never a
   * wrong number** (§23.11) — a stale byte count that looks live is worse than
   * a moment's "checking…".
   */
  readonly needsFullRead: boolean;
}

/**
 * Folds a batch of `/rest/events` into the cursor and what changed.
 *
 * Two discontinuities are possible and both mean the same thing. The daemon's
 * ring buffer can drop events under load, so the first id may be *greater* than
 * `since + 1`; and a restarted daemon numbers from 1 again, so an id may be
 * *lower* than the cursor. Either way the app knows it missed something, which
 * is exactly when it must stop patching.
 */
export function reduceEvents(
  cursor: EventCursor,
  events: readonly SyncthingEvent[],
): EventReduction {
  if (events.length === 0) {
    return { cursor, folders: [], devices: [], needsFullRead: false };
  }
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  // `since: 0` means "whatever is current" — the first batch is never a gap.
  const gap = cursor.since > 0 && (first.id > cursor.since + 1 || first.id <= cursor.since);
  const restarted = first.id < cursor.since;

  const folders = new Set<string>();
  const devices = new Set<string>();
  for (const event of ordered) {
    if (event.folder !== undefined) {
      folders.add(event.folder);
    }
    if (event.device !== undefined) {
      devices.add(event.device);
    }
  }

  return {
    cursor: { since: last.id },
    folders: [...folders].sort(),
    devices: [...devices].sort(),
    needsFullRead: gap || restarted,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWhen(mtimeMs: number): string {
  const date = new Date(mtimeMs);
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace('T', ' ').slice(0, 16)
    : 'unknown time';
}
