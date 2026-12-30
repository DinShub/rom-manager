/**
 * Telling the thumbnail cache's own folder from somebody else's (review 2026-12).
 *
 * The cache lives in `<chosen folder>/thumbnails`, and the folder is the user's
 * choice (task 10.1). **Clear cache** removed that `thumbnails` folder whole and
 * the size cap deleted the oldest files in it — whoever had made it. Point the
 * setting at a folder that already had a `thumbnails` of its own (a photo
 * library, another app's cache) and one click deleted it.
 *
 * Now the cache marks the folder when it creates it, and only a marked folder
 * is cleared, trimmed or written to. A folder made before the marker existed is
 * recognised by its contents — nothing but cache entries — and marked on first
 * use, so existing caches carry on. Anything else is somebody else's: it is left
 * alone, and the app serves full-size originals instead of caching into it.
 *
 * Pure and Node-free; `electron/media/thumbnails.ts` lists the folder and acts.
 */

/** Written into the folder when the cache creates or adopts it. */
export const THUMBNAIL_FOLDER_MARKER = '.rom-manager-thumbnails';

/** What the marker says, for anyone who opens it. */
export const THUMBNAIL_FOLDER_MARKER_TEXT =
  'ROM Manager thumbnail cache. Everything in this folder is rebuilt on demand; it is safe to delete.\n';

/** A cache entry: a 64-bit FNV-1a key in hex and the encoded format. */
const ENTRY = /^[0-9a-f]{16}\.(?:png|jpg)$/;

/** `writeFileAtomic`'s temp sibling for an entry or the marker, left behind by a crash. */
const LEFTOVER_TEMP = /^\.(?:[0-9a-f]{16}\.(?:png|jpg)|\.rom-manager-thumbnails)\.\d+-\d+\.tmp$/;

export function isThumbnailEntryName(name: string): boolean {
  return ENTRY.test(name);
}

/**
 * - `ours` — marked; the cache's to write, trim and clear.
 * - `empty` — nothing in it; safe to adopt.
 * - `legacy` — unmarked, but holds only cache entries: a cache from before the
 *   marker existed, adopted so it keeps working.
 * - `foreign` — anything else. Never written to, trimmed or cleared.
 */
export type ThumbnailFolderOwnership = 'ours' | 'empty' | 'legacy' | 'foreign';

export function thumbnailFolderOwnership(names: readonly string[]): ThumbnailFolderOwnership {
  if (names.includes(THUMBNAIL_FOLDER_MARKER)) {
    return 'ours';
  }
  if (names.length === 0) {
    return 'empty';
  }
  return names.every((name) => ENTRY.test(name) || LEFTOVER_TEMP.test(name)) ? 'legacy' : 'foreign';
}
