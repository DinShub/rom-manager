/**
 * Turning an error written for a syscall into a sentence written for a person.
 *
 * `toIpcError` copies `cause.message` straight off the `Error`, so what reached
 * the toast was Node's own wording:
 *
 * > File system error — ENOENT: no such file or directory, open 'D:\Emulators
 * > Stuff\Roms\gba\Golden Sun (USA, Europe).gba'
 *
 * The intent to avoid that was already in the codebase — `IpcError.details`
 * carries the comment *"Never shown verbatim in the UI"* — but it was written
 * on the field that is **not** displayed, while the one that is went unfiltered.
 *
 * Two jobs, both here and both pure so they can be tested without a window:
 *
 * - **Say what happened.** A handful of errno codes account for almost
 *   everything a file manager hits, and each has a plain-English equivalent
 *   that tells the user what to *do*: a locked file is a different action from
 *   a full disk.
 * - **Shorten the path.** An absolute path to a ROM is most of a line of text
 *   and the interesting part is the end of it. The tail is what identifies the
 *   file; the drive letter and the four folders above it are noise the user
 *   already knows.
 *
 * Anything not shaped like an errno message is left alone apart from its paths
 * — the app writes its own messages for most failures, and those are already
 * sentences.
 */

/** How many trailing segments of a path are worth showing. */
const PATH_TAIL_SEGMENTS = 2;

/**
 * What each errno means, in the second person.
 *
 * `target` is the file the syscall named, already shortened. Each entry has to
 * read correctly with and without it, because not every errno message carries
 * a path.
 */
const ERRNO_SENTENCES: Record<string, (target: string | undefined) => string> = {
  ENOENT: (target) =>
    target === undefined
      ? 'That file or folder is no longer there.'
      : `${target} is no longer there.`,
  EACCES: (target) =>
    target === undefined
      ? 'Windows would not allow access to that file.'
      : `Windows would not allow access to ${target}.`,
  EPERM: (target) =>
    target === undefined
      ? 'Windows would not allow that change.'
      : `Windows would not allow that change to ${target}.`,
  EBUSY: (target) =>
    target === undefined
      ? 'That file is open in another program.'
      : `${target} is open in another program.`,
  ENOSPC: () => 'The disk is full.',
  EROFS: (target) =>
    target === undefined ? 'That disk is read-only.' : `${target} is on a read-only disk.`,
  EEXIST: (target) =>
    target === undefined ? 'That file already exists.' : `${target} already exists.`,
  ENOTEMPTY: (target) =>
    target === undefined ? 'That folder is not empty.' : `${target} is not empty.`,
  EISDIR: (target) =>
    target === undefined ? 'That is a folder, not a file.' : `${target} is a folder, not a file.`,
  ENOTDIR: (target) =>
    target === undefined ? 'That is not a folder.' : `${target} is not a folder.`,
  EXDEV: () => 'That move crosses two different drives.',
  EMFILE: () => 'Too many files are open at once. Try again in a moment.',
  ENFILE: () => 'Too many files are open at once. Try again in a moment.',
  ENOTFOUND: () => 'That server could not be found. Check your internet connection.',
  ECONNREFUSED: () => 'That server refused the connection.',
  ECONNRESET: () => 'The connection was lost part-way through.',
  ETIMEDOUT: () => 'That took too long to answer. Try again.',
};

/**
 * `D:\Emulators Stuff\Roms\gba\Golden Sun.gba` → `…\gba\Golden Sun.gba`.
 *
 * The tail is what tells one file from another; everything above it is a
 * location the user chose and does not need reading back to them. A path
 * already short enough is returned untouched, ellipsis and all.
 */
export function shortenPath(filePath: string): string {
  const separator = filePath.includes('\\') ? '\\' : '/';
  const segments = filePath.split(/[\\/]/).filter((segment) => segment !== '');
  if (segments.length <= PATH_TAIL_SEGMENTS) {
    return filePath;
  }
  return `…${separator}${segments.slice(-PATH_TAIL_SEGMENTS).join(separator)}`;
}

/**
 * A sentence for a person, from whatever an error carried.
 *
 * Returns the message unchanged when there is nothing to improve, so it is safe
 * to run over every message including the ones the app wrote itself.
 */
export function humaniseErrorMessage(message: string): string {
  const trimmed = message.trim();
  if (trimmed === '') {
    return 'Something went wrong.';
  }

  // Node's shape: `CODE: text, syscall 'path'`, sometimes `'from' -> 'to'`.
  const errno = /^([A-Z][A-Z0-9]+):\s/.exec(trimmed);
  const sentence = errno === null ? undefined : ERRNO_SENTENCES[errno[1] as string];
  if (sentence !== undefined) {
    const quoted = [...trimmed.matchAll(/'([^']+)'/g)].map((match) => match[1] as string);
    // The *last* path is the one the operation was aiming at: a rename reads
    // `'from' -> 'to'`, and where it was going is what the user is waiting on.
    const target = quoted.at(-1);
    return sentence(target === undefined ? undefined : shortenPath(target));
  }

  // Not an errno this knows — an unrecognised code, or a message the app wrote.
  // Either way the paths in it are still worth shortening, and a bare `CODE:`
  // prefix is still noise.
  const withoutCode = errno === null ? trimmed : trimmed.slice(errno[0].length);
  return shortenPathsIn(withoutCode);
}

/**
 * Shortens every absolute path in a sentence, quoted or bare.
 *
 * Quoted paths are handled first and separately, because a real ROM folder is
 * called things like `D:\Emulators Stuff\Roms` and a pattern that stopped at
 * whitespace would leave half of it on screen. Outside quotes there is no
 * delimiter to trust, so only paths without spaces are touched — an ordinary
 * word with a slash in it has to survive.
 */
export function shortenPathsIn(text: string): string {
  return text
    .replace(/'([^']+)'/g, (match, inner: string) =>
      looksAbsolute(inner) ? `'${shortenPath(inner)}'` : match,
    )
    .replace(/(?:[A-Za-z]:[\\/]|\/)(?:[^\s'"<>|?*]+[\\/])+[^\s'"<>|?*]*/g, (match) =>
      shortenPath(match),
    );
}

/** A drive-letter path, or a POSIX one with a directory in it. */
function looksAbsolute(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\/[^/]+\//.test(value);
}
