import path from 'node:path';

import { pathKey } from '../../src/shared/library/paths';

/**
 * A short memory of the paths this process wrote, so the watcher can tell its
 * own noise from the user's changes (§5.6).
 *
 * `Roms/`, `Data/` and `gamelists/` are watched recursively, and every write the
 * app makes lands in one of them — so a batch import fired the watcher a few
 * thousand times, and the rescan it suggested was a rescan for work the import
 * had *already* patched into the index. The operation competed with itself.
 *
 * The alternative was to suspend watching for the duration of a write task,
 * which is simpler and wrong in a way that is hard to see: it also swallows
 * whatever another program did to the library in that window. This suppresses
 * exactly the paths the app touched and nothing else.
 *
 * Registration happens at the two chokepoints every write goes through —
 * `fs-atomic.ts` and `node-fs.ts` — rather than at each of the six stores that
 * call them, because a store that forgot to register would reintroduce the
 * storm silently.
 */

/**
 * How long a path stays suppressed after the app writes it.
 *
 * Only has to outlast the gap between the write returning and the OS delivering
 * its event, which is milliseconds; the margin is for a machine under load. The
 * cost of it being too long is one missed rescan *suggestion* for a file the
 * user edited seconds after the app did — and the watcher only ever suggests.
 */
const RETENTION_MS = 5_000;

/** A ceiling, so a pathological run cannot grow this without bound. */
const MAX_ENTRIES = 20_000;

const recent = new Map<string, number>();

/**
 * Records that the app itself wrote (or removed) `filePath`, just now.
 *
 * The **containing directory** is recorded too, and that is not belt-and-braces:
 * a recursive `fs.watch` on Windows reports a write inside a folder as an event
 * named after the *folder* as well as one named after the file. Registering only
 * the file left those directory-level events unexplained, and one of them is all
 * it takes to schedule the rescan. Suppressing the directory is safe because
 * anything somebody else puts there still arrives with its own file-level event,
 * which nothing has registered.
 */
export function noteSelfWrite(filePath: string): void {
  const now = Date.now();
  if (recent.size >= MAX_ENTRIES) {
    prune(now);
    if (recent.size >= MAX_ENTRIES) {
      recent.clear(); // give up precisely rather than grow forever
    }
  }
  recent.set(pathKey(filePath), now);
  const parent = path.dirname(filePath);
  if (parent !== filePath) {
    recent.set(pathKey(parent), now);
  }
}

/** True when this process wrote `filePath` recently enough to explain an event. */
export function wasSelfWritten(filePath: string): boolean {
  const key = pathKey(filePath);
  const at = recent.get(key);
  if (at === undefined) {
    return false;
  }
  if (Date.now() - at > RETENTION_MS) {
    recent.delete(key);
    return false;
  }
  // Deliberately not consumed: one write can produce several events (a create
  // and a modify, a rename seen at both ends), and all of them are ours.
  return true;
}

/** Drops entries too old to explain anything. */
function prune(now: number): void {
  for (const [key, at] of recent) {
    if (now - at > RETENTION_MS) {
      recent.delete(key);
    }
  }
}

/** Forgets everything — for tests, and for closing a library. */
export function forgetSelfWrites(): void {
  recent.clear();
}
