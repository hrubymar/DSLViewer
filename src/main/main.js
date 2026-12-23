'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const updater = require('./updater');
const { scanFolder, isInsideFolder } = require('./folder');
const { parseWorkspaceSource } = require('../core/load');
const { scanDslSource } = require('../core/scan');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { resolveView, inspectWorkspace } = require('../core/workspace');
const { renderSvg, styleFor } = require('../core/layout');
const { FORMATS } = require('../core/exporters');

let mainWindow = null;

// ------------------------------------------------------------ i18n (main)
// Menu/dialog/update strings. Default English; the renderer sends the
// stored language on startup and on every change ('set-language').
const MAIN_I18N = {
  en: {
    file: 'File', openDsl: 'Open DSL…', openFolder: 'Open folder…', save: 'Save',
    saveAs: 'Save as…', example: 'Example: {name}', checkUpdates: 'Check for updates',
    quit: 'Quit', export: 'Export', regeneratedDsl: 'DSL (regenerated)', view: 'View',
    zoomIn: 'Zoom in', zoomOut: 'Zoom out', fitWindow: 'Fit to window',
    sidebar: 'File sidebar', findEditor: 'Find in editor', palette: 'Command palette',
    editorOnly: 'Editor only', split: 'Editor and diagram', diagramOnly: 'Diagram only',
    devTools: 'Developer tools',
    openDslTitle: 'Open Structurizr DSL', allFiles: 'All files',
    openFolderTitle: 'Open folder with DSL files', saveDslTitle: 'Save Structurizr DSL',
    exportTitle: 'Export {format}', saveImageTitle: 'Save image',
    notInFolder: 'The file is not inside the opened folder.',
    onlyDslJsonOpen: 'Only .dsl/.json files can be opened.',
    onlyDslJsonSave: 'Only .dsl/.json files can be saved.',
    unknownFormat: 'Unknown format: {format}', noViewExport: 'The workspace has no view to export.',
    dropOnly: 'Only a .dsl/.json file or a folder can be dropped.',
    unknownExample: 'Unknown example: {name}',
    updateInstalling: 'Update installation is already running.',
    noUpdateReady: 'No update is ready to download.',
    installerStarted: 'The new version installer was started; the app will quit.',
    appimageReplaced: 'The new version was installed; the app will restart.',
    dmgOpened: 'The installer package was opened — drag DSLViewer into Applications.',
    packageOpened: 'The installer was downloaded and opened: {path}',
    downloadFailed: 'Downloading the installer failed: {detail}',
    autoComponents: 'Components (automatic)',
  },
  cs: {
    file: 'Soubor', openDsl: 'Otevřít DSL…', openFolder: 'Otevřít složku…', save: 'Uložit',
    saveAs: 'Uložit jako…', example: 'Příklad: {name}', checkUpdates: 'Zkontrolovat aktualizace',
    quit: 'Ukončit', export: 'Export', regeneratedDsl: 'DSL (regenerované)', view: 'Zobrazení',
    zoomIn: 'Přiblížit', zoomOut: 'Oddálit', fitWindow: 'Přizpůsobit oknu',
    sidebar: 'Boční panel souborů', findEditor: 'Hledat v editoru', palette: 'Paleta příkazů',
    editorOnly: 'Jen editor', split: 'Editor i diagram', diagramOnly: 'Jen diagram',
    devTools: 'Vývojářské nástroje',
    openDslTitle: 'Otevřít Structurizr DSL', allFiles: 'Všechny soubory',
    openFolderTitle: 'Otevřít složku s DSL soubory', saveDslTitle: 'Uložit Structurizr DSL',
    exportTitle: 'Exportovat {format}', saveImageTitle: 'Uložit obrázek',
    notInFolder: 'Soubor není uvnitř otevřené složky.',
    onlyDslJsonOpen: 'Lze otevřít jen .dsl/.json soubor.',
    onlyDslJsonSave: 'Lze uložit jen .dsl/.json soubor.',
    unknownFormat: 'Neznámý formát: {format}', noViewExport: 'Workspace nemá žádný pohled k exportu.',
    dropOnly: 'Přetáhnout lze jen .dsl/.json soubor nebo složku.',
    unknownExample: 'Neznámý příklad: {name}',
    updateInstalling: 'Instalace aktualizace už běží.',
    noUpdateReady: 'Není připravená žádná aktualizace ke stažení.',
    installerStarted: 'Instalátor nové verze byl spuštěn, aplikace se ukončí.',
    appimageReplaced: 'Nová verze byla nainstalována, aplikace se restartuje.',
    dmgOpened: 'Otevřel se instalační balíček — přetáhni DSLViewer do složky Aplikace.',
    packageOpened: 'Instalátor byl stažen a otevřen: {path}',
    downloadFailed: 'Stažení instalátoru selhalo: {detail}',
    autoComponents: 'Komponenty (automaticky)',
  },
  hr: {
    file: 'Datoteka', openDsl: 'Otvori DSL…', openFolder: 'Otvori mapu…', save: 'Spremi',
    saveAs: 'Spremi kao…', example: 'Primjer: {name}', checkUpdates: 'Provjeri ažuriranja',
    quit: 'Zatvori', export: 'Izvoz', regeneratedDsl: 'DSL (regenerirani)', view: 'Prikaz',
    zoomIn: 'Uvećaj', zoomOut: 'Umanji', fitWindow: 'Prilagodi prozoru',
    sidebar: 'Bočni panel datoteka', findEditor: 'Traži u uređivaču', palette: 'Paleta naredbi',
    editorOnly: 'Samo uređivač', split: 'Uređivač i dijagram', diagramOnly: 'Samo dijagram',
    devTools: 'Alati za razvojne programere',
    openDslTitle: 'Otvori Structurizr DSL', allFiles: 'Sve datoteke',
    openFolderTitle: 'Otvori mapu s DSL datotekama', saveDslTitle: 'Spremi Structurizr DSL',
    exportTitle: 'Izvezi {format}', saveImageTitle: 'Spremi sliku',
    notInFolder: 'Datoteka nije unutar otvorene mape.',
    onlyDslJsonOpen: 'Mogu se otvoriti samo .dsl/.json datoteke.',
    onlyDslJsonSave: 'Mogu se spremiti samo .dsl/.json datoteke.',
    unknownFormat: 'Nepoznat format: {format}', noViewExport: 'Radni prostor nema prikaz za izvoz.',
    dropOnly: 'Može se ispustiti samo .dsl/.json datoteka ili mapa.',
    unknownExample: 'Nepoznat primjer: {name}',
    updateInstalling: 'Instalacija ažuriranja već traje.',
    noUpdateReady: 'Nijedno ažuriranje nije spremno za preuzimanje.',
    installerStarted: 'Instalacijski program nove verzije je pokrenut; aplikacija će se zatvoriti.',
    appimageReplaced: 'Nova verzija je instalirana; aplikacija će se ponovno pokrenuti.',
    dmgOpened: 'Instalacijski paket je otvoren — povuci DSLViewer u Aplikacije.',
    packageOpened: 'Instalacijski program je preuzet i otvoren: {path}',
    downloadFailed: 'Preuzimanje instalacijskog programa nije uspjelo: {detail}',
    autoComponents: 'Komponente (automatski)',
  },
};
let currentLang = 'en';
function mt(key, params) {
  let text = (MAIN_I18N[currentLang] && MAIN_I18N[currentLang][key]) || MAIN_I18N.en[key] || key;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.split(`{${name}}`).join(String(value));
    }
  }
  return text;
}

function openExternalSafe(url) {
  try {
    const { protocol } = new URL(url);
    if (['http:', 'https:', 'mailto:'].includes(protocol)) shell.openExternal(url);
  } catch { /* not a URL: ignore */ }
}

// ------------------------------------------------------- workspace summary
const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
};
/**
 * Clone the workspace with element style width/height/fontSize clamped
 * to sane ranges, so a style like width 10000 or fontSize 200 cannot
 * break layout/rendering. (Core styleFor reads these values verbatim.)
 */
function clampStyles(workspace) {
  if (!workspace.styles) return workspace;
  const elements = (workspace.styles.elements || []).map(style => ({
    ...style,
    ...(style.width ? { width: clamp(style.width, 120, 640, 260) } : {}),
    ...(style.height ? { height: clamp(style.height, 60, 420, 130) } : {}),
    ...(style.fontSize ? { fontSize: clamp(style.fontSize, 8, 32, 15) } : {}),
  }));
  const relationships = (workspace.styles.relationships || []).map(style => ({
    ...style,
    ...(style.thickness ? { thickness: clamp(style.thickness, 0.5, 8, 2) } : {}),
  }));
  return { ...workspace, styles: { ...workspace.styles, elements, relationships } };
}

/**
 * Deployment views: an element whose parent is not part of the view
 * (excluded deployment node, fragment) must still be placed, so treat
 * it as a root. A childless deployment node is rendered as a regular
 * node instead of an empty box, so it (and edges to it) is visible.
 */
function normalizeDeploymentResolved(resolved) {
  const ids = new Set(resolved.elements.map(e => e.id));
  const hasChild = new Set(resolved.elements.map(e => e.parentId).filter(Boolean));
  const elements = resolved.elements.map(e => {
    let out = e;
    if (e.parentId && !ids.has(e.parentId)) out = { ...out, parentId: null };
    if (e.type === 'Deployment Node' && !hasChild.has(e.id)) {
      out = { ...out, type: 'Infrastructure Node' };
    }
    return out;
  });
  // Never emit an edge to a node that will not be rendered: endpoints
  // must be in the view and not a (boxed) deployment node with children.
  const rendered = new Set(elements
    .filter(e => !(e.type === 'Deployment Node' && hasChild.has(e.id)))
    .map(e => e.id));
  const relationships = resolved.relationships.filter(r =>
    rendered.has(r.sourceId) && rendered.has(r.destinationId));
  return { ...resolved, elements, relationships };
}

/** Apply styled fontSize (core nodeSvg uses fixed CSS sizes). */
function applyFontSizes(svg, workspace, elements) {
  const rules = [];
  for (const e of elements) {
    if (e.type === 'Deployment Node') continue;
    let fontSize;
    try { fontSize = clamp(styleFor(workspace, e).fontSize, 8, 32, 15); } catch { continue; }
    if (fontSize === 15) continue;
    const id = String(e.id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    rules.push(`.node[data-id="${id}"] .node-name{font-size:${fontSize}px}` +
      `.node[data-id="${id}"] .node-type{font-size:${Math.round(fontSize * 0.72)}px}` +
      `.node[data-id="${id}"] .node-desc{font-size:${Math.round(fontSize * 0.78)}px}`);
  }
  if (!rules.length) return svg;
  return svg.replace('</svg>', `<style>${rules.join('')}</style></svg>`);
}

function extractIncludes(source) {
  if (!source) return [];
  const includes = [];
  for (const line of String(source).split('\n')) {
    const m = line.match(/^\s*!include\s+(?:"([^"]+)"|(\S+))/i);
    if (m) includes.push(m[1] || m[2]);
  }
  return includes;
}

async function summarize(workspace, manualLayouts, onlyViewKey, source, lang) {
  workspace = clampStyles(workspace);
  // A file without views still deserves a diagram: synthesize one with
  // all elements and dashed parent (containment) links.
  if (!workspace.views.length && workspace.model.elements.length) {
    workspace = { ...workspace, views: [{
      key: '__components', type: 'components-auto',
      title: (MAIN_I18N[lang] || MAIN_I18N.en).autoComponents,
      include: ['*'], exclude: [],
      autoLayout: { direction: 'lr' },
    }] };
  }
  const byId = new Map(workspace.model.elements.map(e => [e.id, e]));
  // Elements represented in a view through a visible ancestor or via an
  // instance (deployment instance representing its container/system).
  const representedElementsFor = (memberIds) => {
    const members = new Set(memberIds);
    const out = [];
    for (const e of workspace.model.elements) {
      if (members.has(e.id)) continue;
      let cur = e;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.parentId && members.has(cur.parentId)) { out.push(e.id); break; }
        if (cur.instanceOf && members.has(cur.instanceOf)) { out.push(e.id); break; }
        cur = cur.parentId ? byId.get(cur.parentId)
          : (cur.instanceOf ? byId.get(cur.instanceOf) : null);
      }
    }
    return out;
  };
  const representedRelationshipsFor = (memberIds) => {
    const members = new Set(memberIds);
    const memo = new Map();
    const visibleAncestor = (id) => {
      if (memo.has(id)) return memo.get(id);
      let cur = byId.get(id);
      let result = null;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (members.has(cur.id)) { result = cur.id; break; }
        if (cur.instanceOf && members.has(cur.instanceOf)) { result = cur.instanceOf; break; }
        cur = cur.parentId ? byId.get(cur.parentId)
          : (cur.instanceOf ? byId.get(cur.instanceOf) : null);
      }
      memo.set(id, result);
      return result;
    };
    const out = [];
    for (const r of workspace.model.relationships) {
      const s = visibleAncestor(r.sourceId);
      const d = visibleAncestor(r.destinationId);
      if (s && d && s !== d) out.push(r.id);
    }
    return out;
  };

  const viewData = new Map(); // key -> {view, resolved} for lazy rendering
  const views = [];
  for (let index = 0; index < workspace.views.length; index++) {
    const view = workspace.views[index];
    let resolved = { elements: [], relationships: [], boundary: null };
    try { resolved = resolveView(workspace, view); } catch {}
    if (view.type === 'deployment') resolved = normalizeDeploymentResolved(resolved);
    viewData.set(view.key, { view, resolved });
    const memberElements = resolved.elements.map(e => e.id);
    const memberRelationships = resolved.relationships.map(r => r.id);
    // Render only the requested view (or the first): rendering every
    // view of a large workspace on each parse froze the UI. Other views
    // are rendered lazily from the parse cache on view switch.
    let svg = null;
    if (onlyViewKey ? view.key === onlyViewKey : index === 0) {
      svg = applyFontSizes(
        await renderSvg(workspace, view, resolved, manualLayouts && manualLayouts[view.key]),
        workspace, resolved.elements);
    }
    views.push({
      key: view.key,
      type: view.type,
      title: view.title,
      svg,
      memberElements,
      memberRelationships,
      representedElements: representedElementsFor(memberElements),
      representedRelationships: representedRelationshipsFor(memberElements),
    });
  }

  const result = {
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
    model: (() => {
      const elements = workspace.model.elements.map(e => ({
        id: e.id, name: e.name, type: e.type, parentId: e.parentId,
        instanceOf: e.instanceOf || null, environment: e.environment || null,
      }));
      const relationships = workspace.model.relationships.map(r => ({
        id: r.id, sourceId: r.sourceId, destinationId: r.destinationId,
        description: r.description, implied: !!r.implied,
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
      return { elements, relationships, includes: extractIncludes(source) };
    })(),
    views,
  };
  return { result, workspace, viewData };
}

function buildMenu() {
  const send = (action) => () => mainWindow && mainWindow.webContents.send('menu', action);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: mt('file'),
      submenu: [
        { label: mt('openDsl'), accelerator: 'CmdOrCtrl+O', click: send('open') },
        { label: mt('openFolder'), accelerator: 'CmdOrCtrl+Shift+O', click: send('open-folder') },
        { label: mt('save'), accelerator: 'CmdOrCtrl+S', click: send('save') },
        { label: mt('saveAs'), accelerator: 'CmdOrCtrl+Shift+S', click: send('save-as') },
        { type: 'separator' },
        { label: mt('example', { name: 'Getting Started' }), click: send('example:getting-started') },
        { label: mt('example', { name: 'Big Bank plc' }), click: send('example:big-bank') },
        { type: 'separator' },
        { label: mt('checkUpdates'), click: send('check-update') },
        { type: 'separator' },
        { role: 'quit', label: mt('quit') },
      ],
    },
    {
      label: mt('export'),
      submenu: [
        { label: 'SVG', click: send('export:svg') },
        { label: 'PNG', click: send('export:png') },
        { label: 'Mermaid', click: send('export:mermaid') },
        { label: 'PlantUML (C4)', click: send('export:plantuml') },
        { label: 'Graphviz DOT', click: send('export:dot') },
        { type: 'separator' },
        { label: 'Structurizr JSON', click: send('export:json') },
        { label: mt('regeneratedDsl'), click: send('export:dsl') },
      ],
    },
    {
      label: mt('view'),
      submenu: [
        { label: mt('zoomIn'), accelerator: 'CmdOrCtrl+=', click: send('zoom-in') },
        { label: mt('zoomOut'), accelerator: 'CmdOrCtrl+-', click: send('zoom-out') },
        { label: mt('fitWindow'), accelerator: 'CmdOrCtrl+0', click: send('zoom-fit') },
        { label: mt('sidebar'), accelerator: 'CmdOrCtrl+B', click: send('toggle-sidebar') },
        { label: mt('findEditor'), accelerator: 'CmdOrCtrl+F', click: send('find') },
        { label: mt('palette'), accelerator: 'CmdOrCtrl+Shift+P', click: send('palette') },
        { type: 'separator' },
        { label: mt('editorOnly'), accelerator: 'CmdOrCtrl+1', click: send('layout:editor') },
        { label: mt('split'), accelerator: 'CmdOrCtrl+2', click: send('layout:split') },
        { label: mt('diagramOnly'), accelerator: 'CmdOrCtrl+3', click: send('layout:diagram') },
        { type: 'separator' },
        { role: 'toggleDevTools', label: mt('devTools') },
      ],
    },
  ]));
}

const APP_INDEX = path.join(__dirname, '..', 'renderer', 'index.html');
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
    openExternalSafe(url);
    return { action: 'deny' };
  });
  const appUrl = pathToFileURL(APP_INDEX).href;
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // Only the app's own page may load in the window; everything else
    // is handed to the OS browser (http/https/mailto only).
    if (url === appUrl || url.startsWith(appUrl + '#')) return;
    event.preventDefault();
    openExternalSafe(url);
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(APP_INDEX);
  buildMenu();
}

ipcMain.handle('set-language', (_event, lang) => {
  if (MAIN_I18N[lang] && lang !== currentLang) {
    currentLang = lang;
    buildMenu();
  }
  return currentLang;
});

// Parse cache: switching views (or re-parsing unchanged source) must not
// re-parse/re-summarize the whole workspace; only the requested view's
// SVG is rendered, from the cached workspace + resolved view.
let parseCache = null; // {key, workspace, viewData, result, svgs: Map}
ipcMain.handle('parse', async (_event, source, filePath, manualLayouts, onlyViewKey, lang) => {
  try {
    const key = crypto.createHash('sha1')
      .update(String(source || '')).update('\0')
      .update(String(filePath || '')).update('\0')
      .update(String(lang || 'en')).digest('hex');
    if (parseCache && parseCache.key === key) {
      const { workspace, viewData, result, svgs } = parseCache;
      const views = result.views.map(v => ({ ...v, svg: null }));
      const targetKey = onlyViewKey && viewData.has(onlyViewKey)
        ? onlyViewKey : (views[0] && views[0].key);
      if (targetKey) {
        const manual = manualLayouts && manualLayouts[targetKey];
        const svgKey = `${targetKey}\0${JSON.stringify(manual || null)}`;
        if (!svgs.has(svgKey)) {
          const { view, resolved } = viewData.get(targetKey);
          svgs.set(svgKey, applyFontSizes(
            await renderSvg(workspace, view, resolved, manual),
            workspace, resolved.elements));
          if (svgs.size > 64) svgs.delete(svgs.keys().next().value);
        }
        const target = views.find(v => v.key === targetKey);
        if (target) target.svg = svgs.get(svgKey);
      }
      return { ok: true, result: { ...result, views } };
    }
    const { result, workspace, viewData } = await summarize(
      parseWorkspaceSource(source, filePath), manualLayouts, onlyViewKey, source, lang);
    const svgs = new Map();
    for (const v of result.views) {
      if (v.svg) {
        const manual = manualLayouts && manualLayouts[v.key];
        svgs.set(`${v.key}\0${JSON.stringify(manual || null)}`, v.svg);
      }
    }
    parseCache = { key, workspace, viewData, result, svgs };
    return { ok: true, result };
  } catch (e) {
    parseCache = null;
    let scanned = null;
    try { scanned = scanDslSource(source); } catch {}
    return { ok: false, error: e.message, scanned };
  }
});

ipcMain.handle('open-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: mt('openDslTitle'),
    filters: [{ name: 'Structurizr workspace', extensions: ['dsl', 'json'] }, { name: mt('allFiles'), extensions: ['*'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return null;
  const filePath = filePaths[0];
  return { filePath, content: fs.readFileSync(filePath, 'utf8') };
});

let openedFolderRoot = null;

ipcMain.handle('open-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: mt('openFolderTitle'),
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

const WORKSPACE_EXT = /\.(dsl|json)$/i;
ipcMain.handle('read-folder-file', (_event, filePath) => {
  if (!WORKSPACE_EXT.test(filePath || '')) throw new Error(mt('onlyDslJsonOpen'));
  if (!openedFolderRoot || !isInsideFolder(openedFolderRoot, filePath)) {
    throw new Error(mt('notInFolder'));
  }
  return { filePath, content: fs.readFileSync(filePath, 'utf8') };
});

ipcMain.handle('read-file-path', (_event, filePath) => {
  if (!WORKSPACE_EXT.test(filePath || '')) throw new Error(mt('onlyDslJsonOpen'));
  return { filePath, content: fs.readFileSync(filePath, 'utf8') };
});

let fileWatcher = null;
let watchTimer = null;
// Content we just wrote ourselves: the watcher must not treat our own
// save as an external change (save/watcher race).
const recentlySaved = new Map(); // filePath -> {content, at}
ipcMain.handle('watch-file', (_event, filePath) => {
  if (fileWatcher) { fileWatcher.close(); fileWatcher = null; }
  clearTimeout(watchTimer);
  if (!filePath || !WORKSPACE_EXT.test(filePath)) return false;
  try {
    fileWatcher = fs.watch(filePath, () => {
      clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        try {
          const content = fs.readFileSync(filePath, 'utf8');
          const saved = recentlySaved.get(filePath);
          if (saved && saved.content === content && Date.now() - saved.at < 10000) return;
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
      title: mt('saveDslTitle'),
      defaultPath: 'workspace.dsl',
      filters: [{ name: 'Structurizr DSL', extensions: ['dsl'] }],
    });
    if (canceled || !chosen) return null;
    target = chosen;
  }
  if (!WORKSPACE_EXT.test(target)) throw new Error(mt('onlyDslJsonSave'));
  recentlySaved.set(target, { content, at: Date.now() });
  if (recentlySaved.size > 20) recentlySaved.delete(recentlySaved.keys().next().value);
  fs.writeFileSync(target, content);
  return target;
});

ipcMain.handle('export', async (_event, formatName, source, filePath, viewKey) => {
  const format = FORMATS[formatName];
  if (!format) throw new Error(mt('unknownFormat', { format: formatName }));
  const workspace = parseWorkspaceSource(source, filePath);
  const view = workspace.views.find(v => v.key === viewKey) || workspace.views[0];
  if (format.perView && !view) throw new Error(mt('noViewExport'));
  const content = await format.fn(workspace, view);
  const base = filePath ? path.basename(filePath).replace(/\.dsl$/i, '') : 'workspace';
  const defaultName = format.perView ? `${base}-${view.key}.${format.ext}` : `${base}.${format.ext}`;
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: mt('exportTitle', { format: formatName }),
    defaultPath: defaultName,
  });
  if (canceled || !chosen) return null;
  fs.writeFileSync(chosen, content);
  return chosen;
});

ipcMain.handle('save-binary', async (_event, defaultName, base64) => {
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: mt('saveImageTitle'),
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
    throw new Error(mt('dropOnly'));
  }
  return { kind: 'file', filePath, content: fs.readFileSync(filePath, 'utf8') };
});

ipcMain.handle('load-example', (_event, name) => {
  if (!['getting-started', 'big-bank'].includes(name)) throw new Error(mt('unknownExample', { name }));
  const file = path.join(__dirname, '..', '..', 'examples', `${name}.dsl`);
  return { filePath: file, content: fs.readFileSync(file, 'utf8') };
});

// ------------------------------------------------------------- updates
let pendingUpdate = null;

async function runUpdateCheck(manual) {
  const result = await updater.checkForUpdate(app.getVersion(), process.platform, process.arch);
  // Clear any stale pending update: only a fresh update-available with
  // a downloadable asset may be installed.
  pendingUpdate = (result.status === 'update-available' && result.asset) ? result : null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', { ...result, manual: !!manual });
  }
  return result;
}

ipcMain.handle('app-version', () => app.getVersion());
ipcMain.handle('check-update', () => runUpdateCheck(true));

let installingUpdate = false;
ipcMain.handle('install-update', async () => {
  if (installingUpdate) throw new Error(mt('updateInstalling'));
  if (!pendingUpdate || !pendingUpdate.asset) {
    throw new Error(mt('noUpdateReady'));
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
    throw new Error(mt('downloadFailed', { detail: e.message }));
  }

  if (process.platform === 'win32') {
    spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
    pendingUpdate = null;
    setTimeout(() => app.quit(), 500);
    return { action: 'installer-started', message: mt('installerStarted') };
  }
  if (process.platform === 'linux' && process.env.APPIMAGE) {
    const target = process.env.APPIMAGE;
    fs.chmodSync(file, 0o755);
    try { fs.renameSync(file, target + '.new'); }
    catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(file, target + '.new'); }
    fs.renameSync(target + '.new', target);
    spawn(target, [], { detached: true, stdio: 'ignore' }).unref();
    pendingUpdate = null;
    setTimeout(() => app.quit(), 500);
    return { action: 'appimage-replaced', message: mt('appimageReplaced') };
  }
  // macOS (.dmg) and Linux without AppImage: open the package for the user.
  await shell.openPath(file);
  installingUpdate = false;
  pendingUpdate = null;
  return {
    action: 'package-opened',
    message: process.platform === 'darwin'
      ? mt('dmgOpened')
      : mt('packageOpened', { path: file }),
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
