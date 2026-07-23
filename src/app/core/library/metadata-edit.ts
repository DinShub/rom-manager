import type { GameMetadata } from '../../../shared/library/model';

/**
 * The editing half of the details pane, as pure functions (§8.1–§8.2, tasks
 * 6.1–6.3).
 *
 * Validation, the ISO-basic ⇄ `<input type="date">` conversion, the players
 * pattern and the flag toggles are the parts of inline editing most likely to
 * be subtly wrong, and the parts a rendered component is worst at proving. So
 * they live here, taking values and returning values, and the component only
 * decides *when* to call them. The write itself is `LibraryService.saveMetadata`
 * (§6, tasks 4.3 and 4.6), which this never touches.
 */

/** The gamelist fields a person can type into (§8.1). */
export type EditableField =
  | 'name'
  | 'sortname'
  | 'desc'
  | 'developer'
  | 'publisher'
  | 'genre'
  | 'players'
  | 'rating'
  | 'releasedate';

/** How a field is edited, which decides the control the pane renders for it. */
export type EditKind = 'text' | 'multiline' | 'players' | 'rating' | 'date';

export interface EditableFieldDescriptor {
  readonly field: EditableField;
  readonly label: string;
  readonly kind: EditKind;
}

/**
 * The Details-section fields, in the order they read (§4.3). `name`, `desc` and
 * `rating` are laid out on their own above this and so are not repeated here.
 */
export const EDITABLE_METADATA_FIELDS: readonly EditableFieldDescriptor[] = [
  { field: 'developer', label: 'Developer', kind: 'text' },
  { field: 'publisher', label: 'Publisher', kind: 'text' },
  { field: 'genre', label: 'Genre', kind: 'text' },
  { field: 'players', label: 'Players', kind: 'players' },
  { field: 'releasedate', label: 'Released', kind: 'date' },
  { field: 'sortname', label: 'Sort name', kind: 'text' },
];

/** The three boolean flags the user owns (§8.2). */
export type FlagField = 'favorite' | 'hidden' | 'kidgame';

export const FLAG_FIELDS = [
  'favorite',
  'hidden',
  'kidgame',
] as const satisfies readonly FlagField[];

/** A validated field value: a string, a rating number, or `undefined` to clear. */
export type EditableValue = string | number | undefined;

export interface FieldValid {
  readonly ok: true;
  readonly value: EditableValue;
}
export interface FieldInvalid {
  readonly ok: false;
  readonly error: string;
}
export type FieldValidation = FieldValid | FieldInvalid;

/** `1`, or a range like `1-2`; spaces around the dash are tolerated. */
const PLAYERS_PATTERN = /^(\d{1,3})(?:\s*-\s*(\d{1,4}))?$/;
/** What `<input type="date">` produces: `YYYY-MM-DD`. */
const DATE_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Validates and normalises one field's raw input (task 6.2).
 *
 * An empty value is always valid: it clears the field, which the writer turns
 * into an omitted element rather than an empty one (§6). Only rating, date and
 * players have a shape that can be wrong.
 */
export function validateField(field: EditableField, raw: string): FieldValidation {
  const trimmed = raw.trim();
  switch (field) {
    case 'rating':
      return validateRating(trimmed);
    case 'releasedate':
      return validateDate(trimmed);
    case 'players':
      return validatePlayers(trimmed);
    default:
      return { ok: true, value: trimmed === '' ? undefined : trimmed };
  }
}

function validateRating(raw: string): FieldValidation {
  if (raw === '') {
    return { ok: true, value: undefined };
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    return { ok: false, error: 'Enter a number between 0 and 1.' };
  }
  if (value < 0 || value > 1) {
    return { ok: false, error: 'Rating must be between 0 and 1.' };
  }
  return { ok: true, value };
}

function validatePlayers(raw: string): FieldValidation {
  if (raw === '') {
    return { ok: true, value: undefined };
  }
  const match = PLAYERS_PATTERN.exec(raw);
  if (match === null) {
    return { ok: false, error: 'Use a number or a range, like 1 or 1-2.' };
  }
  const [, low, high] = match;
  return { ok: true, value: high === undefined ? low : `${low}-${high}` };
}

function validateDate(raw: string): FieldValidation {
  if (raw === '') {
    return { ok: true, value: undefined };
  }
  const match = DATE_INPUT_PATTERN.exec(raw);
  if (match === null) {
    return { ok: false, error: 'Use the date picker to pick a day.' };
  }
  const [, year, month, day] = match;
  if (!isRealDate(Number(year), Number(month), Number(day))) {
    return { ok: false, error: 'That is not a real date.' };
  }
  // ES-DE stores ISO 8601 basic; midnight is what a scrape writes too (§6).
  return { ok: true, value: `${year}${month}${day}T000000` };
}

/** Rejects `2001-02-30` and friends — the components of a `Date` that rolled over. */
function isRealDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * The raw string to seed an editor with — the inverse of what a commit stores.
 * A date is turned back into the `YYYY-MM-DD` the picker wants; everything else
 * is already a string, or a number rendered as one.
 */
export function editableValueOf(metadata: GameMetadata, field: EditableField): string {
  switch (field) {
    case 'rating':
      return metadata.rating === undefined ? '' : String(metadata.rating);
    case 'releasedate':
      return releaseDateToInputValue(metadata.releasedate);
    default: {
      const value = metadata[field];
      return typeof value === 'string' ? value : '';
    }
  }
}

/** `20010801T000000` → `2001-08-01`, or `''` when there is no usable date. */
export function releaseDateToInputValue(releasedate: string | undefined): string {
  if (releasedate === undefined || releasedate.length < 8) {
    return '';
  }
  const year = releasedate.slice(0, 4);
  const month = releasedate.slice(4, 6);
  const day = releasedate.slice(6, 8);
  return /^\d{4}$/.test(year) && /^\d{2}$/.test(month) && /^\d{2}$/.test(day)
    ? `${year}-${month}-${day}`
    : '';
}

/**
 * The game's complete new metadata after one field changed (§6): everything
 * else untouched, the edited field set, or removed when cleared. `saveMetadata`
 * sends this whole object — a field left out is a field the user cleared.
 */
export function applyEdit(
  metadata: GameMetadata,
  field: EditableField,
  value: EditableValue,
): GameMetadata {
  const next: GameMetadata = { ...metadata };
  if (value === undefined || value === '') {
    delete next[field];
  } else {
    (next as Record<string, EditableValue>)[field] = value;
  }
  return next;
}

/** Whole stars only when editing: click the third star → `0.6` (task 6.1). */
export function ratingForStar(starIndex: number): number {
  return Math.min(1, Math.max(0, (starIndex + 1) / 5));
}

/**
 * Flips one flag (task 6.3). "Off" is the *absence* of the element, not
 * `<favorite>false</favorite>`: ES-DE treats an omitted flag and a false one
 * the same, and "empty is absent" keeps a gamelist ROM Manager wrote reading
 * like ES-DE's own (§6).
 */
export function toggleFlag(metadata: GameMetadata, flag: FlagField): GameMetadata {
  const next: GameMetadata = { ...metadata };
  if (metadata[flag] === true) {
    delete next[flag];
  } else {
    next[flag] = true;
  }
  return next;
}
