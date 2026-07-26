import type { GameMetadata } from '../library/model';

/**
 * Play tracking (§11.6, task 13.11).
 *
 * A managed launch is the first time the app *knows* a game ran, so on a clean
 * exit it writes the two fields ES-DE also keeps: `<playcount>` and
 * `<lastplayed>`. Pure so the increment and the date format are unit-tested; the
 * launch store calls it with `new Date()` and writes the result through the same
 * gamelist writer as any metadata edit (§6). It stays modest — a count and a
 * timestamp, not session analytics — and is only written for managed launches
 * (custom emulators the app cannot reliably observe are skipped).
 */

/** `Date` → ES-DE's ISO 8601 basic, e.g. `20260726T143005`, in local time. */
export function formatPlayedAt(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * The game's metadata after a clean play: `playcount` bumped by one and
 * `lastplayed` set to now. Everything else is carried through unchanged, so the
 * write is a fill of two fields, not a rewrite (§6).
 */
export function bumpPlayStats(metadata: GameMetadata, playedAt: Date): GameMetadata {
  return {
    ...metadata,
    playcount: (metadata.playcount ?? 0) + 1,
    lastplayed: formatPlayedAt(playedAt),
  };
}
