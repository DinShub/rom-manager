import { normalizeGameName } from '../library/normalize-name';
import { extensionOf } from '../library/paths';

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
 * Two things the index does not model and this must: a **disc is not a file**
 * — a redump disc is a `.cue` sheet plus the `.bin` tracks it names, all of
 * them separate ROMs in the index (the system tables list both extensions) — and
 * **one title can be two releases** (USA and Europe, original and Rev 1). The
 * sheet is the disc: it is what the playlist lists, and its tracks move with it.
 * Two releases get a playlist each, told apart by the tags the title stripped;
 * when even those cannot tell two discs apart, the set is left alone and said so.
 *
 * **muOS only, opt-in, and a group of one is never touched.** A single-disc or
 * unparseable game must round-trip exactly as it does today.
 */

/** The folder discs are moved into — dot-prefixed, so the device skips it. */
export const MUOS_DISC_DIRECTORY = '.discs';

/**
 * Which part of a set a file is: `(Disc 1)`, `(Disk 2 of 3)`, `(Side A)`,
 * `(Tape 1)`, `(Part 2)`. Deliberately **not** `(Track N)`, which
 * `normalize-name.ts` does keep: a track is a file *inside* one disc — a
 * redump's audio tracks — never a disc of its own. Reading it as one made a
 * single-disc `.cue` with two `(Track N).bin` files a two-"disc" playlist, and
 * moved the tracks out from under the sheet that names them.
 */
const MARKER = /\((dis[ck]|side|tape|part)\s+([0-9a-z]+)(?:\s+of\s+[0-9a-z]+)?\)/i;
const MARKERS = new RegExp(MARKER.source, 'gi');
/** `(Track 01)` — a file within one disc, read only to find the sheet it belongs to. */
const TRACK = /\(track\s+[0-9a-z]+(?:\s+of\s+[0-9a-z]+)?\)/i;
const TRACKS = new RegExp(TRACK.source, 'gi');

/**
 * A disc's sheet: the small text file naming the track files the disc is made
 * of. When a disc has one, the sheet is the disc — the playlist lists it, and a
 * playlist that also listed its `.bin` would offer the device a "disc" that is
 * one audio track.
 */
const SHEET_EXTENSIONS: ReadonlySet<string> = new Set(['.cue', '.gdi', '.ccd']);

/**
 * The track data a sheet names. Only these travel with a sheet of the same
 * stem: a `.chd` or `.iso` beside a `.cue` is a second copy of the disc, not a
 * part of it, and is left to count as a disc of its own.
 */
const TRACK_EXTENSIONS: ReadonlySet<string> = new Set(['.bin', '.img', '.sub', '.raw', '.wav']);

export interface DiscCandidate {
  /** The ROM's basename — the join key everything else uses (§2.2). */
  readonly basename: string;
  /** Its file name on the card, extension included. */
  readonly fileName: string;
}

export interface DiscGroup<T extends DiscCandidate = DiscCandidate> {
  /**
   * The `.m3u`'s basename: the title with its marker stripped — or, when two
   * releases of one title each have their discs here, the release's own name
   * (`Final Fantasy VII (USA)`), so each gets its own playlist.
   */
  readonly basename: string;
  /** The bare title every release of this game shares — `titleOf` of any disc. */
  readonly title: string;
  /** `<basename>.m3u` — the only entry the device shows for this game. */
  readonly playlistFileName: string;
  /**
   * One per disc, in marker order: the file the playlist names — the sheet when
   * the disc has one. Each keeps its own name inside the subfolder.
   */
  readonly discs: readonly T[];
  /**
   * Every file that moves into the subfolder: each disc, followed by the track
   * files its sheet names. A sheet moved without its tracks is a broken disc.
   */
  readonly files: readonly T[];
  /** The `.m3u`'s contents: one relative path per line, in order. */
  readonly playlist: string;
}

/**
 * Discs of one release that claim the same place in a set — `Disc 1` twice, as
 * two formats or two releases the tags cannot tell apart. No order is right, so
 * no playlist is written: the files stay exactly where they would without the
 * option, and the caller reports them.
 */
export interface UngroupedDiscSet<T extends DiscCandidate = DiscCandidate> {
  /** The `.m3u`'s basename the set would have had. */
  readonly basename: string;
  readonly playlistFileName: string;
  /** Every file of the set, each disc followed by its tracks. */
  readonly files: readonly T[];
}

export interface DiscPlan<T extends DiscCandidate = DiscCandidate> {
  readonly groups: readonly DiscGroup<T>[];
  readonly ungrouped: readonly UngroupedDiscSet<T>[];
}

/**
 * Groups a system's ROMs into multi-disc sets. The groups only — see
 * {@link planDiscGroups} for the sets it had to leave apart.
 */
export function groupDiscs<T extends DiscCandidate>(games: readonly T[]): DiscGroup<T>[] {
  return [...planDiscGroups(games).groups];
}

/**
 * Groups a system's ROMs into multi-disc sets, and says which it could not.
 *
 * Only groups of two or more discs are returned — a game with one disc is not a
 * playlist, and returning it would move a perfectly ordinary ROM into a hidden
 * folder for no reason. Ordering is by the marker's number when it reads as
 * one (so `Disc 10` follows `Disc 9`), else by name, so the playlist is
 * deterministic either way.
 */
export function planDiscGroups<T extends DiscCandidate>(games: readonly T[]): DiscPlan<T> {
  const discs = discsOf(games);

  const byTitle = new Map<string, Disc<T>[]>();
  for (const disc of discs) {
    const key = disc.title.toLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), disc]);
  }

  const groups: DiscGroup<T>[] = [];
  const ungrouped: UngroupedDiscSet<T>[] = [];
  for (const set of byTitle.values()) {
    if (set.length < 2) {
      continue; // a group of one is left exactly as it is
    }
    if (!repeatsAPosition(set) && !set.some((disc) => disc.uncertain)) {
      groups.push(groupOf(set[0]!.title, set));
      continue;
    }
    // Two discs claim one place: two releases of the title (USA and Europe,
    // original and Rev 1) merged into one interleaved playlist would hide one
    // of them. The tags the title stripped tell releases apart, so each gets a
    // playlist of its own — under its own name, since they share the title.
    const byRelease = new Map<string, Disc<T>[]>();
    for (const disc of set) {
      const key = disc.release.toLowerCase();
      byRelease.set(key, [...(byRelease.get(key) ?? []), disc]);
    }
    for (const release of byRelease.values()) {
      if (release.length < 2) {
        continue;
      }
      const basename = release[0]!.release;
      if (repeatsAPosition(release) || release.some((disc) => disc.uncertain)) {
        ungrouped.push({
          basename,
          playlistFileName: `${basename}.m3u`,
          files: filesOf([...release].sort(compareDiscs)),
        });
      } else {
        groups.push(groupOf(basename, release));
      }
    }
  }

  return {
    groups: groups.sort((a, b) => a.basename.localeCompare(b.basename)),
    ungrouped: ungrouped.sort((a, b) => a.basename.localeCompare(b.basename)),
  };
}

/** The `.m3u` body: each disc's path relative to the playlist, in order. */
export function playlistFor(discs: readonly DiscCandidate[]): string {
  return `${discs.map((disc) => `${MUOS_DISC_DIRECTORY}/${disc.fileName}`).join('\n')}\n`;
}

/** The disc number a marker carries, or `undefined` when it is not a number. */
export function discNumberOf(basename: string): number | undefined {
  const marker = MARKER.exec(basename);
  return marker === null ? undefined : numberOf(marker[2] ?? '');
}

/**
 * The bare title a set's files share — every tag, the marker included, removed.
 * Two discs of one game agree here and nowhere else; so does a playlist the user
 * already made for them (`Final Fantasy VII (USA).m3u`).
 */
export function titleOf(basename: string): string {
  return normalizeGameName(basename, { preserveMultipartMarkers: false }).trim();
}

/**
 * A disc's display name with its marker taken out — `Final Fantasy VII (Disc 1)`
 * → `Final Fantasy VII` — and nothing else touched, unlike `titleOf`: a scraped
 * name's other brackets are part of the name.
 */
export function withoutDiscMarkers(name: string): string {
  return tidy(name.replace(MARKERS, ' '));
}

// --- Internals ---------------------------------------------------------------

/** One disc: the file the playlist lists, and the track files that travel with it. */
interface Disc<T extends DiscCandidate> {
  readonly entry: T;
  readonly tracks: T[];
  readonly title: string;
  /** The basename without its marker — what tells two releases of a title apart. */
  readonly release: string;
  /** Every marker's kind and value, in order — two discs with the same one claim one place. */
  readonly position: string;
  /** Set when a track here fits more than one sheet, so moving this one could strand it. */
  uncertain?: true;
}

/**
 * The discs among a system's ROMs. A file without a marker is not part of a set,
 * whatever else it is; a sheet is a disc, and takes as its tracks the track data
 * of the same release and the same disc — `Game (Disc 1).bin`, or
 * `Game (Disc 1) (Track 02).iso`; a track whose sheet is not here is no disc
 * at all, and is left where it is. Only file names are known here, so the name
 * is the whole link: a sheet whose tracks are called something else entirely
 * keeps them beside it, outside the set.
 */
function discsOf<T extends DiscCandidate>(games: readonly T[]): Disc<T>[] {
  const marked = games.filter(
    (game) => MARKER.test(game.basename) && extensionOf(game.fileName) !== '.m3u',
  );
  const discs: Disc<T>[] = [];
  const sheets = new Map<string, Disc<T>>(); // release + position → the sheet's disc
  for (const game of marked) {
    if (!SHEET_EXTENSIONS.has(extensionOf(game.fileName))) {
      continue;
    }
    const disc = discFor(game);
    if (disc !== undefined) {
      discs.push(disc);
      const key = sheetKey(disc.release, disc.position);
      if (!sheets.has(key)) {
        sheets.set(key, disc);
      }
    }
  }
  for (const game of marked) {
    if (SHEET_EXTENSIONS.has(extensionOf(game.fileName))) {
      continue;
    }
    const isTrack = TRACK.test(game.basename);
    const sheet =
      isTrack || TRACK_EXTENSIONS.has(extensionOf(game.fileName))
        ? sheets.get(
            sheetKey(
              withoutDiscMarkers(game.basename.replace(TRACKS, ' ')),
              positionOf(game.basename),
            ),
          )
        : undefined;
    if (sheet !== undefined) {
      sheet.tracks.push(game);
    } else if (isTrack) {
      // Named with a tag its sheet does not have — `(Track 02) (Audio)`. The title
      // and the disc still say whose it is, unless two releases share them.
      const title = titleOf(game.basename.replace(TRACKS, ' ')).toLowerCase();
      const position = positionOf(game.basename);
      const owners = [...sheets.values()].filter(
        (disc) => disc.title.toLowerCase() === title && disc.position === position,
      );
      if (owners.length === 1) {
        owners[0]!.tracks.push(game);
      } else {
        owners.forEach((disc) => (disc.uncertain = true));
      }
    } else {
      const disc = discFor(game);
      if (disc !== undefined) {
        discs.push(disc);
      }
    }
  }
  return discs;
}

function discFor<T extends DiscCandidate>(game: T): Disc<T> | undefined {
  const title = titleOf(game.basename);
  if (title === '') {
    return undefined;
  }
  return {
    entry: game,
    tracks: [],
    title,
    release: withoutDiscMarkers(game.basename),
    position: positionOf(game.basename),
  };
}

/** Every marker's kind and value, in order: `(Disk 1 of 2) (Side B)` → `disc:1/side:2`. */
function positionOf(basename: string): string {
  return [...basename.matchAll(MARKERS)]
    .map((marker) => {
      const raw = marker[2] ?? '';
      const kind = (marker[1] ?? '').toLowerCase().replace('disk', 'disc');
      return `${kind}:${numberOf(raw) ?? raw.toLowerCase()}`;
    })
    .join('/');
}

/** A position holds no space, so the first one is an unambiguous seam. */
function sheetKey(release: string, position: string): string {
  return `${position} ${release.toLowerCase()}`;
}

function groupOf<T extends DiscCandidate>(basename: string, set: readonly Disc<T>[]): DiscGroup<T> {
  const ordered = [...set].sort(compareDiscs);
  const discs = ordered.map((disc) => disc.entry);
  return {
    basename,
    title: ordered[0]!.title,
    playlistFileName: `${basename}.m3u`,
    discs,
    files: filesOf(ordered),
    playlist: playlistFor(discs),
  };
}

function filesOf<T extends DiscCandidate>(ordered: readonly Disc<T>[]): T[] {
  return ordered.flatMap((disc) => [
    disc.entry,
    ...[...disc.tracks].sort((a, b) =>
      a.fileName.localeCompare(b.fileName, undefined, { numeric: true }),
    ),
  ]);
}

function repeatsAPosition(set: readonly Disc<DiscCandidate>[]): boolean {
  return new Set(set.map((disc) => disc.position)).size < set.length;
}

/** A marker's value as a number — `3`, or `Side B` → 2 — else `undefined`. */
function numberOf(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  // `Side A` / `Disc B` order alphabetically, which is the same thing.
  return /^[a-z]$/i.test(raw) ? raw.toLowerCase().charCodeAt(0) - 96 : undefined;
}

/** Collapses the gap a removed group leaves: `Game  (USA)` → `Game (USA)`. */
function tidy(name: string): string {
  return name.replace(/\s{2,}/g, ' ').trim();
}

function compareDiscs(a: Disc<DiscCandidate>, b: Disc<DiscCandidate>): number {
  const left = discNumberOf(a.entry.basename);
  const right = discNumberOf(b.entry.basename);
  if (left !== undefined && right !== undefined && left !== right) {
    return left - right;
  }
  return a.entry.basename.localeCompare(b.entry.basename, undefined, { numeric: true });
}
