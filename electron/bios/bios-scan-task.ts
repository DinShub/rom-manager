import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryBiosScanPayload, LibraryBiosScanResult } from '../../src/shared/ipc/tasks';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import type { BiosStore } from './bios-store';

/**
 * The `library:scan-bios` task (§10.5, task 12.3).
 *
 * A thin runner over `BiosStore.scan`: it hands the store the task's signal and
 * progress sink so the folder walk and its MD5 hashing are cancellable and
 * report progress, exactly like the ROM hash task. The store patches the index's
 * `bios` section itself, so the inventory shows with no rescan (task 3.10).
 */
export function createBiosScanRunner(bios: BiosStore): TaskRunner {
  return async (context: TaskContext): Promise<LibraryBiosScanResult> => {
    const payload = context.payload as Partial<LibraryBiosScanPayload> | undefined;
    const rootPath = payload?.rootPath;
    if (typeof rootPath !== 'string' || rootPath.trim() === '') {
      throw invalid('library:scan-bios needs the library root path.');
    }

    const { biosPath, summary } = await bios.scan(
      { rootPath },
      {
        signal: context.signal,
        onProgress: (progress) => context.report(progress),
      },
    );
    return { biosPath, ...summary };
  };
}

function invalid(message: string): IpcError {
  return { code: 'invalid-request', message };
}
