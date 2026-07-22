import { app, BrowserWindow, ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';

import type {
  AppErrorNotice,
  IpcChannel,
  IpcEventChannel,
  IpcEventPayload,
  IpcRequest,
  IpcResponse,
} from '../src/shared/ipc/contract';
import { ipcFail, ipcOk, toIpcError } from '../src/shared/ipc/errors';
import type { IpcError, IpcResult } from '../src/shared/ipc/errors';
import { isTaskKind } from '../src/shared/ipc/tasks';
import { isLogLevel } from '../src/shared/logging/log-level';
import type { TaskManager } from '../src/shared/tasks/task-manager';
import type { Logger } from './logger';

/** Typed `ipcMain.handle` — the handler signature is derived from the contract. */
function handle<C extends IpcChannel>(
  logger: Logger,
  channel: C,
  handler: (
    request: IpcRequest<C>,
    event: IpcMainInvokeEvent,
  ) => Promise<IpcResponse<C>> | IpcResponse<C>,
): void {
  ipcMain.handle(
    channel,
    async (event, request: IpcRequest<C>): Promise<IpcResult<IpcResponse<C>>> => {
      try {
        return ipcOk(await handler(request, event));
      } catch (cause) {
        const error = toIpcError(cause);
        // `cancelled` is a normal outcome, not a defect.
        logger.log(error.code === 'cancelled' ? 'debug' : 'error', `${channel} failed`, {
          error,
          request,
        });
        return ipcFail(error);
      }
    },
  );
}

function invalidRequest(message: string): IpcError {
  return { code: 'invalid-request', message };
}

/** Sends a push-channel payload to every open window. */
export function broadcast<C extends IpcEventChannel>(
  channel: C,
  payload: IpcEventPayload<C>,
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
  }
}

export function notifyError(notice: AppErrorNotice): void {
  broadcast('app:error', notice);
}

export interface IpcDependencies {
  readonly logger: Logger;
  readonly tasks: TaskManager;
}

export function registerIpcHandlers({ logger, tasks }: IpcDependencies): void {
  const rendererLog = logger.child('renderer');

  handle(logger, 'app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electronVersion: process.versions.electron ?? 'unknown',
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    userDataPath: app.getPath('userData'),
    logFilePath: logger.filePath,
  }));

  handle(logger, 'task:start', (request) => {
    if (request === null || typeof request !== 'object' || !isTaskKind(request.kind)) {
      throw invalidRequest('task:start requires a known task kind.');
    }
    const taskHandle = tasks.start(request);
    logger.debug('Task started', taskHandle);
    return taskHandle;
  });

  handle(logger, 'task:cancel', (request) => {
    if (request === null || typeof request !== 'object' || typeof request.taskId !== 'string') {
      throw invalidRequest('task:cancel requires a taskId.');
    }
    return { cancelled: tasks.cancel(request.taskId) };
  });

  handle(logger, 'task:list', () => tasks.list());

  handle(logger, 'log:write', (request) => {
    if (request === null || typeof request !== 'object' || typeof request.message !== 'string') {
      throw invalidRequest('log:write requires a message.');
    }
    rendererLog.log(
      isLogLevel(request.level) ? request.level : 'info',
      request.message,
      request.context,
    );
  });
}
