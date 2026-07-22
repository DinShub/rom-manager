import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import path from 'node:path';

import {
  LIBRARY_DATA_DIRECTORY,
  LIBRARY_GAMELISTS_DIRECTORY,
  LIBRARY_ROMS_DIRECTORY,
} from '../../src/shared/library/model';
import type { Logger } from '../logger';

/**
 * Debounced filesystem watching on the library root (§5.6, task 3.13).
 *
 * Optional by design: it only ever *suggests* a rescan, and everything still
 * works with it switched off or unsupported (a network share, a filesystem
 * without recursive watching). Copying a console set in drops thousands of
 * events in a few seconds, so they are collapsed into one notification naming
 * the systems that moved.
 */

/** Long enough to swallow a file copy, short enough to feel automatic. */
const DEBOUNCE_MS = 1_500;

/**
 * Above this many systems in one burst, naming them is not worth it — the
 * notification says "everything" instead and the renderer rescans the library.
 */
const MAX_NAMED_SYSTEMS = 8;

export interface LibraryWatcherOptions {
  readonly logger: Logger;
  /** `systems` is empty when the change is too broad to attribute (see above). */
  readonly onChange: (systems: readonly string[]) => void;
  readonly debounceMs?: number;
}

export interface LibraryWatcher {
  readonly rootPath: string;
  /** False when the platform or the folder refused to be watched. */
  readonly active: boolean;
  close(): void;
}

export function watchLibrary(rootPath: string, options: LibraryWatcherOptions): LibraryWatcher {
  const log = options.logger.child('watch');
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const watchers: FSWatcher[] = [];
  const pending = new Set<string>();

  let timer: NodeJS.Timeout | undefined;
  let overflowed = false;
  let closed = false;

  const flush = (): void => {
    timer = undefined;
    const systems = overflowed ? [] : [...pending];
    pending.clear();
    overflowed = false;
    if (!closed) {
      log.debug('Library changed on disk', {
        rootPath,
        systems: systems.length === 0 ? 'all' : systems,
      });
      options.onChange(systems);
    }
  };

  const record = (relativePath: string | null): void => {
    if (closed || (relativePath !== null && isTemporary(relativePath))) {
      return;
    }
    // The first segment under `Roms/`, `Data/` or `gamelists/` is the system.
    const [system] = (relativePath ?? '').split(path.sep);
    if (system === undefined || system === '') {
      // An unattributable event (a rename at the top level, a null name).
      overflowed = true;
    } else {
      pending.add(system);
      overflowed ||= pending.size > MAX_NAMED_SYSTEMS;
    }

    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(flush, debounceMs);
    timer.unref?.();
  };

  for (const directory of [
    LIBRARY_ROMS_DIRECTORY,
    LIBRARY_DATA_DIRECTORY,
    LIBRARY_GAMELISTS_DIRECTORY,
  ]) {
    const target = path.join(rootPath, directory);
    try {
      const watcher = watch(target, { recursive: true, persistent: false }, (_event, name) =>
        record(typeof name === 'string' ? name : null),
      );
      watcher.on('error', (cause) => {
        log.warn('Stopped watching a library folder', { target, cause: String(cause) });
        watcher.close();
      });
      watchers.push(watcher);
    } catch (cause) {
      // A missing `gamelists/` or an unwatchable share is not a failure worth
      // telling the user about — the manual Rescan button still exists.
      log.warn('Could not watch a library folder', { target, cause: String(cause) });
    }
  }

  log.info(
    watchers.length > 0 ? 'Watching the library for changes' : 'Library watching unavailable',
    {
      rootPath,
      folders: watchers.length,
    },
  );

  return {
    rootPath,
    active: watchers.length > 0,
    close: (): void => {
      closed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const watcher of watchers.splice(0)) {
        watcher.close();
      }
    },
  };
}

/** Our own atomic writes land as `.name.pid-n.tmp` siblings; ignore them. */
function isTemporary(relativePath: string): boolean {
  const name = path.basename(relativePath);
  return name.startsWith('.') && name.endsWith('.tmp');
}
