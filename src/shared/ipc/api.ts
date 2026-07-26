import type {
  IpcChannel,
  IpcEventChannel,
  IpcEventPayload,
  IpcRequest,
  IpcResponse,
} from './contract';
import type { IpcResult } from './errors';

/**
 * The only object the preload bridge puts on `window`. It exposes the contract
 * and nothing else — no `ipcRenderer`, no `fs`, no `require`.
 */
export interface RomManagerApi {
  /** Bumped whenever the exposed surface changes shape. */
  readonly bridgeVersion: number;
  invoke<C extends IpcChannel>(
    channel: C,
    request: IpcRequest<C>,
  ): Promise<IpcResult<IpcResponse<C>>>;
  /** Subscribes to a push channel; returns an unsubscribe function. */
  on<C extends IpcEventChannel>(
    channel: C,
    listener: (payload: IpcEventPayload<C>) => void,
  ): () => void;
  /**
   * The absolute path of a dropped/selected `File`, for drag-and-drop import
   * (§8.5.1, task 14.7). Uses Electron `webUtils.getPathForFile`, the only way
   * to recover a path under `contextIsolation`; `undefined` if unavailable.
   */
  pathForFile(file: File): string | undefined;
}

export const BRIDGE_VERSION = 2;

/** Property name of the bridge on `window`. */
export const BRIDGE_KEY = 'romManager';

declare global {
  interface Window {
    readonly romManager?: RomManagerApi;
  }
}

export function getRomManagerApi(target: Window = window): RomManagerApi | undefined {
  return target.romManager;
}
