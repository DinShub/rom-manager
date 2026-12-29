import path from 'node:path';

import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryFs } from '../../src/shared/library/fs';
import { resolveLibraryLayout } from '../../src/shared/library/layout';
import type { LibraryRoot } from '../../src/shared/library/model';

/**
 * Validating and preparing a library root (task 2.1, §5.3 step 2).
 *
 * `Roms/` is the one thing that must already exist — it is what makes a folder
 * a library rather than an arbitrary directory, and creating it would let the
 * user "open" their Downloads folder and see an empty app with no explanation.
 * `Data/` and `gamelists/` are ours to create — or their `ES-DE/` counterparts
 * when the folder is an ES-DE export.
 */
export async function openLibraryRoot(fs: LibraryFs, requestedPath: string): Promise<LibraryRoot> {
  const rootPath = path.resolve(requestedPath.trim());
  const layout = await resolveLibraryLayout(fs, rootPath);

  const root = await fs.stat(rootPath);
  if (root === undefined) {
    throw notALibrary(`${rootPath} does not exist.`);
  }
  if (root.kind !== 'directory') {
    throw notALibrary(`${rootPath} is not a folder.`);
  }

  const roms = await fs.stat(layout.romsPath);
  if (roms === undefined || roms.kind !== 'directory') {
    throw notALibrary(
      `${rootPath} has no "Roms" folder, so it is not a ROM library. ` +
        'Choose the folder that contains Roms.',
    );
  }

  const createdDirectories: string[] = [];
  for (const directory of [layout.dataPath, layout.gamelistsPath]) {
    if ((await fs.stat(directory)) === undefined) {
      await fs.ensureDirectory(directory);
      createdDirectories.push(directory);
    }
  }

  return {
    path: rootPath,
    romsPath: layout.romsPath,
    dataPath: layout.dataPath,
    gamelistsPath: layout.gamelistsPath,
    createdDirectories,
  };
}

function notALibrary(message: string): IpcError {
  return { code: 'invalid-request', message };
}
