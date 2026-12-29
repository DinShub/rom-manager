import { KeyedLock } from '../../src/shared/library/keyed-lock';

/**
 * The one lock every `gamelist.xml` read-modify-write in the main process takes,
 * keyed by library root (review H2).
 *
 * `GamelistStore` (edits, scrapes, play stats, collections — everything that
 * writes metadata goes through it) and `RomFileStore` (rename, move, delete,
 * orphan cleanup) both rewrite the same files. Each used to serialise only
 * against itself, so one of them could read a gamelist while the other was
 * between reading and writing it, and the later write silently undid the
 * earlier one. A module-level instance rather than a constructor argument so
 * that no store can be built holding a lock of its own by mistake.
 */
export const gamelistLock = new KeyedLock();
