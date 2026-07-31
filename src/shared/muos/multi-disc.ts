import { normalizeGameName } from '../library/normalize-name';

/**
 * Multi-disc playlists for muOS (§22.10, task 26.2).
 *
 * A 2-disc PS1 game shows on the card as two entries. With this on, it shows as
 * one: an `.m3u` listing the discs in order, the discs themselves moved into a
 * subfolder the device does not browse, and the catalogue entry and artwork
 * attached to the `.m3u`, because that is now the entry the user sees.
 *
 * No new parser: §8.6's `normalizeGameName` already strips every dump tag
 * *except* the multi-part marker, so two ROMs whose normalized names agree and
 * whose markers differ are the same game — which is exactly the grouping this
 * needs. §14's general multi-disc grouping stays deferred; this is a muOS export
 * document, not a change to the library model.
 *
 * **muOS only, opt-in, and a group of one is never touched.** A single-disc or
 * unparseable game must round-trip exactly as it does today.
 */

/** The folder discs are moved into — dot-prefixed, so the device skips it. */
export const MUOS_DISC_DIRECTORY = '.discs';

/** Same shape `MULTIPART` matches in `normalize-name.ts`, read for its number. */
const MARKER = /\((dis[ck]|side|tape|track|part)\s+([0-9a-z]+)(?:\s+of\s+[0-9a-z]+)?\)/i;

export interface DiscCandidate {
  /** The ROM's basename — the join key everything else uses (§2.2). */
  readonly basename: string;
  /** Its file name on the card, extension included. */
  readonly fileName: string;
}

export interface DiscGroup {
  /** The `.m3u`'s basename: the title with its marker stripped. */
  readonly basename: string;
  /** `<basename>.m3u` — the only entry the device shows for this game. */
  readonly playlistFileName: string;
  /** The discs, in marker order; each keeps its own name inside the subfolder. */
  readonly discs: readonly DiscCandidate[];
  /** The `.m3u`'s contents: one relative path per line, in order. */
  readonly playlist: string;
}

/**
 * Groups a system's ROMs into multi-disc sets.
 *
 * Only groups of two or more are returned — a game with one disc is not a
 * playlist, and returning it would move a perfectly ordinary ROM into a hidden
 * folder for no reason. Ordering is by the marker's number when it reads as
 * one (so `Disc 10` follows `Disc 9`), else by name, so the playlist is
 * deterministic either way.
 */
export function groupDiscs(games: readonly DiscCandidate[]): DiscGroup[] {
  const groups = new Map<string, { title: string; discs: DiscCandidate[] }>();
  for (const game of games) {
    const marker = MARKER.exec(game.basename);
    if (marker === null) {
      continue; // no marker: not part of a set, whatever else it is
    }
    // The title with every tag *including* the marker removed — two discs of one
    // game agree here and nowhere else.
    const title = normalizeGameName(game.basename, { preserveMultipartMarkers: false }).trim();
    if (title === '') {
      continue;
    }
    const key = title.toLowerCase();
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { title, discs: [game] });
    } else {
      existing.discs.push(game);
    }
  }

  const result: DiscGroup[] = [];
  for (const { title, discs } of groups.values()) {
    if (discs.length < 2) {
      continue; // a group of one is left exactly as it is
    }
    const ordered = [...discs].sort(compareDiscs);
    result.push({
      basename: title,
      playlistFileName: `${title}.m3u`,
      discs: ordered,
      playlist: playlistFor(ordered),
    });
  }
  return result.sort((a, b) => a.basename.localeCompare(b.basename));
}

/** The `.m3u` body: each disc's path relative to the playlist, in order. */
export function playlistFor(discs: readonly DiscCandidate[]): string {
  return `${discs.map((disc) => `${MUOS_DISC_DIRECTORY}/${disc.fileName}`).join('\n')}\n`;
}

/** The disc number a marker carries, or `undefined` when it is not a number. */
export function discNumberOf(basename: string): number | undefined {
  const marker = MARKER.exec(basename);
  if (marker === null) {
    return undefined;
  }
  const raw = marker[2] ?? '';
  const numeric = Number.parseInt(raw, 10);
  if (Number.isFinite(numeric)) {
    return numeric;
  }
  // `Side A` / `Disc B` order alphabetically, which is the same thing.
  return /^[a-z]$/i.test(raw) ? raw.toLowerCase().charCodeAt(0) - 96 : undefined;
}

function compareDiscs(a: DiscCandidate, b: DiscCandidate): number {
  const left = discNumberOf(a.basename);
  const right = discNumberOf(b.basename);
  if (left !== undefined && right !== undefined && left !== right) {
    return left - right;
  }
  return a.basename.localeCompare(b.basename, undefined, { numeric: true });
}
