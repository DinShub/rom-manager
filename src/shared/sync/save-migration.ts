import { compareNames } from '../library/paths';
import type { SaveKind } from './save-layout';

/**
 * Moving the saves made before §23.3 existed (Q31, task 27.3).
 *
 * Until this phase a managed launch wrote to `userData/retroarch-saves` and
 * `-states`. Pointing new launches at `<library>/Saves` without saying anything
 * would orphan every one of them: the app would report "no save" for a game the
 * user has a save for, and the file would sit in a folder they have no reason to
 * look in. The other extreme — moving them automatically — moves the user's data
 * on an upgrade they did not ask for.
 *
 * **Q31 resolves to: offer, with a preview**, which is §8.4's treatment of every
 * other bulk file operation in this app. This module is the preview; the store
 * performs the moves, and only when asked.
 *
 * Two rules make the move safe. The **relative path is preserved exactly** —
 * the old folders may be flat or already sorted per core depending on what the
 * user's `retroarch.cfg` said at the time, and re-deriving the layout would put
 * saves somewhere RetroArch will not look. And a destination that already exists
 * is **skipped, never overwritten**: two saves for one game means the user has
 * played since, and picking one is exactly the irreversible guess §23.5 refuses
 * to make.
 */

/** One file found under a legacy folder, as a listing reports it. */
export interface LegacySaveFile {
  readonly kind: SaveKind;
  /** Path relative to the legacy root, separators already normalised to `/`. */
  readonly relativePath: string;
  readonly sizeBytes: number;
}

export interface SaveMigrationInput {
  /** `userData/retroarch-saves` — where §11.4 put save files until now. */
  readonly legacySaveDir: string;
  /** `userData/retroarch-states`. */
  readonly legacyStateDir: string;
  /**
   * Where new launches write (§23.3) — passed as the two directories rather than
   * a root, because an adopted setup often has them nowhere near each other
   * (task 27.12).
   */
  readonly saveDir: string;
  readonly stateDir: string;
  readonly files: readonly LegacySaveFile[];
  /** Paths that already exist under the shared folder, so nothing is clobbered. */
  readonly existing?: readonly string[];
}

export interface SaveMigrationMove {
  readonly kind: SaveKind;
  readonly from: string;
  readonly to: string;
  readonly sizeBytes: number;
}

export interface SaveMigrationSkip {
  readonly kind: SaveKind;
  readonly from: string;
  readonly to: string;
  /** Only one reason exists, and it is the one worth naming. */
  readonly reason: 'already-there';
}

export interface SaveMigrationPlan {
  readonly moves: readonly SaveMigrationMove[];
  readonly skipped: readonly SaveMigrationSkip[];
  readonly bytes: number;
  /** True when there is nothing to do — the ordinary case for a new install. */
  readonly empty: boolean;
}

/** The preview: what would move, what would not, and how much. */
export function planSaveMigration(input: SaveMigrationInput): SaveMigrationPlan {
  const taken = new Set((input.existing ?? []).map((path) => normalise(path).toLowerCase()));
  const moves: SaveMigrationMove[] = [];
  const skipped: SaveMigrationSkip[] = [];

  for (const file of input.files) {
    const relative = normalise(file.relativePath).replace(/^\/+/, '');
    if (relative === '') {
      continue;
    }
    const fromRoot = file.kind === 'save' ? input.legacySaveDir : input.legacyStateDir;
    const from = `${normalise(fromRoot)}/${relative}`;
    const to = `${normalise(file.kind === 'save' ? input.saveDir : input.stateDir)}/${relative}`;
    if (taken.has(to.toLowerCase())) {
      skipped.push({ kind: file.kind, from, to, reason: 'already-there' });
      continue;
    }
    // Two legacy files cannot land on one destination, but a listing handed the
    // same path twice would try — claiming it here keeps the plan a 1:1 move.
    taken.add(to.toLowerCase());
    moves.push({ kind: file.kind, from, to, sizeBytes: file.sizeBytes });
  }

  moves.sort((a, b) => compareNames(a.from, b.from));
  skipped.sort((a, b) => compareNames(a.from, b.from));
  return {
    moves,
    skipped,
    bytes: moves.reduce((total, move) => total + move.sizeBytes, 0),
    empty: moves.length === 0 && skipped.length === 0,
  };
}

/**
 * The sentence the offer leads with. It states the count and the destination and
 * nothing else — the file list is the preview's job, and a migration prompt that
 * argues its own case is a prompt people click through.
 */
export function describeSaveMigration(plan: SaveMigrationPlan, destination: string): string {
  if (plan.empty) {
    return 'There are no saves in the old folder to move.';
  }
  const saves = plan.moves.filter((move) => move.kind === 'save').length;
  const states = plan.moves.filter((move) => move.kind === 'state').length;
  const parts: string[] = [];
  if (saves > 0) {
    parts.push(`${saves} save file${saves === 1 ? '' : 's'}`);
  }
  if (states > 0) {
    parts.push(`${states} savestate${states === 1 ? '' : 's'}`);
  }
  const moving =
    parts.length === 0
      ? 'Nothing to move'
      : `Move ${parts.join(' and ')} into ${destination}`;
  const kept =
    plan.skipped.length === 0
      ? ''
      : ` ${plan.skipped.length} file${plan.skipped.length === 1 ? '' : 's'} already ` +
        `exist there and will be left alone rather than overwritten.`;
  return `${moving}.${kept}`;
}

function normalise(value: string): string {
  const path = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}
