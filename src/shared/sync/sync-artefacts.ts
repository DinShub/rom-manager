/**
 * Syncthing's own files, and why they are never games (§23.13, task 27.2).
 *
 * A library kept inside a synced folder is a normal thing to do, and it is the
 * one part of §23 that misfires with the feature switched entirely off:
 * `selectRomFiles` accepts a file by its extension, and a conflict copy keeps the
 * real extension — so `Sonic.sync-conflict-20260731-101112-ABCD123.gba` indexes
 * as a second game, gets scraped, exported, and copied to a card. `.stversions/`
 * is walked like a system folder, resurrecting every superseded ROM; an in-flight
 * `~syncthing~…​.tmp` is indexed mid-transfer.
 *
 * Pure and Node-free, because all four consumers are: the scan (§5.3), import
 * (§8.5), the BIOS inventory (§10) and the tests.
 *
 * Two rules shape what is below. **Matching is loose, parsing is strict**: a file
 * is excluded on the `.sync-conflict-` marker alone, so a Syncthing version that
 * changes the timestamp format still gets it right, while the *report* only
 * claims a device and a date when it read one. And a conflict is **reported, not
 * silently dropped** (§23.13) — two devices disagreed about a file in the user's
 * library, which is worth a warning even though it is not worth an index entry.
 */

/**
 * The marker Syncthing splices in front of a losing copy's extension. Matching
 * on the whole marker — dot, name, trailing dash — is what keeps a game called
 * `Conflict Zone` out of this: the word alone is not the artefact.
 */
const CONFLICT_MARKER = '.sync-conflict-';

/**
 * A conflict copy in full: `<name>.sync-conflict-<YYYYMMDD>-<HHMMSS>-<DEVICE>.<ext>`.
 * Used only to *describe* one — never to decide whether a file is excluded.
 */
const CONFLICT_SHAPE = /^(.*)\.sync-conflict-(\d{8})-(\d{6})-([0-9A-Z]+)(\.[^.]*)?$/i;

/**
 * The two spellings Syncthing has used for a partly-transferred file. Both are
 * matched because the spelling varies by version and the evidence for which one
 * a given release writes is weaker than the cost of guessing (§23.15).
 */
const TEMP_PREFIXES = ['~syncthing~', '.syncthing.'] as const;
const TEMP_SUFFIX = '.tmp';

/**
 * Everything Syncthing may leave beside the files it is syncing, as the patterns
 * that exclude it. Exported so a test can enumerate them and the settings page
 * can show what is skipped rather than describing it in prose.
 */
export const SYNC_ARTEFACT_PATTERNS: readonly RegExp[] = [
  /\.sync-conflict-/i,
  /^~syncthing~.*\.tmp$/i,
  /^\.syncthing\..*\.tmp$/i,
];

/**
 * Directories Syncthing owns. Never descended into — `.stversions` holds the
 * superseded copies of everything the folder ever contained, so walking it turns
 * one deleted ROM into a permanent one.
 *
 * `.trashed` rides along because it is what the Android client and several muOS
 * file managers use for the same job, and the cost of skipping a folder nobody
 * has is nothing.
 */
export const SYNC_ARTEFACT_DIRECTORIES: ReadonlySet<string> = new Set([
  '.stversions',
  '.stfolder',
  '.trashed',
]);

/**
 * Fixed names at a folder's root. `.stfolder` is a directory on current versions
 * and was a file on older ones, so it appears in both sets — whichever kind it
 * turns out to be, it is skipped.
 */
export const SYNC_ARTEFACT_FILE_NAMES: ReadonlySet<string> = new Set([
  '.stignore',
  '.stfolder',
  '.stversions',
]);

/** A losing copy of a file two devices both changed (§23.5). */
export function isSyncConflictFile(name: string): boolean {
  return name.toLowerCase().includes(CONFLICT_MARKER);
}

/** A file Syncthing is still writing — indexing it would index half a ROM. */
export function isSyncTempFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(TEMP_SUFFIX) && TEMP_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/** Any file that belongs to Syncthing rather than to the user (§23.13). */
export function isSyncArtefactFile(name: string): boolean {
  return (
    isSyncConflictFile(name) ||
    isSyncTempFile(name) ||
    SYNC_ARTEFACT_FILE_NAMES.has(name.toLowerCase())
  );
}

/** A directory the walk stops at rather than descending into. */
export function isSyncArtefactDirectory(name: string): boolean {
  return SYNC_ARTEFACT_DIRECTORIES.has(name.toLowerCase());
}

/**
 * Either — the one predicate a directory listing needs when it has not yet
 * decided whether an entry is a file or a folder.
 */
export function isSyncArtefact(name: string): boolean {
  return isSyncArtefactFile(name) || isSyncArtefactDirectory(name);
}

/** What a conflict copy says about itself, as far as its name can be trusted. */
export interface SyncConflict {
  /** The file it is a copy of — `Sonic.gba`, reassembled from the two halves. */
  readonly originalName: string;
  /** The short device id in the name; absent when the name is not the known shape. */
  readonly device?: string;
  /** ISO-8601 UTC, from the `YYYYMMDD-HHMMSS` stamp; absent likewise. */
  readonly writtenAt?: string;
}

/**
 * Describes a conflict copy for the warning that names it.
 *
 * Returns `undefined` for a file that is not one at all, and a bare
 * `originalName` for one that carries the marker in an unfamiliar shape — the
 * exclusion has already happened by then, so the only question left is how much
 * the message may claim. Saying "a conflict copy of Sonic.gba" with no device is
 * honest; inventing a device is not.
 */
export function describeSyncConflict(name: string): SyncConflict | undefined {
  if (!isSyncConflictFile(name)) {
    return undefined;
  }
  const match = CONFLICT_SHAPE.exec(name);
  if (match === null) {
    const marker = name.toLowerCase().indexOf(CONFLICT_MARKER);
    const stem = name.slice(0, marker);
    const extension = extensionAfterMarker(name, marker);
    return { originalName: `${stem}${extension}` };
  }
  const [, stem = '', date = '', time = '', device = '', extension = ''] = match;
  return {
    originalName: `${stem}${extension}`,
    device,
    ...(timestampFrom(date, time) === undefined ? {} : { writtenAt: timestampFrom(date, time)! }),
  };
}

/**
 * The one-line scan warning for a system whose folder holds conflict copies
 * (§23.13). Names up to three paths and counts the rest: a folder that has been
 * out of sync for a month can hold hundreds, and a warning nobody can read is
 * the same as no warning.
 */
export function describeSyncConflicts(names: readonly string[]): string {
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  const list = shown.join(', ') + (rest > 0 ? ` and ${rest} more` : '');
  return (
    `${names.length} Syncthing conflict ${names.length === 1 ? 'copy' : 'copies'} ` +
    `(${list}) — not indexed. Two devices changed the same file; ` +
    `keep the one you want and delete the other.`
  );
}

/** `YYYYMMDD` + `HHMMSS` → an ISO instant, or `undefined` if it is not a date. */
function timestampFrom(date: string, time: string): string | undefined {
  const iso =
    `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T` +
    `${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}Z`;
  return Number.isFinite(Date.parse(iso)) ? iso : undefined;
}

/** The extension after an unrecognised marker — the last dot, or nothing. */
function extensionAfterMarker(name: string, marker: number): string {
  const tail = name.slice(marker + CONFLICT_MARKER.length);
  const dot = tail.lastIndexOf('.');
  return dot === -1 ? '' : tail.slice(dot);
}
