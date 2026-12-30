import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryImportPayload, LibraryImportResult } from '../../src/shared/ipc/tasks';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import { isCollisionMode, normaliseImportOverrides } from './import-store';
import type { ImportStore } from './import-store';

/**
 * The `library:import` task (§8.5, task 14.6).
 *
 * Thin, like the BIOS-scan and export runners: it validates the crossed-IPC
 * payload and hands it to {@link ImportStore.import}, which re-plans against the
 * live index and places each game — streaming per-item progress and staying
 * cancellable throughout, patching the index as games land (§8.5.5).
 */
export function createImportRunner(store: ImportStore): TaskRunner {
  return async (context: TaskContext): Promise<LibraryImportResult> => {
    const payload = context.payload as Partial<LibraryImportPayload> | undefined;
    const rootPath = payload?.rootPath;
    if (typeof rootPath !== 'string' || rootPath.trim() === '') {
      throw invalid('library:import needs the library root path.');
    }
    const paths = Array.isArray(payload?.paths)
      ? payload.paths.filter(
          (path): path is string => typeof path === 'string' && path.trim() !== '',
        )
      : [];
    if (paths.length === 0) {
      throw invalid('library:import needs at least one file or folder.');
    }

    return store.import(
      {
        rootPath,
        paths,
        overrides: normaliseImportOverrides(payload?.overrides),
        ...(isCollisionMode(payload?.defaultCollision)
          ? { defaultCollision: payload.defaultCollision }
          : {}),
      },
      { signal: context.signal, onProgress: (progress) => context.report(progress) },
    );
  };
}

function invalid(message: string): IpcError {
  return { code: 'invalid-request', message };
}
