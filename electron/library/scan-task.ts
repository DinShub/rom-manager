import type { IpcError } from '../../src/shared/ipc/errors';
import type {
  LibraryScanOutcome,
  LibraryScanPayload,
  LibraryScanResult,
} from '../../src/shared/ipc/tasks';
import {
  describeChanges,
  diffIndexes,
  emptySummary,
  summariseDiff,
} from '../../src/shared/library/diff';
import type { LibraryDiff } from '../../src/shared/library/diff';
import type { LibraryFs } from '../../src/shared/library/fs';
import { mergeScan } from '../../src/shared/library/library-index';
import type { LibraryIndex } from '../../src/shared/library/library-index';
import { scanLibrary } from '../../src/shared/library/scanner';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';
import type { IndexStore } from './index-store';

/**
 * The `library:scan` task (tasks 2.9, 3.4–3.9) — every way the index is ever
 * rebuilt, in one place:
 *
 * | Payload                          | Behaviour                                |
 * | -------------------------------- | ---------------------------------------- |
 * | no index yet                     | first scan (§5.3)                        |
 * | `mode: 'incremental'` (default)  | rescan, reusing what has not changed     |
 * | `mode: 'rebuild'`                | ignore the index and recompute (§5.5)    |
 * | `systems: ['gba']`               | rescan one system, leaving the rest be   |
 *
 * The result carries a diff when the renderer's index matches the one the scan
 * started from, and the whole index when it does not — so the common case
 * (nothing changed) costs a few hundred bytes over IPC instead of megabytes.
 */
export function createScanRunner(
  fs: LibraryFs,
  logger: Logger,
  store: IndexStore,
  settings: SettingsStore,
  appVersion: () => string,
): TaskRunner {
  const scanLog = logger.child('scan');

  return async (context: TaskContext): Promise<LibraryScanResult> => {
    const payload = context.payload as Partial<LibraryScanPayload> | undefined;
    const rootPath = payload?.rootPath;
    if (typeof rootPath !== 'string' || rootPath.trim() === '') {
      const error: IpcError = {
        code: 'invalid-request',
        message: 'library:scan needs the library root path.',
      };
      throw error;
    }

    const rebuild = payload?.mode === 'rebuild';
    const previous = rebuild ? undefined : await store.load(rootPath);
    // A scoped scan can only produce a partial picture, so it is only safe on
    // top of an existing index. Without one it is promoted to a full scan.
    const scope = previous === undefined ? undefined : normaliseScope(payload?.systems);

    const scan = await scanLibrary(fs, {
      rootPath,
      ...(scope === undefined ? {} : { systems: scope }),
      // Read per scan rather than captured once: the user can point the app at
      // a different gamelist folder without restarting it (task 4.5).
      gamelistLocation: (await settings.read()).gamelistLocation,
      signal: context.signal,
      onProgress: (progress) => context.report(progress),
    });

    const next = mergeScan(previous, scan, {
      revision: store.nextRevision(scan.scannedAt),
      ...(scope === undefined ? {} : { scope }),
    });
    const diff = previous === undefined ? undefined : diffIndexes(previous, next);

    // Cancellation between the scan and the write would persist a half-scoped
    // index, so the last check happens as late as possible.
    context.throwIfCancelled();
    await store.save(next, { durationMs: scan.durationMs, appVersion: appVersion() });

    const outcome = resolveOutcome(previous, rebuild, scope);
    const summary = diff === undefined ? emptySummary() : summariseDiff(diff);

    scanLog.info(`Scan finished (${outcome})`, {
      rootPath,
      revision: next.revision,
      systems: next.systems.length,
      games: next.gameCount,
      ...(scope === undefined ? {} : { scope }),
      changes: describeChanges(summary),
      durationMs: scan.durationMs,
    });
    for (const warning of scan.warnings) {
      scanLog.warn(`Scan warning (${warning.code})`, warning);
    }

    return {
      outcome,
      rootPath,
      revision: next.revision,
      scannedAt: next.scannedAt,
      durationMs: scan.durationMs,
      summary,
      ...patchOrWhole(next, diff, payload?.baseRevision),
    };
  };
}

/**
 * A diff is only safe to send when the renderer holds exactly the index it was
 * computed against. Anything else — a first run, a reopened root, a renderer
 * that reloaded — gets the whole index.
 */
function patchOrWhole(
  next: LibraryIndex,
  diff: LibraryDiff | undefined,
  baseRevision: string | undefined,
): { index: LibraryIndex } | { diff: LibraryDiff } {
  return diff !== undefined && baseRevision === diff.baseRevision ? { diff } : { index: next };
}

function resolveOutcome(
  previous: LibraryIndex | undefined,
  rebuild: boolean,
  scope: readonly string[] | undefined,
): LibraryScanOutcome {
  if (previous === undefined) {
    return rebuild ? 'rebuild' : 'first-scan';
  }
  return scope === undefined ? 'incremental' : 'system';
}

function normaliseScope(systems: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(systems)) {
    return undefined;
  }
  const keys = systems.filter((key): key is string => typeof key === 'string' && key.trim() !== '');
  return keys.length === 0 ? undefined : keys;
}
