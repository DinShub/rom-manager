import type { GameEntry, GameMetadata } from './model';

/**
 * Custom collections (§22.7, task 25.1).
 *
 * User-named sets — *"Beat these"*, *"Co-op night"* — that scope the browser
 * and the export. They are the app's own concept, not an imitation of ES-DE's:
 * ES-DE regenerates its `collections/` from the `<favorite>` flags the gamelist
 * already carries (Q2), and two writers of one file can only disagree.
 *
 * Storage follows the `<rommanager-manual>` precedent (§15): one per-game
 * gamelist element holding the names, comma-separated. So a collection travels
 * with the library, survives a rebuild, needs no index schema bump beyond a
 * derived field, and is invisible to ES-DE.
 *
 * Everything here is pure: the parse/serialise pair, the membership edits, and
 * the derivation of "which collections exist" from the games themselves. There
 * is no collections *file* to keep in step — the games are the record.
 */

/** Longest name the UI will store; a label, not a description. */
export const COLLECTION_NAME_MAX = 64;

/**
 * Names are comma-separated, so a comma inside one is escaped rather than
 * stripped: `Beat these\, someday`. Backslash escapes itself. Silently
 * mangling a name the user typed is the one behaviour this must not have.
 */
function escapeName(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/,/g, '\\,');
}

/**
 * Trims, collapses inner whitespace, and bounds the length. Returns `undefined`
 * for anything that is not a usable name, so an empty or whitespace-only entry
 * disappears instead of becoming a nameless collection.
 */
export function normaliseCollectionName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? undefined : trimmed.slice(0, COLLECTION_NAME_MAX);
}

/** Case-insensitive identity: "Beat these" and "beat these" are one collection. */
export function collectionKey(name: string): string {
  return name.trim().toLowerCase();
}

export function sameCollection(a: string, b: string): boolean {
  return collectionKey(a) === collectionKey(b);
}

/**
 * The stored form: names joined by commas, each escaped. Empty when there are
 * none, which is how the writer knows to emit no element at all (§6: an empty
 * field is no element).
 */
export function serialiseCollections(names: readonly string[] | undefined): string {
  return normaliseCollections(names).map(escapeName).join(',');
}

/**
 * Reads the stored form back. Splits on **unescaped** commas only, so a name
 * containing one survives the round trip; anything unusable is dropped rather
 * than turned into an empty collection.
 */
export function parseCollections(value: string | undefined): string[] {
  if (typeof value !== 'string' || value.trim() === '') {
    return [];
  }
  const names: string[] = [];
  let current = '';
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (character === ',') {
      names.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  // A trailing backslash is a truncated escape; keep the character rather than
  // lose it, on the same principle as everything else here.
  if (escaped) {
    current += '\\';
  }
  names.push(current);
  return normaliseCollections(names);
}

/**
 * Cleans a list: each name normalised, unusable ones dropped, duplicates folded
 * case-insensitively with the **first** spelling kept, order otherwise the
 * user's.
 */
export function normaliseCollections(names: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names ?? []) {
    const name = normaliseCollectionName(raw);
    if (name === undefined) {
      continue;
    }
    const key = collectionKey(name);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(name);
  }
  return result;
}

/** True when this game is in that collection, whatever the spelling. */
export function inCollection(metadata: GameMetadata | undefined, name: string): boolean {
  const key = collectionKey(name);
  return (metadata?.collections ?? []).some((entry) => collectionKey(entry) === key);
}

/**
 * The metadata patch that adds a game to a collection, or `undefined` when it is
 * already there — so a batch over a selection writes only the games that change
 * (§8.6's one-index-patch batch is wasted on no-ops).
 */
export function addToCollection(
  metadata: GameMetadata | undefined,
  name: string,
): { collections: string[] } | undefined {
  const wanted = normaliseCollectionName(name);
  if (wanted === undefined || inCollection(metadata, wanted)) {
    return undefined;
  }
  return { collections: [...normaliseCollections(metadata?.collections), wanted] };
}

/** The patch that removes a game from a collection, or `undefined` if it is not in it. */
export function removeFromCollection(
  metadata: GameMetadata | undefined,
  name: string,
): { collections: string[] } | undefined {
  const wanted = normaliseCollectionName(name);
  if (wanted === undefined || !inCollection(metadata, wanted)) {
    return undefined;
  }
  const key = collectionKey(wanted);
  return {
    collections: normaliseCollections(metadata?.collections).filter(
      (entry) => collectionKey(entry) !== key,
    ),
  };
}

/** One collection as the browser lists it. */
export interface CollectionSummary {
  /** The name as first spelled, since the games are the only record of it. */
  readonly name: string;
  readonly key: string;
  readonly gameCount: number;
  /** Systems it draws from, in first-seen order — a collection may cross them. */
  readonly systems: readonly string[];
}

/**
 * Which collections exist, derived from the games themselves (§22.7). There is
 * no separate list to fall out of step: a collection exists exactly as long as
 * a game says it is in one, and the last game leaving takes it with them.
 */
export function deriveCollections(
  games: Iterable<Pick<GameEntry, 'system' | 'metadata'>>,
): CollectionSummary[] {
  const found = new Map<string, { name: string; gameCount: number; systems: string[] }>();
  for (const game of games) {
    for (const raw of normaliseCollections(game.metadata?.collections)) {
      const key = collectionKey(raw);
      const entry = found.get(key);
      if (entry === undefined) {
        found.set(key, { name: raw, gameCount: 1, systems: [game.system] });
        continue;
      }
      entry.gameCount += 1;
      if (!entry.systems.includes(game.system)) {
        entry.systems.push(game.system);
      }
    }
  }
  return [...found.entries()]
    .map(([key, entry]) => ({
      name: entry.name,
      key,
      gameCount: entry.gameCount,
      systems: entry.systems,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/** The games in one collection, in the order they were given. */
export function gamesInCollection<T extends Pick<GameEntry, 'metadata'>>(
  games: Iterable<T>,
  name: string,
): T[] {
  const key = collectionKey(name);
  return [...games].filter((game) =>
    (game.metadata?.collections ?? []).some((entry) => collectionKey(entry) === key),
  );
}
