import type { GameMetadata } from '../../../shared/library/model';

/**
 * A metadata edit as the fields it changes, rather than the whole new state
 * (review 2026-12, M2/M3).
 *
 * `library:write-metadata` replaces a game's metadata wholesale (§6), so a write
 * built from a copy that was out of date by the time it ran loses whatever
 * happened in between. Two clicks are enough: star a game, then tick Kids
 * before the first write's patch is back, and the second write — built from the
 * metadata the pane was showing — puts the old rating back. An Undo that
 * restored a whole snapshot did the same to every collection, scrape and play
 * count that had landed since.
 *
 * A patch names only what one edit set, cleared, marked or unmarked, and is
 * applied to whatever the game's metadata is *when the write runs*. So edits
 * compose instead of racing, and an undo puts back one field, not one moment.
 */

/** Every metadata key except the `manualFields` bookkeeping, which patches as marks. */
export type MetadataKey = Exclude<keyof GameMetadata, 'manualFields'>;

export interface MetadataPatch {
  /** Fields given a value, exactly as the edit left them. */
  readonly set: Partial<Omit<GameMetadata, 'manualFields'>>;
  /** Fields the edit removed (§6: an empty field is no element). */
  readonly clear: readonly MetadataKey[];
  /** Field names to add to `manualFields` (§8.1). */
  readonly mark: readonly string[];
  /** Field names to take out of `manualFields`. */
  readonly unmark: readonly string[];
}

/** What changed between the metadata an edit started from and the metadata it produced. */
export function diffMetadata(before: GameMetadata, after: GameMetadata): MetadataPatch {
  const set: Record<string, unknown> = {};
  const clear: MetadataKey[] = [];
  for (const key of metadataKeys(before, after)) {
    if (sameValue(before[key], after[key])) {
      continue;
    }
    if (after[key] === undefined) {
      clear.push(key);
    } else {
      set[key] = after[key];
    }
  }

  const marksBefore = new Set(before.manualFields ?? []);
  const marksAfter = new Set(after.manualFields ?? []);
  return {
    set: set as MetadataPatch['set'],
    clear,
    mark: [...marksAfter].filter((field) => !marksBefore.has(field)),
    unmark: [...marksBefore].filter((field) => !marksAfter.has(field)),
  };
}

/**
 * The patch applied to `base`. Everything the patch does not name is left
 * exactly as `base` has it — which is the whole point.
 */
export function applyMetadataPatch(base: GameMetadata, patch: MetadataPatch): GameMetadata {
  const next: GameMetadata = { ...base };
  for (const key of patch.clear) {
    delete next[key];
  }
  Object.assign(next, patch.set);

  if (patch.mark.length === 0 && patch.unmark.length === 0) {
    return next;
  }
  const unmark = new Set(patch.unmark);
  const marks = new Set((base.manualFields ?? []).filter((field) => !unmark.has(field)));
  for (const field of patch.mark) {
    marks.add(field);
  }
  if (marks.size === 0) {
    delete next.manualFields;
  } else {
    next.manualFields = [...marks].sort();
  }
  return next;
}

/** True when applying the patch could not change anything. */
export function isEmptyPatch(patch: MetadataPatch): boolean {
  return (
    Object.keys(patch.set).length === 0 &&
    patch.clear.length === 0 &&
    patch.mark.length === 0 &&
    patch.unmark.length === 0
  );
}

/**
 * The patch that takes back the edit `before` → `after` (§8, task 6.7): every
 * field that edit changed goes back to its previous value — or away, if it had
 * none — and back to the manual mark it had, since a hand edit marks what it
 * touches. Nothing the edit did not touch is named, so a collection joined, a
 * scrape or a play counted since the edit all survive the undo.
 */
export function undoPatch(before: GameMetadata, after: GameMetadata): MetadataPatch {
  const marksBefore = new Set(before.manualFields ?? []);
  const set: Record<string, unknown> = {};
  const clear: MetadataKey[] = [];
  const mark: string[] = [];
  const unmark: string[] = [];
  for (const key of metadataKeys(before, after)) {
    if (sameValue(before[key], after[key])) {
      continue;
    }
    if (before[key] === undefined) {
      clear.push(key);
    } else {
      set[key] = before[key];
    }
    (marksBefore.has(key) ? mark : unmark).push(key);
  }
  return { set: set as MetadataPatch['set'], clear, mark, unmark };
}

function metadataKeys(...versions: readonly GameMetadata[]): MetadataKey[] {
  const keys = new Set<string>();
  for (const metadata of versions) {
    for (const key of Object.keys(metadata)) {
      if (key !== 'manualFields') {
        keys.add(key);
      }
    }
  }
  return [...keys] as MetadataKey[];
}

/** Value equality for metadata: scalars by identity, lists (collections) element-wise. */
function sameValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => entry === right[index]);
  }
  return left === right;
}
