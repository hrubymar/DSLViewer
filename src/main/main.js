'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const { spawn } = require('node:child_process');
const updater = require('./updater');
const { scanFolder, isInsideFolder } = require('./folder');
const { parseWorkspaceSource } = require('../core/load');
const { scanDslSource } = require('../core/scan');
const fs = require('node:fs');
const path = require('node:path');
const { resolveView, inspectWorkspace } = require('../core/workspace');
const { renderSvg } = require('../core/layout');
const { FORMATS } = require('../core/exporters');

let mainWindow = null;

async function summarize(workspace, manualLayouts, onlyViewKey, source, lang) {
  // A file without views still deserves a diagram: synthesize one with
  // all elements and dashed parent (containment) links.
  if (!workspace.views.length && workspace.model.elements.length) {
    workspace = { ...workspace, views: [{
      key: '__components', type: 'components-auto',
      title: 'Komponenty (automaticky)', include: ['*'], exclude: [],
      autoLayout: { direction: 'lr' },
    }] };
  }
  return {
    name: workspace.name,
    description: workspace.description,
    warnings: workspace.warnings,
    violations: inspectWorkspace(workspace, lang),
    stats: {
      elements: workspace.model.elements.length,
      relationships: workspace.model.relationships.length,
      views: workspace.views.length,
    },
    documentation: workspace.documentation || null,
    // Render only the requested view (or the first): rendering every
    // view of a large workspace on each parse froze the UI.
    model: (() => {
      const elements = workspace.model.elements.map(e => ({ id: e.id, name: e.name, type: e.type, parentId: e.parentId }));
      const relationships = workspace.model.relationships.map(r => ({
        id: r.id, sourceId: r.sourceId, destinationId: r.destinationId, description: r.description,
      }));
      // Validator found nothing (fragment / unparsable file): fall back
      // to a textual scan so the panel still shows what is in the file.
      if (!elements.length && source) {
        const scanned = scanDslSource(source);
        if (scanned.elements.length || scanned.relationships.length) {
          return { elements: scanned.elements, relationships: scanned.relationships,
            scannedViews: scanned.views, includes: scanned.includes, scanned: true };
        }
      }
      return { elements, relationships };
    })(),
    views: await Promise.all(workspace.views.map(async (view, index) => {
      let memberElements = [], memberRelationships = [];
      try {
        const resolved = resolveView(workspace, view);
        memberElements = resolved.elements.map(e => e.id);
        memberRelationships = resolved.relationships.map(r => r.id);
      } catch {}
      return {
      key: view.key,
      type: view.type,
      title: view.title,
      svg: (onlyViewKey ? view.key === onlyViewKey : index === 0)
        ? await renderSvg(workspace, view, resolveView(workspace, view), manualLayouts && manualLayouts[view.key])
        : null,
      memberElements, memberRelationships,
      };
    })),
  };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'DSLViewer',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) { event.preventDefault(); shell.openExternal(url); }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  const send = (action) => () => mainWindow && mainWindow.webContents.send('menu', action);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Soubor',
      submenu: [
        { label: 'Otevřít DSL…', accelerator: 'CmdOrCtrl+O', click: send('open') },
        { label: 'Otevřít složku…', accelerator: 'CmdOrCtrl+Shift+O', click: send('open-folder') },
        { label: 'Uložit', accelerator: 'CmdOrCtrl+S', click: send('save') },
        { label: 'Uložit jako…', accelerator: 'CmdOrCtrl+Shift+S', click: send('save-as') },
        { type: 'separator' },
        { label: 'Příklad: Getting Started', click: send('example:getting-started') },
        { label: 'Příklad: Big Bank plc', click: send('example:big-bank') },
        { type: 'separator' },
        { label: 'Zkontrolovat aktualizace', click: send('check-update') },
        { type: 'separator' },
        { role: 'quit', label: 'Ukončit' },
      ],
    },
    {
      label: 'Export',
      submenu: [
        { label: 'SVG', click: send('export:svg') },
        { label: 'PNG', click: send('export:png') },
        { label: 'Mermaid', click: send('export:mermaid') },
        { label: 'PlantUML (C4)', click: send('export:plantuml') },
        { label: 'Graphviz DOT', click: send('export:dot') },
        { type: 'separator' },
        { label: 'Structurizr JSON', click: send('export:json') },
        { label: 'DSL (regenerované)', click: send('export:dsl') },
      ],
    },
    {
      label: 'Zobrazení',
      submenu: [
        { label: 'Přiblížit', accelerator: 'CmdOrCtrl+=', click: send('zoom-in') },
        { label: 'Oddálit', accelerator: 'CmdOrCtrl+-', click: send('zoom-out') },
        { label: 'Přizpůsobit oknu', accelerator: 'CmdOrCtrl+0', click: send('zoom-fit') },
        { label: 'Boční panel souborů', accelerator: 'CmdOrCtrl+B', click: send('toggle-sidebar') },
        { label: 'Hledat v editoru', accelerator: 'CmdOrCtrl+F', click: send('find') },
        { label: 'Paleta příkazů', accelerator: 'CmdOrCtrl+Shift+P', click: send('palette') },
        { type: 'separator' },
        { label: 'Jen editor', accelerator: 'CmdOrCtrl+1', click: send('layout:editor') },
        { label: 'Editor i diagram', accelerator: 'CmdOrCtrl+2', click: send('layout:split') },
        { label: 'Jen diagram', accelerator: 'CmdOrCtrl+3', click: send('layout:diagram') },
        { type: 'separator' },
        { role: 'toggleDevTools', label: 'Vývojářské nástroje' },
      ],
    },
  ]));
}

ipcMain.handle('parse', async (_event, source, filePath, manualLayouts, onlyViewKey, lang) => {
  try {
    return { ok: true, result: await summarize(parseWorkspaceSource(source, filePath), manualLayouts, onlyViewKey, source, lang) };
  } catch (e) {
    let scanned = null;
    try { scanned = scanDslSource(source); } catch {}
    return { ok: false, error: e.message, scanned };
  }
});

ipcMain.handle('open-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Otevřít Structurizr DSL',
    filters: [{ name: 'Structurizr workspace', extensions: ['dsl', 'json'] }, { name: 'Všechny soubory', extensions: ['*'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return null;
  const filePath = filePaths[0];
  return { filePath, content: fs.readFileSync(filePath, 'utf8') };
});

let openedFolderRoot = null;

ipcMain.handle('open-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Otevřít složku s DSL soubory',
    properties: ['openDirectory'],
  });
  if (canceled || !filePaths.length) return null;
  openedFolderRoot = filePaths[0];
  return scanFolder(openedFolderRoot);
});

ipcMain.handle('rescan-folder', () => {
  if (!openedFolderRoot) return null;
  return scanFolder(openedFolderRoot);
});

ipcMain.handle('read-folder-file', (_event, filePath) => {
  if (!openedFolderRoot || !isInsideFolder(openedFolderRoot, filePath)) {
    throw new Error('Soubor není uvnitř otevřené složky.');
  }
  return { filePath, content: fs.readFileSync(filePath, 'utf8') };
});

const WORKSPACE_EXT = /\.(dsl|json)$/i;
ipcMain.handle('read-file-path', (_event, filePath) => {
  if (!WORKSPACE_EXT.test(filePath || '')) throw new Error('Lze otevřít jen .dsl/.json soubor.');
  return { filePath, content: fs.readFileSync(filePath, 'utf8') };
});

let fileWatcher = null;
let watchTimer = null;
ipcMain.handle('watch-file', (_event, filePath) => {
  if (fileWatcher) { fileWatcher.close(); fileWatcher = null; }
  if (!filePath || !WORKSPACE_EXT.test(filePath)) return false;
  try {
    fileWatcher = fs.watch(filePath, () => {
      clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        try {
          const content = fs.readFileSync(filePath, 'utf8');
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('file-changed', { filePath, content });
        } catch { /* file temporarily missing during save */ }
      }, 250);
    });
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('save-file', async (_event, filePath, content) => {
  let target = filePath;
  if (!target) {
    const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
      title: 'Uložit Structurizr DSL',
      defaultPath: 'workspace.dsl',
      filters: [{ name: 'Structurizr DSL', extensions: ['dsl'] }],
    });
    if (canceled || !chosen) return null;
    target = chosen;
  }
  if (!WORKSPACE_EXT.test(target)) throw new Error('Lze uložit jen .dsl/.json soubor.');
  fs.writeFileSync(target, content);
  return target;
});

ipcMain.handle('export', async (_event, formatName, source, filePath, viewKey) => {
  const format = FORMATS[formatName];
  if (!format) throw new Error(`Neznámý formát: ${formatName}`);
  const workspace = parseWorkspaceSource(source, filePath);
  const view = workspace.views.find(v => v.key === viewKey) || workspace.views[0];
  if (format.perView && !view) throw new Error('Workspace nemá žádný pohled k exportu.');
  const content = await format.fn(workspace, view);
  const base = filePath ? path.basename(filePath).replace(/\.dsl$/i, '') : 'workspace';
  const defaultName = format.perView ? `${base}-${view.key}.${format.ext}` : `${base}.${format.ext}`;
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: `Exportovat ${formatName}`,
    defaultPath: defaultName,
  });
  if (canceled || !chosen) return null;
  fs.writeFileSync(chosen, content);
  return chosen;
});

ipcMain.handle('save-binary', async (_event, defaultName, base64) => {
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: 'Uložit obrázek',
    defaultPath: defaultName,
  });
  if (canceled || !chosen) return null;
  fs.writeFileSync(chosen, Buffer.from(base64, 'base64'));
  return chosen;
});

ipcMain.handle('open-dropped', (_event, filePath) => {
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) {
    openedFolderRoot = filePath;
    return { kind: 'folder', data: scanFolder(filePath) };
  }
  if (!WORKSPACE_EXT.test(filePath)) {
    throw new Error('Přetáhnout lze jen .dsl/.json soubor nebo složku.');
  }
  return { kind: 'file', filePath, content: fs.readFileSync(filePath, 'utf8') };
});

ipcMain.handle('load-example', (_event, name) => {
  if (!['getting-started', 'big-bank'].includes(name)) throw new Error(`Neznámý příklad: ${name}`);
  const file = path.join(__dirname, '..', '..', 'examples', `${name}.dsl`);
  return { filePath: null, content: fs.readFileSync(file, 'utf8') };
});

// ------------------------------------------------------------- updates
let pendingUpdate = null;

async function runUpdateCheck(manual) {
  const result = await updater.checkForUpdate(app.getVersion(), process.platform, process.arch);
  if (result.status === 'update-available') pendingUpdate = result;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', { ...result, manual: !!manual });
  }
  return result;
}

ipcMain.handle('app-version', () => app.getVersion());
ipcMain.handle('check-update', () => runUpdateCheck(true));

let installingUpdate = false;
ipcMain.handle('install-update', async () => {
  if (installingUpdate) throw new Error('Instalace aktualizace už běží.');
  if (!pendingUpdate || !pendingUpdate.asset) {
    throw new Error('Není připravená žádná aktualizace ke stažení.');
  }
  const sendProgress = (percent) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-progress', percent);
    }
  };
  installingUpdate = true;
  const downloadDir = path.join(app.getPath('temp'), 'dslviewer-update');
  let file;
  try {
    file = await updater.downloadAsset(pendingUpdate.asset, downloadDir, sendProgress);
  } catch (e) {
    installingUpdate = false;
    throw e;
  }

  if (process.platform === 'win32') {
    spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => app.quit(), 500);
    return { action: 'installer-started', message: 'Instalátor nové verze byl spuštěn, aplikace se ukončí.' };
  }
  if (process.platform === 'linux' && process.env.APPIMAGE) {
    const target = process.env.APPIMAGE;
    fs.chmodSync(file, 0o755);
    try { fs.renameSync(file, target + '.new'); }
    catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(file, target + '.new'); }
    fs.renameSync(target + '.new', target);
    spawn(target, [], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => app.quit(), 500);
    return { action: 'appimage-replaced', message: 'Nová verze byla nainstalována, aplikace se restartuje.' };
  }
  // macOS (.dmg) and Linux without AppImage: open the package for the user.
  await shell.openPath(file);
  installingUpdate = false;
  return {
    action: 'package-opened',
    message: process.platform === 'darwin'
      ? 'Otevřel se instalační balíček — přetáhni DSLViewer do složky Aplikace.'
      : `Instalátor byl stažen a otevřen: ${file}`,
  };
});

app.whenReady().then(() => {
  createWindow();
  // Automatic check shortly after start, then every 6 hours.
  setTimeout(() => runUpdateCheck(false), 5000);
  setInterval(() => runUpdateCheck(false), 6 * 60 * 60 * 1000);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
