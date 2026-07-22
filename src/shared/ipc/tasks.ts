import type { IpcError } from './errors';

/**
 * Long-running work (scan, hash, scrape, export) never blocks an IPC call.
 * The renderer starts a task, receives streamed events, and may cancel it.
 */

/** Task kinds grow as features land; `diagnostics:selftest` exercises the plumbing. */
export const TASK_KINDS = ['diagnostics:selftest'] as const;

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
