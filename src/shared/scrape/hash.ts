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
