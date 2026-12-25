'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Bridge for the bottom-right reply popup window only.
contextBridge.exposeInMainWorld('popup', {
  open: (id) => ipcRenderer.send('popup:open', id),
  close: (id) => ipcRenderer.send('popup:close', id),
});
