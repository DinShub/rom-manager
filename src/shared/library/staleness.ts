import type { FileStat, LibraryFs } from './fs';
import type { IndexedGame } from './library-index';
import { MEDIA_TYPES } from './media';
import type { MediaType } from './media';

/**
 * Consistency checks against the real filesystem (§5.6, task 3.12).
 *
 * Index entries are advisory. Between a scan and the moment the user clicks
 * something, a ROM can be deleted, a cover replaced from Explorer, or a drive
 * unplugged. Rather than trusting the index blindly or rescanning constantly,
 * anything that is about to touch a file re-stats it first and says honestly
 * what it found.
 */

export type FreshnessState = 'fresh' | 'changed' | 'missing';

export interface MediaFreshness {
  readonly type: MediaType;
  readonly path: string;
  readonly state: FreshnessState;
}

export interface GameFreshness {
  readonly system: string;
  readonly basename: string;
  readonly romPath: string;
  /** The worst of the ROM and its media — what a caller usually acts on. */
  readonly state: FreshnessState;
  readonly rom: FreshnessState;
  /** Only the media that is *not* fresh; an empty list is the normal case. */
  readonly media: readonly MediaFreshness[];
  /** True when the index no longer describes what is on disk. */
  readonly stale: boolean;
}

export interface FreshnessOptions {
  /** Skips the media sweep when only the ROM matters (a launch, a hash). */
  readonly romOnly?: boolean;
  readonly signal?: AbortSignal;
}

export async function checkGameFreshness(
  fs: LibraryFs,
  game: IndexedGame,
  options: FreshnessOptions = {},
): Promise<GameFreshness> {
  const rom = await checkFile(fs, game.romPath, {
    size: game.romSize,
    mtimeMs: game.romMtimeMs,
  });

  const media: MediaFreshness[] = [];
  if (options.romOnly !== true) {
    for (const type of MEDIA_TYPES) {
      options.signal?.throwIfAborted();
      const path = game.media[type];
      if (path === undefined) {
        continue;
      }
      // A media file's size is not indexed, so mtime alone decides — that is
      // enough to notice a cover replaced behind the app's back.
      const state = await checkFile(fs, path, { mtimeMs: game.mediaMtimeMs[type] });
      if (state !== 'fresh') {
        media.push({ type, path, state });
      }
    }
  }

  // A missing cover does not make the game missing — the ROM decides that.
  // Anything else that differs makes the entry merely out of date.
  const state: FreshnessState =
    rom === 'missing' ? 'missing' : rom === 'changed' || media.length > 0 ? 'changed' : 'fresh';

  return {
    system: game.system,
    basename: game.basename,
    romPath: game.romPath,
    state,
    rom,
    media,
    stale: state !== 'fresh',
  };
}

/** Re-stats one file against what the index recorded for it. */
export async function checkFile(
  fs: LibraryFs,
  path: string,
  expected: { size?: number; mtimeMs?: number },
): Promise<FreshnessState> {
  let stats: FileStat | undefined;
  try {
    stats = await fs.stat(path);
  } catch {
    // Unreadable is not the same as gone, but for the caller's purposes — it
    // cannot use the file — it amounts to the same answer.
    return 'missing';
  }

  if (stats === undefined || stats.kind === 'directory' || stats.kind === 'other') {
    return 'missing';
  }
  if (expected.size !== undefined && stats.size !== expected.size) {
    return 'changed';
  }
  if (expected.mtimeMs !== undefined && stats.mtimeMs !== expected.mtimeMs) {
    return 'changed';
  }
  return 'fresh';
}
