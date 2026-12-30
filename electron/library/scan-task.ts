import type { IpcError } from '../../src/shared/ipc/errors';
import type {
  LibraryScanOutcome,
  LibraryScanPayload,
  LibraryScanResult,
} from '../../src/shared/ipc/tasks';
import { describeChanges, emptySummary, summariseDiff } from '../../src/shared/library/diff';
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

    const gamelistLocation = (await settings.read()).gamelistLocation;
    // Opened before the first read, so a game patched while the walk is under
    // way — a scrape, an edit, an import — keeps its patch at commit (M4).
    const window = store.beginScan(rootPath);
    let committed: Awaited<ReturnType<IndexStore['commitScan']>>;
    let scan: Awaited<ReturnType<typeof scanLibrary>>;
    try {
      scan = await scanLibrary(fs, {
        rootPath,
        ...(scope === undefined ? {} : { systems: scope }),
        // Read per scan rather than captured once: the user can point the app at
        // a different gamelist folder without restarting it (task 4.5).
        gamelistLocation,
        signal: context.signal,
        onProgress: (progress) => context.report(progress),
      });

      // Cancellation between the scan and the write would persist a half-scoped
      // index, so the last check happens as late as possible.
      context.throwIfCancelled();

      // Merged onto the index as it is *now*, not onto `previous` — the snapshot
      // this scan began with. A BIOS scan runs alongside the first scan of every
      // launch and patches the index while this one walks the tree; building on
      // the stale snapshot dropped its results and produced a diff based on a
      // revision nobody held. See `IndexStore.commitScan`.
      const scanned = scan;
      committed = await store.commitScan(
        rootPath,
        (base) =>
          mergeScan(rebuild ? undefined : base, scanned, {
            revision: store.nextRevision(scanned.scannedAt),
            ...(scope === undefined ? {} : { scope }),
            patchedDuringScan: { keys: window.keys, index: base },
          }),
        { durationMs: scanned.durationMs, appVersion: appVersion() },
      );
    } finally {
      store.endScan(window);
    }
    const next = committed.index;
    // A rebuild deliberately throws the old index away, so it reports the new
    // one whole rather than as a delta from something the user asked to discard.
    const diff = rebuild ? undefined : committed.diff;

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
 * A renderer that holds no index at all gets the whole one; anything else gets
 * the diff.
 *
 * This used to also require `baseRevision` — the revision the renderer reported
 * when it *asked* for the scan — to equal the diff's base. Those two are
 * separated by the whole duration of the scan, during which the app patches its
 * own index and the renderer follows along over `library:patched`. So they
 * disagreed routinely, the whole index was sent every launch, and the diff path
 * was dead code in practice.
 *
 * The check was in the wrong process. Whether a diff applies depends on what
 * the renderer holds *at the moment it applies it*, which only the renderer
 * knows — and it already checks, in `applyDiff`, and asks for a full reload
 * when the answer is no. That is the guard; this is only the optimistic choice
 * in front of it, and with `commitScan` basing the diff on the live index it is
 * now usually right.
 */
function patchOrWhole(
  next: LibraryIndex,
  diff: LibraryDiff | undefined,
  baseRevision: string | undefined,
): { index: LibraryIndex } | { diff: LibraryDiff } {
  return diff !== undefined && baseRevision !== undefined ? { diff } : { index: next };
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
