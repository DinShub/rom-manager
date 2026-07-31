import type { IpcError } from '../../src/shared/ipc/errors';
import type {
  LibraryPrepareLaunchPayload,
  LibraryPrepareLaunchResult,
} from '../../src/shared/ipc/tasks';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import type { LaunchStore } from './launch-store';

/**
 * The `library:prepare-launch` task (§11.5, tasks 13.3–13.4, 13.10).
 *
 * A thin runner over `LaunchStore.prepare`: it hands the store the task's signal
 * and progress sink so downloading and extracting RetroArch and its cores are
 * cancellable and report progress, exactly like the scan and export tasks. Used
 * both to prepare one system just before a first launch and to pre-download every
 * present system's core in the "Prepare launching" batch (§11.5).
 */
export function createPrepareLaunchRunner(launch: LaunchStore): TaskRunner {
  return async (context: TaskContext): Promise<LibraryPrepareLaunchResult> => {
    const payload = context.payload as Partial<LibraryPrepareLaunchPayload> | undefined;
    const rootPath = payload?.rootPath;
    const systems = payload?.systems;
    if (typeof rootPath !== 'string' || rootPath.trim() === '' || !Array.isArray(systems)) {
      throw invalid('library:prepare-launch needs a rootPath and a list of systems.');
    }
    // An explicit core list is the §21.4 picker's; anything malformed in it is
    // dropped rather than trusted, since it arrived over IPC (task 21.8).
    const cores = Array.isArray(payload?.cores)
      ? payload.cores.filter(
          (choice): choice is { system: string; core: string; replace?: boolean } =>
            choice !== null &&
            typeof choice === 'object' &&
            typeof (choice as { system?: unknown }).system === 'string' &&
            typeof (choice as { core?: unknown }).core === 'string',
        )
      : [];
    return launch.prepare(
      {
        rootPath,
        systems: systems.filter((system): system is string => typeof system === 'string'),
        ...(cores.length === 0 ? {} : { cores }),
        // §22.3: only ever true because the user pressed *Install as
        // administrator*; nothing infers it from a failed write.
        ...(payload?.elevate === true ? { elevate: true } : {}),
      },
      {
        signal: context.signal,
        onProgress: (progress) => context.report(progress),
      },
    );
  };
}

function invalid(message: string): IpcError {
  return { code: 'invalid-request', message };
}
