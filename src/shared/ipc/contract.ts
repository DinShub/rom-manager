import type { IpcError } from './errors';
import type { TaskEvent, TaskHandle, TaskStartRequest } from './tasks';

/**
 * The complete main↔renderer surface. Both processes import this file, so a
 * channel cannot be added, renamed, or reshaped on one side only.
 */

export interface AppInfo {
  readonly name: string;
  readonly version: string;
  readonly electronVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly packaged: boolean;
  /** Absolute path of the Electron `userData` directory. */
  readonly userDataPath: string;
  /** Absolute path of the main-process log file. */
  readonly logFilePath: string;
}

/** Renderer → main, request/response. */
export interface IpcContract {
  'app:info': { request: void; response: AppInfo };
  'task:start': { request: TaskStartRequest; response: TaskHandle };
  'task:cancel': { request: { taskId: string }; response: { cancelled: boolean } };
  'task:list': { request: void; response: readonly TaskHandle[] };
  'log:write': {
    request: { level: RendererLogLevel; message: string; context?: unknown };
    response: void;
  };
}

export type RendererLogLevel = 'error' | 'warn' | 'info' | 'debug';

export type IpcChannel = keyof IpcContract;

export type IpcRequest<C extends IpcChannel> = IpcContract[C]['request'];
export type IpcResponse<C extends IpcChannel> = IpcContract[C]['response'];

export const IPC_CHANNELS = [
  'app:info',
  'task:start',
  'task:cancel',
  'task:list',
  'log:write',
] as const satisfies readonly IpcChannel[];

/** A main-process failure the user must be told about (surfaced as a toast). */
export interface AppErrorNotice {
  readonly error: IpcError;
  /** Where it came from, e.g. `uncaughtException`, `task:diagnostics:selftest`. */
  readonly source: string;
  /** True when the main process is no longer in a trustworthy state. */
  readonly fatal: boolean;
}

/** Main → renderer, push-only. */
export interface IpcEventContract {
  'task:event': TaskEvent;
  'app:error': AppErrorNotice;
}

export type IpcEventChannel = keyof IpcEventContract;

export type IpcEventPayload<C extends IpcEventChannel> = IpcEventContract[C];

export const IPC_EVENT_CHANNELS = [
  'task:event',
  'app:error',
] as const satisfies readonly IpcEventChannel[];

/**
 * Compile-time guarantee that the arrays above list *every* contract channel —
 * a channel the preload allow-list forgot would be unreachable at runtime.
 */
type MissingChannels = Exclude<IpcChannel, (typeof IPC_CHANNELS)[number]>;
type MissingEventChannels = Exclude<IpcEventChannel, (typeof IPC_EVENT_CHANNELS)[number]>;

export type ChannelListsAreComplete = [MissingChannels, MissingEventChannels] extends [never, never]
  ? true
  : never;

export const CHANNEL_LISTS_ARE_COMPLETE: ChannelListsAreComplete = true;

export function isIpcChannel(value: unknown): value is IpcChannel {
  return typeof value === 'string' && (IPC_CHANNELS as readonly string[]).includes(value);
}
