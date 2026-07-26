import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { IpcRendererEvent } from 'electron';

import { IPC_CHANNELS, IPC_EVENT_CHANNELS } from '../src/shared/ipc/contract';
import type { IpcEventPayload } from '../src/shared/ipc/contract';
import { BRIDGE_KEY, BRIDGE_VERSION } from '../src/shared/ipc/api';
import type { RomManagerApi } from '../src/shared/ipc/api';
import { ipcFail } from '../src/shared/ipc/errors';

/**
 * The whole renderer-visible surface. `ipcRenderer` itself is never exposed and
 * only channels declared in the contract can be reached, so a compromised
 * renderer cannot invent a channel or reach Node APIs.
 */

const allowedChannels = new Set<string>(IPC_CHANNELS);
const allowedEventChannels = new Set<string>(IPC_EVENT_CHANNELS);

const api: RomManagerApi = {
  bridgeVersion: BRIDGE_VERSION,

  invoke: async (channel, request) => {
    if (!allowedChannels.has(channel)) {
      return ipcFail({ code: 'unsupported', message: `Unknown IPC channel: ${channel}` });
    }
    return ipcRenderer.invoke(channel, request);
  },

  on: (channel, listener) => {
    if (!allowedEventChannels.has(channel)) {
      return () => undefined;
    }
    const wrapped = (_event: IpcRendererEvent, payload: unknown): void => {
      listener(payload as IpcEventPayload<typeof channel>);
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.off(channel, wrapped);
    };
  },

  pathForFile: (file) => {
    try {
      const filePath = webUtils.getPathForFile(file);
      return filePath === '' ? undefined : filePath;
    } catch {
      return undefined;
    }
  },
};

contextBridge.exposeInMainWorld(BRIDGE_KEY, api);
