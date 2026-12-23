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
  onDependencyChanged: (callback) => ipcRenderer.on('dependency-changed', (_e, data) => callback(data)),
  onOpenPath: (callback) => ipcRenderer.on('open-path', (_e, filePath) => callback(filePath)),
  getRecents: () => ipcRenderer.invoke('get-recents'),
  rememberRecent: (filePath) => ipcRenderer.invoke('remember-recent', filePath),
  importRecents: (list) => ipcRenderer.invoke('import-recents', list),
  saveFile: (filePath, content) => ipcRenderer.invoke('save-file', filePath, content),
  exportDiagram: (format, source, filePath, viewKey, manualLayouts) =>
    ipcRenderer.invoke('export', format, source, filePath, viewKey, manualLayouts),
  saveBinary: (defaultName, base64) => ipcRenderer.invoke('save-binary', defaultName, base64),
  exportProblemsCsv: (items, file) => ipcRenderer.invoke('export-problems-csv', items, file),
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
