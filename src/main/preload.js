'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  parse: (source, filePath) => ipcRenderer.invoke('parse', source, filePath),
  openFile: () => ipcRenderer.invoke('open-file'),
  saveFile: (filePath, content) => ipcRenderer.invoke('save-file', filePath, content),
  exportDiagram: (format, source, filePath, viewKey) =>
    ipcRenderer.invoke('export', format, source, filePath, viewKey),
  saveBinary: (defaultName, base64) => ipcRenderer.invoke('save-binary', defaultName, base64),
  loadExample: (name) => ipcRenderer.invoke('load-example', name),
  onMenu: (callback) => ipcRenderer.on('menu', (_event, action) => callback(action)),
});
