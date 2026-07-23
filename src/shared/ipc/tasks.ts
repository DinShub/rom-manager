import type { IpcError } from './errors';
import type { LibraryChangeSummary, LibraryDiff } from '../library/diff';
import type { ExportScope, ExportTarget } from '../library/export-plan';
import type { LibraryIndex } from '../library/library-index';

/**
 * Long-running work (scan, hash, scrape, export) never blocks an IPC call.
 * The renderer starts a task, receives streamed events, and may cancel it.
 */

/** Task kinds grow as features land; `diagnostics:selftest` exercises the plumbing. */
export const TASK_KINDS = ['diagnostics:selftest', 'library:scan', 'library:export'] as const;

/**
 * `incremental` reuses the persisted index (§5.5) and degrades to a first scan
 * when there is none; `rebuild` deliberately throws it away and recomputes
 * everything, which is the escape hatch when an index has drifted.
 */
export type LibraryScanMode = 'incremental' | 'rebuild';

/** Payload for `library:scan` — a full scan, or one scoped to systems (3.9). */
export interface LibraryScanPayload {
  readonly rootPath: string;
  readonly systems?: readonly string[];
  readonly mode?: LibraryScanMode;
  /**
   * The index revision the renderer currently holds. When it matches the one
   * the scan started from, the result carries a diff instead of the whole
   * index — a few hundred bytes rather than a few megabytes (§5.4).
   */
  readonly baseRevision?: string;
}

/** How a scan actually ran, which is not always how it was asked to run. */
export type LibraryScanOutcome = 'first-scan' | 'incremental' | 'rebuild' | 'system';

export interface LibraryScanResult {
  readonly outcome: LibraryScanOutcome;
  readonly rootPath: string;
  readonly revision: string;
  readonly scannedAt: string;
  readonly durationMs: number;
  readonly summary: LibraryChangeSummary;
  /** The whole index — sent when the renderer has no matching base to patch. */
  readonly index?: LibraryIndex;
  /** Sent instead of `index` when it has: apply this and keep the UI in place. */
  readonly diff?: LibraryDiff;
}

/**
 * Payload for `library:export` (§9). The main process resolves the scope against
 * the persisted index and plans the export itself, so only the scope, the
 * destination, and the overwrite choice cross IPC — never the (large) file list.
 */
export interface LibraryExportPayload {
  readonly rootPath: string;
  readonly scope: ExportScope;
  readonly target: ExportTarget;
  readonly overwrite: boolean;
}

/** The end-of-run summary (task 9.7): what was written, skipped, and how big. */
export interface LibraryExportResult {
  readonly target: ExportTarget;
  readonly games: number;
  readonly filesWritten: number;
  readonly filesSkipped: number;
  readonly gamelistsWritten: number;
  readonly bytesWritten: number;
}

export type TaskKind = (typeof TASK_KINDS)[number];

export type TaskStatus = 'running' | 'completed' | 'cancelled' | 'failed';

export interface TaskProgress {
  /** Units of work finished so far. */
  readonly completed: number;
  /** Total units, when known up front. */
  readonly total?: number;
  /** Short human-readable description of the current step. */
  readonly message?: string;
}

export interface TaskStartRequest {
  readonly kind: TaskKind;
  readonly payload?: unknown;
}

export interface TaskHandle {
  readonly taskId: string;
  readonly kind: TaskKind;
}

interface TaskEventBase extends TaskHandle {
  /** Monotonic per-task sequence number; lets the renderer drop stale events. */
  readonly sequence: number;
}

export interface TaskStartedEvent extends TaskEventBase {
  readonly type: 'started';
}

export interface TaskProgressEvent extends TaskEventBase {
  readonly type: 'progress';
  readonly progress: TaskProgress;
}

export interface TaskCompletedEvent extends TaskEventBase {
  readonly type: 'completed';
  readonly result: unknown;
}

export interface TaskFailedEvent extends TaskEventBase {
  readonly type: 'failed';
  readonly error: IpcError;
}

export interface TaskCancelledEvent extends TaskEventBase {
  readonly type: 'cancelled';
}

export type TaskEvent =
  TaskStartedEvent | TaskProgressEvent | TaskCompletedEvent | TaskFailedEvent | TaskCancelledEvent;

export type TerminalTaskEvent = TaskCompletedEvent | TaskFailedEvent | TaskCancelledEvent;

export function isTerminalTaskEvent(event: TaskEvent): event is TerminalTaskEvent {
  return event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled';
}

export function isTaskKind(value: unknown): value is TaskKind {
  return typeof value === 'string' && (TASK_KINDS as readonly string[]).includes(value);
}
