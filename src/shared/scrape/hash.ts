import { findGame } from '../library/library-index';
import type { IndexedGame, LibraryIndex } from '../library/library-index';
import type { GameHashes } from '../library/model';

/**
 * The hash cache (task 7.9).
 *
 * There is no separate cache file: a game's hashes live in the index entry
 * itself (`IndexedGame.hashes`), and a rescan carries them across any file whose
 * size *and* mtime are unchanged (§5.5, `mergeScan`) — which is exactly "keyed
 * by path + size + mtime". So all that is left for a caller is to ask whether a
 * game still needs hashing at all, which is what this answers.
 */

/** What a hashing pass produces for one ROM (§7.2). */
export interface HashResult {
  /** CRC-32 as eight lower-case hex characters. */
  readonly crc32: string;
  /** The size the CRC was taken over — the inner ROM's size for a `.zip`. */
  readonly size: number;
}

/** True when a game has no usable CRC yet and a hashing pass should compute one. */
export function needsHash(game: { readonly hashes?: GameHashes }): boolean {
  const crc = game.hashes?.crc32;
  return crc === undefined || crc === '';
}

/** Narrows a scope to only the games that still need hashing (7.9). */
export function gamesNeedingHash<T extends { readonly hashes?: GameHashes }>(
  games: readonly T[],
): T[] {
  return games.filter(needsHash);
}

/** A CRC just computed, with the identity of the bytes it was computed over. */
export interface ComputedHash {
  readonly system: string;
  readonly romPath: string;
  /** The file's size and mtime *when it was hashed* — §5.5's "same bytes" test. */
  readonly romSize: number;
  readonly romMtimeMs: number;
  readonly crc32: string;
}

/**
 * The index upserts that record freshly computed CRCs — onto the games as the
 * index holds them **now**.
 *
 * Hashing a library takes minutes, and the upsert used to be the snapshot taken
 * when it started with a CRC spread on top: a scrape, an edit or a rename that
 * landed in the meantime was quietly reverted in the index. So only `hashes` is
 * patched, onto the current entry; a game that has since left the index is not
 * brought back; and a file whose size or mtime moved was rewritten under the
 * hasher, so its CRC describes bytes that no longer exist and is dropped.
 */
export function hashUpserts(index: LibraryIndex, computed: readonly ComputedHash[]): IndexedGame[] {
  const upserts: IndexedGame[] = [];
  for (const result of computed) {
    const current = findGame(index, result.system, result.romPath);
    if (current === undefined) {
      continue;
    }
    if (current.romSize !== result.romSize || current.romMtimeMs !== result.romMtimeMs) {
      continue;
    }
    upserts.push({ ...current, hashes: { ...(current.hashes ?? {}), crc32: result.crc32 } });
  }
  return upserts;
}
