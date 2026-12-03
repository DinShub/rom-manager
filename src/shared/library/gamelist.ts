import { parseCollections, serialiseCollections } from './collections';
import type { GameMetadata } from './model';
import { pathKey, stemOf } from './paths';
import {
  childElements,
  firstChildElement,
  parseXml,
  serializeXml,
  textOf,
  withChildren,
  xmlElement,
  xmlText,
} from './xml';
import type { XmlDocument, XmlElement, XmlNode } from './xml';

/**
 * `gamelist.xml` ⇄ `GameMetadata` (§6, tasks 4.1, 4.3, 4.4, 4.6).
 *
 * Two rules shape everything here:
 *
 * 1. **Nothing is dropped.** A gamelist is shared with ES-DE and with whatever
 *    else the user runs. Elements this app does not know — `<folder>` entries,
 *    `<alternativeEmulator>`, a rival scraper's private fields — are carried
 *    from the file that was read to the file that is written, untouched.
 * 2. **Empty is absent.** A field with no value is omitted rather than written
 *    as an empty element, so a gamelist ROM Manager wrote reads the same way
 *    ES-DE's does.
 */

const GAMELIST_ROOT_ELEMENT = 'gameList';
const GAMELIST_GAME_ELEMENT = 'game';
const GAMELIST_PATH_ELEMENT = 'path';

/**
 * Where the hand-edited field list lives (§3, task 4.6).
 *
 * An extra element rather than a comment: comments are the first thing a
 * rewriting tool throws away, and this has to survive ES-DE opening the file.
 * The prefix keeps it from ever colliding with an ES-DE field.
 */
const GAMELIST_MANUAL_ELEMENT = 'rommanager-manual';

/**
 * Where custom collections live (§22.7, task 25.1) — the same reasoning as the
 * manual-field list above, one element along: an element rather than a comment,
 * prefixed so it can never collide with an ES-DE field, and therefore carried
 * through untouched by ES-DE itself.
 */
const GAMELIST_COLLECTIONS_ELEMENT = 'rommanager-collections';

type MetadataField = keyof Omit<GameMetadata, 'manualFields' | 'collections'>;

/**
 * How each field is written and read back. `text` covers everything ES-DE
 * stores as a plain string, including `releasedate`, which is kept verbatim
 * rather than parsed into a date it would only have to become again.
 */
type FieldKind = 'text' | 'boolean' | 'rating' | 'count';

/**
 * Every field, in the order ES-DE writes them, with the one fact that decides
 * how it is parsed and formatted. New elements are appended in this order;
 * elements already in the file keep their place, so a hand-ordered gamelist
 * stays hand-ordered. The element name is the field name.
 *
 * One table rather than a set per kind: `satisfies` makes a field added to
 * `GameMetadata` and forgotten here a compile error, where a missing entry in
 * a membership list would instead read a boolean as the string `'true'` and
 * drop it on the next write, silently, in the one file that must lose nothing.
 */
const FIELD_KINDS = {
  name: 'text',
  sortname: 'text',
  desc: 'text',
  rating: 'rating',
  releasedate: 'text',
  developer: 'text',
  publisher: 'text',
  genre: 'text',
  players: 'text',
  favorite: 'boolean',
  hidden: 'boolean',
  kidgame: 'boolean',
  playcount: 'count',
  lastplayed: 'text',
} as const satisfies Record<MetadataField, FieldKind>;

const METADATA_FIELDS = Object.keys(FIELD_KINDS) as readonly MetadataField[];

const KNOWN_FIELDS = new Set<string>(METADATA_FIELDS);

/** Every element the writer manages; anything else in a `<game>` is preserved. */
const MANAGED_ELEMENTS = new Set<string>([
  GAMELIST_PATH_ELEMENT,
  ...METADATA_FIELDS,
  GAMELIST_MANUAL_ELEMENT,
  GAMELIST_COLLECTIONS_ELEMENT,
]);

/** One `<game>` from the file, joined to a ROM by `basename` (§2.2). */
export interface GamelistEntry {
  /** `<path>` exactly as written, e.g. `./Golden Sun (USA, Europe).gba`. */
  readonly path: string;
  /** The file name of `path` without its extension — the join key. */
  readonly basename: string;
  readonly metadata: GameMetadata;
}

export interface ParsedGamelist {
  /** In file order. Entries without a `<path>` are skipped, never dropped. */
  readonly entries: readonly GamelistEntry[];
  /** The whole file, so a later write can preserve what it does not understand. */
  readonly document: XmlDocument;
  /**
   * True when the file is not well-formed XML, or its root is not `<gameList>`.
   * The entries that were recovered are still usable. A write over a file with
   * no `<gameList>` at all is refused; one over a recovered file keeps the
   * original in a backup no later write replaces (`gamelistBackupPath`).
   */
  readonly malformed: boolean;
}

/**
 * The `<gameList>` element, which is not always the first thing in the file.
 *
 * ES-DE writes `<alternativeEmulator>` *before* it, as a second root — invalid
 * XML by the letter, and present in half the gamelists of the reference
 * library. Taking the first element as the root would read every one of those
 * as "not a gamelist" and quietly lose a console's metadata.
 */
function gamelistRootOf(document: XmlDocument): XmlElement | undefined {
  return document.nodes.find(
    (node): node is XmlElement => node.kind === 'element' && node.name === GAMELIST_ROOT_ELEMENT,
  );
}

/**
 * How the file being edited is laid out. ES-DE writes tabs and, on Windows,
 * CRLF; matching whatever is already there keeps an edit to one game from
 * showing up as a rewrite of the whole file in a diff or a sync tool.
 */
export interface GamelistStyle {
  readonly indent: string;
  readonly newline: string;
}

/** What ES-DE itself writes — the starting point for a file that has none. */
export const ES_DE_GAMELIST_STYLE: GamelistStyle = { indent: '\t', newline: '\r\n' };

export function detectGamelistStyle(text: string | undefined): GamelistStyle {
  if (text === undefined || text === '') {
    return ES_DE_GAMELIST_STYLE;
  }
  const indent = /\n([ \t]+)</.exec(text)?.[1];
  return {
    indent: indent === undefined ? ES_DE_GAMELIST_STYLE.indent : indent,
    newline: detectNewline(text),
  };
}

/**
 * The file's **structural** line ending — the one between elements.
 *
 * Deliberately not "does the text contain a CRLF anywhere": a scraped `<desc>`
 * routinely carries embedded CRLFs of its own, and one of those used to flip the
 * entire file to CRLF on the next write. That is a hundred changed lines in a
 * file the app promises to reproduce byte for byte (§6), for a newline that was
 * never a line ending at all. Only newlines followed by an element are counted,
 * and the majority wins; content is ignored entirely.
 */
function detectNewline(text: string): '\r\n' | '\n' {
  let crlf = 0;
  let lf = 0;
  for (const match of text.matchAll(/(\r?\n)[ \t]*</g)) {
    if (match[1] === '\r\n') {
      crlf += 1;
    } else {
      lf += 1;
    }
  }
  // A one-line file has no structure to read; fall back to whatever is there.
  if (crlf === 0 && lf === 0) {
    return text.includes('\r\n') ? '\r\n' : '\n';
  }
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * Reads a gamelist (task 4.1). Never throws: the worst a file can do is
 * produce no entries and a `malformed` flag.
 */
export function parseGamelist(text: string): ParsedGamelist {
  const document = parseXml(text);
  if (gamelistRootOf(document) === undefined) {
    return { entries: [], document, malformed: true };
  }
  return {
    entries: gamelistGames(document).map((game) => game.entry),
    document,
    malformed: document.malformed,
  };
}

/**
 * True when the document has a `<gameList>` to edit. A file with content and no
 * root — UTF-16 read as bytes, a different XML format, a half-overwritten file —
 * is not something a write may start over from: the writers refuse it rather
 * than replace whatever it holds with a gamelist of their own (§6).
 */
export function hasGamelistRoot(document: XmlDocument): boolean {
  return gamelistRootOf(document) !== undefined;
}

/** One `<game>` element with the entry it reads as. */
export interface GamelistGame {
  readonly entry: GamelistEntry;
  readonly element: XmlElement;
}

/**
 * Every `<game>` with a `<path>`, in file order, paired with its element — for
 * a write that has to carry a game's unmanaged fields somewhere else (a ROM
 * moved to another system, a game merged onto a card), which `entries` alone
 * cannot do because it only holds what this app understands.
 */
export function gamelistGames(document: XmlDocument): GamelistGame[] {
  const root = gamelistRootOf(document);
  if (root === undefined) {
    return [];
  }
  const games: GamelistGame[] = [];
  for (const element of childElements(root, GAMELIST_GAME_ELEMENT)) {
    const entry = readGameElement(element);
    if (entry !== undefined) {
      games.push({ entry, element });
    }
  }
  return games;
}

/**
 * The `<game>` a ROM's file name answers to: the exact `<path>` first, then the
 * basename — but only when exactly one `<game>` has it, so a `.cue`/`.bin` pair
 * cannot hand one ROM the other's entry. `undefined` when nothing matches or the
 * match would be a guess.
 */
export function findGamelistGame(
  games: readonly GamelistGame[],
  fileName: string,
): GamelistGame | undefined {
  const wanted = comparablePath(gamelistPathValue(fileName));
  const exact = games.find((game) => comparablePath(game.entry.path) === wanted);
  if (exact !== undefined) {
    return exact;
  }
  const basename = stemOf(fileName).toLowerCase();
  const named = games.filter((game) => game.entry.basename.toLowerCase() === basename);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * Pairs each ROM in a system folder with its `<game>` (§2.2, §6).
 *
 * The exact `<path>` wins. The basename fallback — which is what keeps a ROM
 * re-encoded from `.zip` to `.7z` attached to its metadata — applies only when
 * it cannot be a guess: one `<game>` answers to that basename, one ROM on disk
 * has it, and no ROM already claimed that entry by its exact path. Disc tables
 * list `.cue` *and* `.bin`, and a first-wins join used to hand `Game.cue` the
 * `Game.bin` entry (often `<hidden>true</hidden>`), which a later edit of the
 * `.cue` then wrote back as `./Game.cue`'s own.
 *
 * Returns the entry per ROM file name, in the order given; a ROM with no entry
 * maps to `undefined`.
 */
export function joinGamelistEntries(
  entries: readonly GamelistEntry[],
  romFileNames: readonly string[],
): Map<string, GamelistEntry | undefined> {
  const byPath = new Map<string, GamelistEntry>();
  const byBasename = new Map<string, GamelistEntry[]>();
  for (const entry of entries) {
    const path = comparablePath(entry.path);
    if (!byPath.has(path)) {
      byPath.set(path, entry);
    }
    const basename = entry.basename.toLowerCase();
    byBasename.set(basename, [...(byBasename.get(basename) ?? []), entry]);
  }
  const romsPerBasename = new Map<string, number>();
  for (const name of romFileNames) {
    const basename = stemOf(name).toLowerCase();
    romsPerBasename.set(basename, (romsPerBasename.get(basename) ?? 0) + 1);
  }

  const joined = new Map<string, GamelistEntry | undefined>();
  const claimed = new Set<GamelistEntry>();
  for (const name of romFileNames) {
    const exact = byPath.get(comparablePath(gamelistPathValue(name)));
    joined.set(name, exact);
    if (exact !== undefined) {
      claimed.add(exact);
    }
  }
  for (const name of romFileNames) {
    if (joined.get(name) !== undefined) {
      continue;
    }
    const basename = stemOf(name).toLowerCase();
    const candidates = byBasename.get(basename) ?? [];
    const only = candidates.length === 1 ? candidates[0] : undefined;
    if (only !== undefined && romsPerBasename.get(basename) === 1 && !claimed.has(only)) {
      joined.set(name, only);
      claimed.add(only);
    }
  }
  return joined;
}

/** One `<game>` element → an entry, or `undefined` when it has no `<path>`. */
function readGameElement(game: XmlElement): GamelistEntry | undefined {
  const identity = identify(game);
  return identity === undefined ? undefined : { ...identity, metadata: readMetadata(game) };
}

/**
 * Just enough of a `<game>` to recognise it. The write path matches thousands
 * of existing entries against a handful of writes, and parsing every field of
 * every one of them only to throw the result away is the bulk of that work.
 */
function identify(game: XmlElement): Pick<GamelistEntry, 'path' | 'basename'> | undefined {
  const element = firstChildElement(game, GAMELIST_PATH_ELEMENT);
  const path = element === undefined ? '' : textOf(element).trim();
  return path === '' ? undefined : { path, basename: stemOf(path) };
}

/** The known fields of a `<game>` element. Unreadable values are left absent. */
function readMetadata(game: XmlElement): GameMetadata {
  const metadata: Record<string, unknown> = {};

  for (const field of METADATA_FIELDS) {
    const element = firstChildElement(game, field);
    if (element === undefined) {
      continue;
    }
    const raw = textOf(element).trim();
    if (raw === '') {
      continue;
    }

    switch (FIELD_KINDS[field]) {
      case 'boolean': {
        const value = raw.toLowerCase();
        if (value === 'true' || value === 'false') {
          metadata[field] = value === 'true';
        }
        break;
      }
      case 'rating': {
        const value = Number.parseFloat(raw);
        if (Number.isFinite(value)) {
          metadata[field] = clampRating(value);
        }
        break;
      }
      case 'count': {
        const value = Number.parseFloat(raw);
        if (Number.isFinite(value)) {
          metadata[field] = Math.max(0, Math.round(value));
        }
        break;
      }
      case 'text':
        metadata[field] = raw;
        break;
    }
  }

  const manual = firstChildElement(game, GAMELIST_MANUAL_ELEMENT);
  const manualFields = manual === undefined ? [] : knownFields(textOf(manual).split(','));
  if (manualFields.length > 0) {
    metadata['manualFields'] = manualFields;
  }

  const collectionsElement = firstChildElement(game, GAMELIST_COLLECTIONS_ELEMENT);
  const collections =
    collectionsElement === undefined ? [] : parseCollections(textOf(collectionsElement));
  if (collections.length > 0) {
    metadata['collections'] = collections;
  }

  return metadata as GameMetadata;
}

/** Field names this build knows, trimmed and de-duplicated, order preserved. */
function knownFields(fields: readonly string[]): MetadataField[] {
  return [...new Set(fields.map((field) => field.trim()))].filter((field): field is MetadataField =>
    KNOWN_FIELDS.has(field),
  );
}

/** What a write puts into the file for one game. */
export interface GamelistWrite {
  /** The ROM's file name, relative to the system's ROM folder — the new `<path>`. */
  readonly fileName: string;
  /** Replaces the known fields wholesale; absent fields are removed (§6). */
  readonly metadata: GameMetadata;
  /**
   * The ROM's *previous* file name, when this write renames it (§8.4, task 8.2).
   * The existing `<game>` is found by this and rewritten in place — keeping its
   * position and every element the writer does not manage — while `<path>` moves
   * to `fileName`. Absent for an ordinary edit, where the two are the same.
   */
  readonly matchName?: string;
  /**
   * Match the existing `<game>` by its exact `<path>` only, never by basename.
   * Set when another ROM in the system shares this one's basename: the fallback
   * would then be choosing between two games' entries, and taking the sibling's
   * is how one ROM's edit lands on another's metadata.
   */
  readonly exact?: boolean;
  /**
   * The same game's `<game>` from somewhere else — the system a ROM is moving
   * out of, or the source gamelist of an export merged onto a card. A write
   * that has to create a fresh element starts from its unmanaged elements and
   * attributes (`altemulator`, `completed`, another tool's fields), so a game
   * does not lose them just by changing file (§6: nothing is dropped).
   */
  readonly carry?: XmlElement;
}

/** A `<game>` to drop from the file — a deleted or moved-away ROM (§8.4). */
export interface GamelistRemoval {
  /** The ROM's file name; the entry is matched by `<path>` first, basename next. */
  readonly fileName: string;
  /** Match by exact `<path>` only — see {@link GamelistWrite.exact}. */
  readonly exact?: boolean;
}

/** Writes and removals folded into a file in one pass (tasks 4.3, 8.2–8.4). */
export interface GamelistChanges {
  readonly writes?: readonly GamelistWrite[];
  readonly removals?: readonly GamelistRemoval[];
}

/**
 * Folds writes into a document, preserving everything else (tasks 4.3, 4.4).
 *
 * Existing `<game>` elements are matched by `<path>` first and by basename
 * second. Basename alone would be the natural key (§2.2) and handles the case
 * that matters — a ROM re-encoded from `.zip` to `.gba` is the same game, and
 * duplicating its entry would be worse than updating it. But a disc image is
 * commonly a `.cue` and a `.bin` of the same name, each with its own entry, so
 * an exact path wins when there is one.
 *
 * Anything the file holds that is not a managed element of a written game is
 * carried through untouched: `<folder>` entries, comments, `<alternativeEmulator>`,
 * and fields belonging to other tools.
 */
export function applyGamelistWrites(
  document: XmlDocument,
  writes: readonly GamelistWrite[],
): XmlDocument {
  return applyGamelistChanges(document, { writes });
}

/**
 * Folds writes *and* removals into a document, preserving everything else
 * (tasks 4.3, 4.4, 8.2–8.4).
 *
 * A superset of {@link applyGamelistWrites}: a rename is a write whose
 * `matchName` finds the old `<game>` and rewrites its `<path>` in place, and a
 * deleted or moved-away ROM is a removal whose `<game>` is dropped. Writes are
 * claimed before removals, and each existing `<game>` is claimed at most once,
 * so a rename and a same-basename removal cannot fight over the same element.
 */
export function applyGamelistChanges(document: XmlDocument, changes: GamelistChanges): XmlDocument {
  const writes = changes.writes ?? [];
  const removals = changes.removals ?? [];

  // A document with no `<gameList>` is not repaired in place — grafting one
  // onto whatever else is there would make it worse — so the write starts
  // fresh. Only an *empty* one ever gets here from a writer: a file with
  // content and no root is refused before this (`assertGamelistWritable`).
  const base = gamelistRootOf(document) === undefined ? emptyGamelistDocument() : document;
  const root = gamelistRootOf(base) ?? xmlElement(GAMELIST_ROOT_ELEMENT);

  // Identify every `<game>` before matching any of them: whether the basename
  // fallback is safe for one entry depends on the *other* entries in the file,
  // which a single pass in document order cannot know when it needs to.
  const entries = root.children.map((child) =>
    child.kind === 'element' && child.name === GAMELIST_GAME_ELEMENT ? identify(child) : undefined,
  );
  const ambiguous = repeatedBasenames(entries);
  const match = new WriteMatcher(writes, ambiguous);
  const remove = new RemovalMatcher(removals, ambiguous);

  const updated: XmlNode[] = [];
  for (const [position, child] of root.children.entries()) {
    if (child.kind !== 'element' || child.name !== GAMELIST_GAME_ELEMENT) {
      updated.push(child);
      continue;
    }
    const entry = entries[position];
    const write = entry === undefined ? undefined : match.take(entry);
    if (write !== undefined) {
      updated.push(writeGameElement(child, write));
    } else if (entry !== undefined && remove.take(entry)) {
      // Dropped entirely — the ROM it described is gone or moved away.
    } else {
      updated.push(child);
    }
  }

  // Whatever is left had no `<game>` of its own yet.
  for (const write of match.remaining()) {
    updated.push(writeGameElement(undefined, write));
  }

  const nextRoot = withChildren(root, updated);
  // Anything ES-DE put before `<gameList>` stays in front of it.
  return {
    nodes: base.nodes.map((node) => (node === root ? nextRoot : node)),
    malformed: false,
  };
}

/** Serialises a gamelist in the style of the file it came from. */
export function serializeGamelist(
  document: XmlDocument,
  style: GamelistStyle = ES_DE_GAMELIST_STYLE,
): string {
  return serializeXml(document, style);
}

/** An empty, well-formed gamelist — the starting point for a system with none. */
export function emptyGamelistDocument(): XmlDocument {
  return {
    nodes: [{ kind: 'raw', text: '<?xml version="1.0"?>' }, xmlElement(GAMELIST_ROOT_ELEMENT)],
    malformed: false,
  };
}

/** `<path>` is always relative to the system's ROM folder, prefixed `./` (§6). */
export function gamelistPathValue(fileName: string): string {
  return `./${fileName.replace(/^[.][\\/]/, '').replace(/\\/g, '/')}`;
}

/**
 * The fields whose value differs between two versions of a game's metadata.
 * `manualFields` itself is bookkeeping, not a field, so it never counts.
 */
export function changedFields(
  previous: GameMetadata,
  next: GameMetadata,
): readonly MetadataField[] {
  return METADATA_FIELDS.filter((field) => previous[field] !== next[field]);
}

/**
 * Records which fields the user set by hand (task 4.6).
 *
 * Phase 7's fill-gaps merge policy (§7.5) has to know what it must not touch,
 * and a scraper cannot tell a value it wrote last week from one the user typed.
 * So an edit says so at the moment it happens, and the flag rides along in the
 * gamelist from then on.
 */
export function markManualFields(previous: GameMetadata, next: GameMetadata): string[] | undefined {
  const marked = [...new Set([...(previous.manualFields ?? []), ...changedFields(previous, next)])]
    // A field edited back to empty is no longer protecting anything.
    .filter((field) => next[field as MetadataField] !== undefined)
    .sort();
  return marked.length === 0 ? undefined : marked;
}

/**
 * The basenames more than one `<game>` in the file answers to.
 *
 * The basename fallback below is only sound while a basename names one thing.
 * Ambiguity among the *writes* was always guarded; ambiguity among the
 * *entries* was not, and one write matching two entries is how `Zelda.gb`'s
 * metadata came to be overwritten with `Zelda.gbc`'s — the first entry reached
 * in document order claimed a write that was never meant for it, and had its
 * `<path>` rewritten to boot.
 */
function repeatedBasenames(
  entries: readonly (Pick<GamelistEntry, 'path' | 'basename'> | undefined)[],
): ReadonlySet<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of entries) {
    if (entry === undefined) {
      continue;
    }
    const basename = entry.basename.toLowerCase();
    if (seen.has(basename)) {
      repeated.add(basename);
    }
    seen.add(basename);
  }
  return repeated;
}

/**
 * Pairs writes with the `<game>` elements already in the file, exact path
 * first, then basename — and only once each, so two entries sharing a basename
 * cannot both consume the same write.
 *
 * The fallback is deliberate: a ROM re-encoded from `.zip` to `.gba` is the
 * same game and must keep its metadata rather than gain a second entry. It is
 * withheld only where it would have to guess — a basename claimed by two
 * writes, or answered by two entries. A write that can be placed nowhere
 * becomes a new `<game>`, which is a duplicate the user can see and merge;
 * placing it on the wrong one destroys metadata silently.
 */
class WriteMatcher {
  /** Emptied as writes are claimed; what is left needs a new `<game>`. */
  readonly #open: (GamelistWrite | undefined)[];
  readonly #byPath = new Map<string, number>();
  /** `undefined` marks a basename more than one write claims — too ambiguous. */
  readonly #byBasename = new Map<string, number | undefined>();
  /** Basenames shared by two `<game>` elements: the fallback cannot pick one. */
  readonly #ambiguousEntries: ReadonlySet<string>;

  constructor(writes: readonly GamelistWrite[], ambiguousEntries: ReadonlySet<string> = new Set()) {
    this.#open = [...writes];
    this.#ambiguousEntries = ambiguousEntries;
    writes.forEach((write, index) => {
      // A rename matches the *old* entry (`matchName`) but writes the new
      // `<path>`; an ordinary edit has the two the same.
      const matchName = write.matchName ?? write.fileName;
      this.#byPath.set(comparablePath(gamelistPathValue(matchName)), index);
      const basename = stemOf(matchName).toLowerCase();
      // An exact-only write still marks its basename taken, so a sibling write
      // cannot use the fallback to reach the entry it declined.
      this.#byBasename.set(
        basename,
        this.#byBasename.has(basename) || write.exact === true ? undefined : index,
      );
    });
  }

  take(entry: Pick<GamelistEntry, 'path' | 'basename'>): GamelistWrite | undefined {
    const exact = this.#byPath.get(comparablePath(entry.path));
    const index =
      exact !== undefined && this.#open[exact] !== undefined
        ? exact
        : fallbackIndex(this.#byBasename, this.#ambiguousEntries, entry);
    if (index === undefined) {
      return undefined;
    }
    const write = this.#open[index];
    this.#open[index] = undefined;
    return write;
  }

  /** The writes no existing entry claimed, in the order they were given. */
  remaining(): GamelistWrite[] {
    return this.#open.filter((write): write is GamelistWrite => write !== undefined);
  }
}

/**
 * Pairs removals with `<game>` elements, exact path first then basename, each
 * consumed once — the same rule as {@link WriteMatcher}, so a `.cue`/`.bin`
 * pair sharing a basename does not have both entries removed by one target,
 * and an ambiguous basename removes neither rather than the wrong one.
 */
class RemovalMatcher {
  readonly #claimed: boolean[];
  readonly #byPath = new Map<string, number>();
  readonly #byBasename = new Map<string, number | undefined>();
  readonly #ambiguousEntries: ReadonlySet<string>;

  constructor(
    removals: readonly GamelistRemoval[],
    ambiguousEntries: ReadonlySet<string> = new Set(),
  ) {
    this.#claimed = removals.map(() => false);
    this.#ambiguousEntries = ambiguousEntries;
    removals.forEach((removal, index) => {
      this.#byPath.set(comparablePath(gamelistPathValue(removal.fileName)), index);
      const basename = stemOf(removal.fileName).toLowerCase();
      this.#byBasename.set(
        basename,
        this.#byBasename.has(basename) || removal.exact === true ? undefined : index,
      );
    });
  }

  /** True when `entry` is claimed by an as-yet-unused removal. */
  take(entry: Pick<GamelistEntry, 'path' | 'basename'>): boolean {
    const exact = this.#byPath.get(comparablePath(entry.path));
    const index =
      exact !== undefined && !this.#claimed[exact]
        ? exact
        : fallbackIndex(this.#byBasename, this.#ambiguousEntries, entry);
    if (index === undefined || this.#claimed[index]) {
      return false;
    }
    this.#claimed[index] = true;
    return true;
  }
}

/**
 * The basename match for `entry`, or `undefined` when either side is ambiguous.
 * Shared so the write and removal paths cannot drift apart again — they were
 * already the same shape, and the same hole.
 */
function fallbackIndex(
  byBasename: ReadonlyMap<string, number | undefined>,
  ambiguousEntries: ReadonlySet<string>,
  entry: Pick<GamelistEntry, 'path' | 'basename'>,
): number | undefined {
  const basename = entry.basename.toLowerCase();
  return ambiguousEntries.has(basename) ? undefined : byBasename.get(basename);
}

/** `<path>` values compared the way Windows compares file names. */
function comparablePath(path: string): string {
  return pathKey(path).replace(/^\.\//, '');
}

/** Writes one `<game>`, keeping every element the writer does not manage. */
function writeGameElement(existing: XmlElement | undefined, write: GamelistWrite): XmlElement {
  const values = new Map<string, string>();
  values.set(GAMELIST_PATH_ELEMENT, gamelistPathValue(write.fileName));
  for (const field of METADATA_FIELDS) {
    const value = formatField(field, write.metadata[field]);
    if (value !== undefined) {
      values.set(field, value);
    }
  }
  const manual = knownFields(write.metadata.manualFields ?? []);
  if (manual.length > 0) {
    values.set(GAMELIST_MANUAL_ELEMENT, manual.join(','));
  }
  const collections = serialiseCollections(write.metadata.collections);
  if (collections !== '') {
    values.set(GAMELIST_COLLECTIONS_ELEMENT, collections);
  }

  const children: XmlNode[] = [];
  for (const child of existing?.children ?? []) {
    if (child.kind === 'text') {
      continue; // layout between elements; the serialiser re-creates it
    }
    if (child.kind !== 'element' || !MANAGED_ELEMENTS.has(child.name)) {
      children.push(child); // an element (or comment) that is not ours to touch
      continue;
    }
    const value = values.get(child.name);
    if (value !== undefined) {
      // Keep the element — and its attributes — where the file had it. A field
      // whose value has not changed keeps its exact contents too: descriptions
      // are written across several lines, and editing a game's rating is no
      // reason to reflow its description or unwrap its CDATA.
      values.delete(child.name);
      children.push(textOf(child).trim() === value ? child : withChildren(child, [xmlText(value)]));
    }
    // Otherwise the field is now empty, and an empty field is no element (§6).
  }

  for (const [name, value] of values) {
    children.push(xmlElement(name, [xmlText(value)]));
  }

  // The game's unmanaged fields from where it came from: all of them for a
  // fresh element, and onto an existing one only the ones it lacks — what the
  // destination already says about a field it shares is the destination's.
  if (write.carry !== undefined) {
    const present = new Set(
      children.flatMap((child) => (child.kind === 'element' ? [child.name] : [])),
    );
    for (const child of write.carry.children) {
      if (child.kind === 'element' && !MANAGED_ELEMENTS.has(child.name)) {
        if (!present.has(child.name)) {
          children.push(child);
        }
      } else if (child.kind === 'comment' && existing === undefined) {
        children.push(child);
      }
    }
  }

  if (existing !== undefined) {
    return withChildren(existing, children);
  }
  // A fresh element keeps the attributes the game had where it came from
  // (`<game id="…" source="…">`), as an edited one keeps its own.
  return write.carry === undefined
    ? xmlElement(GAMELIST_GAME_ELEMENT, children)
    : withChildren({ ...write.carry, name: GAMELIST_GAME_ELEMENT }, children);
}

/**
 * `unknown` rather than the field's own type on purpose: the values reaching
 * here have crossed IPC from the renderer, and the handler only checks that
 * `metadata` is an object. A field of the wrong type is dropped, not written.
 */
function formatField(field: MetadataField, value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  switch (FIELD_KINDS[field]) {
    case 'boolean':
      // `false` is written only when the file said so — it is the default, and
      // an omitted flag and a false one mean the same thing to ES-DE.
      return value === true ? 'true' : value === false ? 'false' : undefined;
    case 'rating':
      return typeof value === 'number' && Number.isFinite(value)
        ? String(Number(clampRating(value).toFixed(6)))
        : undefined;
    case 'count':
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? String(Math.round(value))
        : undefined;
    case 'text': {
      const text = typeof value === 'string' ? value.trim() : '';
      return text === '' ? undefined : text;
    }
  }
}

function clampRating(value: number): number {
  return Math.min(1, Math.max(0, value));
}
