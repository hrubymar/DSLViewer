'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  parse: (source, filePath, manualLayouts, onlyViewKey, lang) => ipcRenderer.invoke('parse', source, filePath, manualLayouts, onlyViewKey, lang),
  openFile: () => ipcRenderer.invoke('open-file'),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  rescanFolder: () => ipcRenderer.invoke('rescan-folder'),
  readFolderFile: (filePath) => ipcRenderer.invoke('read-folder-file', filePath),
  watchFile: (filePath) => ipcRenderer.invoke('watch-file', filePath),
  readFilePath: (filePath) => ipcRenderer.invoke('read-file-path', filePath),
  onFileChanged: (callback) => ipcRenderer.on('file-changed', (_e, data) => callback(data)),
  saveFile: (filePath, content) => ipcRenderer.invoke('save-file', filePath, content),
  exportDiagram: (format, source, filePath, viewKey) =>
    ipcRenderer.invoke('export', format, source, filePath, viewKey),
  saveBinary: (defaultName, base64) => ipcRenderer.invoke('save-binary', defaultName, base64),
  loadExample: (name) => ipcRenderer.invoke('load-example', name),
  getPathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  openDropped: (filePath) => ipcRenderer.invoke('open-dropped', filePath),
  onMenu: (callback) => ipcRenderer.on('menu', (_event, action) => callback(action)),
  appVersion: () => ipcRenderer.invoke('app-version'),
  setLanguage: (lang) => ipcRenderer.invoke('set-language', lang),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (_event, status) => callback(status)),
  onUpdateProgress: (callback) => ipcRenderer.on('update-progress', (_event, percent) => callback(percent)),
});
