import type { IndexedGame } from './library-index';

/**
 * Normalize a display name to the bare title its tags decorate (§8.6).
 *
 * An unscraped library shows raw dump filenames as titles (§4.2): every region
 * tag, revision, language list and dump-quality code rides onto the card —
 * `Golden Sun (USA, Europe)`, `Legend of Zelda, The (USA) [!]`. The rule here is
 * deliberately blunt, because ROM-naming conventions make it safe: **remove
 * every parenthesised `(…)` and bracketed `[…]` group**, then tidy what the
 * removal leaves behind. No-Intro, TOSEC and GoodTools all express *everything
 * that is not the title* as such a group, so stripping the groups wholesale
 * needs no exhaustive token table and cannot mistake a word inside the title for
 * a tag.
 *
 * Pure and Node-free, like the rest of `src/shared`, so the renderer previews
 * exactly what a save produces. It edits only the display *title*; it never
 * renames the ROM or touches the `basename` join key (§2.2) — that separation is
 * what keeps §8.4's destructive rename distinct from this reversible edit.
 */

export interface NormalizeNameOptions {
  /**
   * Keep a group that names *which part of a set* a file is — `(Disc 1)`,
   * `(Side A)`, … — because it is the only thing that tells two files of the
   * same game apart. Dropping it would collapse `(Disc 1)` and `(Disc 2)` to one
   * identical title and quietly hide that they are different discs (§8.6). On by
   * default.
   */
  readonly preserveMultipartMarkers?: boolean;
}

/**
 * Every top-level `(…)` or `[…]` group. Non-nested — which is how No-Intro,
 * TOSEC and GoodTools write their tags — so a flat scan is enough and an
 * unbalanced `Game (USA` (no close) is left alone rather than half-stripped.
 */
const GROUP = /\([^()]*\)|\[[^\][]*\]/g;

/**
 * A group naming a part of a multi-file set: `(Disc 1)`, `(Disk 2)`, `(Side A)`,
 * `(Tape 1)`, `(Track 2)`, `(Part 3)`, with an optional `of N`. Case-insensitive,
 * and the keyword is a whole word followed by a token, so `(Discovery)` is not a
 * disc and `(Side)` with nothing after it is just a tag.
 */
const MULTIPART = /^(dis[ck]|side|tape|track|part)\s+[0-9a-z]+(\s+of\s+[0-9a-z]+)?$/i;

/**
 * The bare title a display name decorates — its `(…)`/`[…]` tags stripped.
 *
 * Two invariants keep it from ever making a name worse:
 * - a multi-part marker is kept when `preserveMultipartMarkers` is on (default);
 * - a title that is *nothing but* tags — `(USA).nes`, `[BIOS] (World)` — returns
 *   the original trimmed, never a blank card.
 *
 * A name that carries no tag groups at all is returned untouched: normalize does
 * not re-case, translate, or otherwise edit a title that had nothing to strip.
 */
export function normalizeGameName(raw: string, options: NormalizeNameOptions = {}): string {
  const preserve = options.preserveMultipartMarkers ?? true;

  let removed = 0;
  const stripped = raw.replace(GROUP, (group) => {
    if (preserve && MULTIPART.test(group.slice(1, -1).trim())) {
      return group;
    }
    removed += 1;
    // A space, not nothing, so a mid-title group like `Super (Ultra) Mario` does
    // not fuse its neighbours; the doubled spaces collapse just below.
    return ' ';
  });

  if (removed === 0) {
    return raw.trim();
  }

  const cleaned = stripped
    .replace(/\s{2,}/g, ' ')
    // Drop a dangling ` - ` / `:` / `~` / `,` (and whitespace) the removal
    // stranded at either end — `Game - (USA)` → `Game`, not `Game -`.
    .replace(/^[\s\-:~,]+/, '')
    .replace(/[\s\-:~,]+$/, '');

  return cleaned === '' ? raw.trim() : cleaned;
}

/** One preview row: what a game is called now, and what normalize would make it. */
export interface NameNormalization {
  readonly game: IndexedGame;
  /** The title shown today — the scraped/edited `<name>`, or the basename (§4.2). */
  readonly current: string;
  /** The cleaned title `normalizeGameName` returns. */
  readonly proposed: string;
  /** `proposed !== current` — the rows the batch dialog offers to apply. */
  readonly changed: boolean;
  /**
   * Another game in the *same* system normalizes to the same title. Harmless to
   * the data model — art joins on `basename`, not name (§2.2) — but surfaced so
   * two identical-looking cards are never a surprise (§8.6).
   */
  readonly duplicate: boolean;
}

/**
 * The whole preview the batch dialog renders and the apply step iterates — one
 * row per game, so the preview cannot drift from the write (task 17.3).
 */
export function planNameNormalization(
  games: readonly IndexedGame[],
  options: NormalizeNameOptions = {},
): NameNormalization[] {
  const rows = games.map((game) => {
    const current = displayNameFor(game);
    const proposed = normalizeGameName(current, options);
    return { game, current, proposed, changed: proposed !== current };
  });

  // Count title collisions per system — a basename is only unique within one, and
  // it is *identical-looking* cards we warn about, so the key folds case. Nested
  // maps keep system and title apart without inventing a separator character.
  const perSystem = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const titles = perSystem.get(row.game.system) ?? new Map<string, number>();
    const title = row.proposed.toLowerCase();
    titles.set(title, (titles.get(title) ?? 0) + 1);
    perSystem.set(row.game.system, titles);
  }

  return rows.map((row) => ({
    ...row,
    duplicate: (perSystem.get(row.game.system)?.get(row.proposed.toLowerCase()) ?? 0) > 1,
  }));
}

/**
 * The title shown for a game today (§4.2). Mirrors the renderer's
 * `displayNameOf`, inlined here so this module stays Node-free and independent
 * of the app layer — the logic is a one-liner (`<name>`, else the ROM basename).
 */
function displayNameFor(game: IndexedGame): string {
  const name = game.metadata.name;
  return name === undefined || name.trim() === '' ? game.basename : name;
}
