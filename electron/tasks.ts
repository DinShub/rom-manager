import { setTimeout as delay } from 'node:timers/promises';

import { isTerminalTaskEvent } from '../src/shared/ipc/tasks';
import type { LibraryDiff } from '../src/shared/library/diff';
import type { LibraryFs } from '../src/shared/library/fs';
import { TaskManager } from '../src/shared/tasks/task-manager';
import type { TaskContext } from '../src/shared/tasks/task-manager';
import { broadcast, notifyError } from './ipc';
import { createBiosScanRunner } from './bios/bios-scan-task';
import type { BiosStore } from './bios/bios-store';
import { createPrepareLaunchRunner } from './launch/launch-task';
import type { LaunchStore } from './launch/launch-store';
import { createExportRunner } from './library/export-task';
import { createImportRunner } from './library/import-task';
import type { ImportStore } from './library/import-store';
import type { IndexStore } from './library/index-store';
import { createScanRunner } from './library/scan-task';
import type { Logger } from './logger';
import type { CredentialsStore } from './scrape/credentials-store';
import { createHashRunner } from './scrape/hash-task';
import { createScrapeRunner } from './scrape/scrape-task';
import type { ScreenScraperClient } from './scrape/screenscraper-client';
import type { ScrapeStore } from './scrape/scrape-store';
import type { SettingsStore } from './settings-store';

export interface TaskManagerDeps {
  readonly logger: Logger;
  readonly fs: LibraryFs;
  readonly indexes: IndexStore;
  readonly settings: SettingsStore;
  readonly appVersion: () => string;
  /** Broadcasts an index patch a task made (hash, scrape) to the renderer. */
  readonly onPatched: (rootPath: string, diff: LibraryDiff) => void;
  readonly bios: BiosStore;
  readonly imports: ImportStore;
  readonly launch: LaunchStore;
  readonly scrape: {
    readonly credentials: CredentialsStore;
    readonly client: ScreenScraperClient;
    readonly store: ScrapeStore;
  };
}

/**
 * Owns every long-running job in the main process. Feature phases register
 * their runners here (scan, hash, scrape, export); `diagnostics:selftest`
 * exercises the start → progress → cancel path end to end.
 */
export function createTaskManager(deps: TaskManagerDeps): TaskManager {
  const { logger, fs, indexes, settings, appVersion, onPatched, bios, imports, launch, scrape } =
    deps;
  const taskLog = logger.child('task');

  const manager = new TaskManager({
    emit: (event) => {
      if (event.type !== 'progress') {
        taskLog.debug(`Task ${event.type}`, event);
      }
      broadcast('task:event', event);
      // The index's disk write is debounced (see `IndexStore.patch`), so a task
      // that reports itself finished could otherwise leave its own changes in
      // memory only. Here rather than in each runner: it applies to every task
      // that patches, including the ones that fail or are cancelled part-way,
      // which are exactly the ones whose partial work should still be kept.
      if (isTerminalTaskEvent(event)) {
        void indexes.flush();
      }
    },
    onFailure: (handle, error) => {
      taskLog.error(`Task ${handle.kind} failed`, { handle, error });
      notifyError({ error, source: `task:${handle.kind}`, fatal: false });
    },
  });

  manager.register('diagnostics:selftest', selfTest);
  manager.register('library:scan', createScanRunner(fs, logger, indexes, settings, appVersion));
  manager.register('library:scan-bios', createBiosScanRunner(bios));
  manager.register('library:prepare-launch', createPrepareLaunchRunner(launch));
  manager.register('library:export', createExportRunner(fs, logger, indexes, settings));
  manager.register('library:import', createImportRunner(imports));
  manager.register('library:hash', createHashRunner(logger, indexes, onPatched));
  manager.register(
    'library:scrape',
    createScrapeRunner({
      logger,
      credentials: scrape.credentials,
      client: scrape.client,
      scrapeStore: scrape.store,
    }),
  );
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
