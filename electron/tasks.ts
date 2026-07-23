import { setTimeout as delay } from 'node:timers/promises';

import type { LibraryFs } from '../src/shared/library/fs';
import { TaskManager } from '../src/shared/tasks/task-manager';
import type { TaskContext } from '../src/shared/tasks/task-manager';
import { broadcast, notifyError } from './ipc';
import { createExportRunner } from './library/export-task';
import type { IndexStore } from './library/index-store';
import { createScanRunner } from './library/scan-task';
import type { Logger } from './logger';
import type { SettingsStore } from './settings-store';

/**
 * Owns every long-running job in the main process. Feature phases register
 * their runners here (scan, hash, scrape, export); `diagnostics:selftest`
 * exercises the start → progress → cancel path end to end.
 */
export function createTaskManager(
  logger: Logger,
  fs: LibraryFs,
  indexes: IndexStore,
  settings: SettingsStore,
  appVersion: () => string,
): TaskManager {
  const taskLog = logger.child('task');

  const manager = new TaskManager({
    emit: (event) => {
      if (event.type !== 'progress') {
        taskLog.debug(`Task ${event.type}`, event);
      }
      broadcast('task:event', event);
    },
    onFailure: (handle, error) => {
      taskLog.error(`Task ${handle.kind} failed`, { handle, error });
      notifyError({ error, source: `task:${handle.kind}`, fatal: false });
    },
  });

  manager.register('diagnostics:selftest', selfTest);
  manager.register('library:scan', createScanRunner(fs, logger, indexes, settings, appVersion));
  manager.register('library:export', createExportRunner(fs, logger, indexes, settings));
  return manager;
}

interface SelfTestPayload {
  readonly steps?: number;
  readonly stepMs?: number;
  /** Forces a failure, so the renderer's error path can be exercised. */
  readonly fail?: boolean;
}

async function selfTest(context: TaskContext): Promise<{ steps: number }> {
  const payload = (context.payload ?? {}) as SelfTestPayload;
  const steps = clamp(payload.steps ?? 5, 1, 100);
  const stepMs = clamp(payload.stepMs ?? 100, 0, 5_000);

  for (let step = 1; step <= steps; step++) {
    // Passing the signal makes cancellation immediate rather than step-granular.
    await delay(stepMs, undefined, { signal: context.signal });
    context.throwIfCancelled();
    if (payload.fail === true && step === steps) {
      throw new Error('Self-test failed on request.');
    }
    context.report({ completed: step, total: steps, message: `Step ${step} of ${steps}` });
  }
  return { steps };
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(value, min), max) : min;
}
