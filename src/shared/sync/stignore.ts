import { SAVE_STATE_DIRECTORY } from './save-layout';

/**
 * `.stignore` — what stays put (§23.8, task 27.5).
 *
 * Ignore patterns sit at the folder root, are never themselves synced, and
 * **first match wins**, which makes line order semantics rather than style. That
 * one fact shapes everything here: the app owns a **fenced block** and rewrites
 * only what is between the markers, leaving every user line verbatim and in
 * place. It is §6's posture toward a gamelist it did not author, applied to a
 * file whose ordering is load-bearing.
 *
 * A file with no markers gets the block **appended**, not prepended: a user rule
 * that would have matched first keeps matching first, so turning this on can
 * never silently change what an existing folder already ignores.
 */

export const IGNORE_BLOCK_START = '// ROM Manager — generated block, do not edit between the markers';
export const IGNORE_BLOCK_END = '// ROM Manager — end generated block';

/**
 * Hygiene, always on (§23.8). `(?d)` lets Syncthing delete the file when it is
 * the only thing left in a directory, so an ignored leftover cannot keep an
 * empty folder alive forever.
 */
export const IGNORE_HYGIENE_LINES: readonly string[] = [
  '(?d).stversions',
  '(?d)*.sync-conflict-*',
  '(?d)~syncthing~*.tmp',
  '(?d).syncthing.*.tmp',
  '(?d)Thumbs.db',
  '(?d)desktop.ini',
  '(?d).DS_Store',
];

/**
 * muOS's standalone-emulator save trees, which ride along under the same
 * `save/` parent (§23.4) and have nothing to do with RetroArch.
 */
export const MUOS_FOREIGN_SAVE_DIRECTORIES: readonly string[] = ['pico8', 'drastic-legacy'];

export interface IgnoreOptions {
  /** §23.7's opt-out, compiled to one line. Default true — states do sync. */
  readonly syncSavestates?: boolean;
  /**
   * The pattern that excludes savestates, when it is not the default `/state`.
   *
   * `.stignore` patterns are relative to the **Syncthing folder root**, so a
   * literal `/state` only means anything for the layout this app creates. Under
   * an adopted layout the states live wherever the user's own setup put them,
   * and `/state` silently matched nothing — the opt-out was a switch that did
   * not do anything. {@link savestateIgnorePattern} derives the right one.
   */
  readonly savestatePattern?: string;
  /** Leave the handheld's non-RetroArch saves alone. */
  readonly excludeForeignSaves?: boolean;
  /** Extra lines the user asked for, e.g. one system only. */
  readonly extra?: readonly string[];
}

/**
 * The `.stignore` pattern that excludes `stateDir`, given the Syncthing folder
 * it sits in — or `undefined` when the two are unrelated.
 *
 * `undefined` is a real answer and the caller must not paper over it: if the
 * savestates are not inside the synced folder, no line in *this* folder's
 * `.stignore` can exclude them, and writing one anyway is how the opt-out came
 * to look like it worked.
 */
export function savestateIgnorePattern(
  folderPath: string,
  stateDir: string,
): string | undefined {
  const root = normalisePath(folderPath);
  const state = normalisePath(stateDir);
  if (root === '' || state === '') {
    return undefined;
  }
  if (state.toLowerCase() === root.toLowerCase()) {
    // The states *are* the folder: excluding them excludes everything, which is
    // not an opt-out, it is switching the whole sync off.
    return undefined;
  }
  if (!state.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return undefined;
  }
  return `/${state.slice(root.length + 1)}`;
}

/** Trims, forward-slashes and drops a trailing separator — comparison shape only. */
function normalisePath(value: string): string {
  const path = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/** The generated block's lines, markers included. */
export function renderIgnoreBlock(options: IgnoreOptions = {}): string[] {
  const lines = [IGNORE_BLOCK_START, ...IGNORE_HYGIENE_LINES];
  if (options.syncSavestates === false) {
    // Rooted, so it is the top-level `state/` folder and not a game whose name
    // happens to contain the word. `/state` is only the *default* — the app's
    // own layout — and the caller supplies the real one for an adopted folder.
    lines.push(options.savestatePattern ?? `/${SAVE_STATE_DIRECTORY}`);
  }
  if (options.excludeForeignSaves === true) {
    lines.push(...MUOS_FOREIGN_SAVE_DIRECTORIES.map((directory) => `/${directory}`));
  }
  for (const line of options.extra ?? []) {
    const trimmed = line.trim();
    if (trimmed !== '' && !lines.includes(trimmed)) {
      lines.push(trimmed);
    }
  }
  lines.push(IGNORE_BLOCK_END);
  return lines;
}

export interface IgnoreMerge {
  /** The whole file, as lines, ready to write. */
  readonly lines: readonly string[];
  /** True when an existing block was replaced rather than a new one appended. */
  readonly replaced: boolean;
  /** User lines kept, in their original order — the number the preview shows. */
  readonly preservedCount: number;
}

/**
 * Merges the generated block into whatever the file already holds.
 *
 * Idempotent by construction: a second run over its own output replaces the
 * block with an identical one, so nothing drifts and nothing accumulates. An
 * unterminated start marker (someone deleted the end line by hand) is treated as
 * running to the end of the file rather than swallowing the rest of it silently
 * — the user's lines below are kept and the block is rebuilt above them.
 */
export function mergeIgnoreFile(
  existing: readonly string[],
  options: IgnoreOptions = {},
): IgnoreMerge {
  const block = renderIgnoreBlock(options);
  const start = existing.findIndex((line) => line.trim() === IGNORE_BLOCK_START);
  if (start === -1) {
    const preserved = [...existing];
    // Drop one trailing blank so a second append does not grow the file.
    while (preserved.length > 0 && preserved[preserved.length - 1]!.trim() === '') {
      preserved.pop();
    }
    return {
      lines: preserved.length === 0 ? block : [...preserved, ...block],
      replaced: false,
      preservedCount: preserved.length,
    };
  }

  const endOffset = existing
    .slice(start + 1)
    .findIndex((line) => line.trim() === IGNORE_BLOCK_END);
  const end = endOffset === -1 ? existing.length - 1 : start + 1 + endOffset;
  const before = existing.slice(0, start);
  const after = existing.slice(end + 1);
  return {
    lines: [...before, ...block, ...after],
    replaced: true,
    preservedCount: before.length + after.length,
  };
}

/** Splits a file's text into lines, tolerating either line ending. */
export function ignoreLinesOf(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n');
}

/** Joins lines back into a file, always newline-terminated. */
export function ignoreTextOf(lines: readonly string[]): string {
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

export interface IgnoreImpact {
  readonly savestatesExcluded: boolean;
  readonly foreignSavesExcluded: boolean;
  /** The sentence the preview shows. */
  readonly summary: string;
}

/**
 * What turning these options on actually does, in the user's words — including
 * the part everybody assumes wrongly: ignoring a file **does not delete it on
 * the other device**. It only stops this one syncing it.
 */
export function describeIgnoreImpact(options: IgnoreOptions = {}): IgnoreImpact {
  const savestatesExcluded = options.syncSavestates === false;
  const foreignSavesExcluded = options.excludeForeignSaves === true;
  const parts: string[] = [];
  if (savestatesExcluded) {
    parts.push('savestates will not sync');
  }
  if (foreignSavesExcluded) {
    parts.push("the handheld's other emulators' saves will be left alone");
  }
  const what =
    parts.length === 0
      ? "Save files and savestates will sync; Syncthing's own leftovers will not"
      : `${parts.join(', and ')}`;
  return {
    savestatesExcluded,
    foreignSavesExcluded,
    summary: `${what}. Ignoring does not delete anything that is already on the other device.`,
  };
}
