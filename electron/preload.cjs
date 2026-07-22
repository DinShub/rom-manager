const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('emulationApi', {
  platform: process.platform,
});
