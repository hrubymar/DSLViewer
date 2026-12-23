'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell, session } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const updater = require('./updater');
const {
  scanFolder, isInsideFolder, escapeCssAttrValue, atomicWriteFileSync,
  dependencySignature, normalizeDeploymentResolved, parseWorkspaceTracked,
  sourceTooLarge, readTextFileLimited, validateDroppedPath,
  sanitizeRecentsList, isPathInsideRoot,
} = require('./folder');
const { scanDslSource } = require('../core/scan');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { resolveView, inspectWorkspace } = require('../core/workspace');
const { renderSvg, styleFor } = require('../core/layout');
const { FORMATS } = require('../core/exporters');
const {
  buildProblemsCsv, problemsCsvDefaultName, normalizeProblem,
  MAX_PROBLEMS, MAX_CSV_BYTES,
} = require('../core/problems');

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
    onlyDslJsonOpen: 'Only .dsl/.json/.txt files can be opened.',
    onlyDslJsonSave: 'Only .dsl/.json/.txt files can be saved.',
    unknownFormat: 'Unknown format: {format}', noViewExport: 'The workspace has no view to export.',
    dropOnly: 'Only a .dsl/.json file or a non-system folder can be dropped.',
    unknownExample: 'Unknown example: {name}',
    updateInstalling: 'Update installation is already running.',
    noUpdateReady: 'No update is ready to download.',
    installerStarted: 'The new version installer was started; the app will quit.',
    appimageReplaced: 'The new version was installed; the app will restart.',
    dmgOpened: 'The installer package was opened — drag DSLViewer into Applications.',
    packageOpened: 'The installer was downloaded and opened: {path}',
    autoComponents: 'Components (automatic)',
    unsupportedFile: 'Unsupported file type: {name}. Open a .dsl, .json or .txt file.',
    fileTooLarge: 'The file is too large (limit {limit} MB).',
    pathNotAllowed: 'This path was not opened through the app and cannot be accessed.',
    updateDownloadFailedDetail: 'Downloading the installer failed: {detail}',
    updateDownloadFailedHttp: 'Downloading the installer failed (HTTP {status}).',
    updateDownloadTimeout: 'Downloading the installer timed out (no data received).',
    updateTooLarge: 'The installer is unexpectedly large; the download was stopped.',
    updateNotInstaller: 'The downloaded file does not look like an installer (maybe an error page).',
    updateChecksumMismatch: 'The SHA-256 checksum of the downloaded installer does not match; installation was stopped.',
    updateBadInstallerType: 'Unexpected installer type; the update was stopped.',
    updateUntrustedUrl: 'The installer download address is not trusted; the update was stopped.',
    updateInstallFailed: 'Installing the update failed: {detail}',
    updateTruncated: 'The installer download was truncated (size mismatch); installation was stopped.',
    exportInProgress: 'An export is already in progress.',
    exportProblemsCsvTitle: 'Export problems to CSV',
    noProblemsExport: 'There are no problems to export.',
    problemsExportTooLarge: 'Too many problems to export.',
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
    onlyDslJsonOpen: 'Lze otevřít jen .dsl/.json/.txt soubor.',
    onlyDslJsonSave: 'Lze uložit jen .dsl/.json/.txt soubor.',
    unknownFormat: 'Neznámý formát: {format}', noViewExport: 'Workspace nemá žádný pohled k exportu.',
    dropOnly: 'Přetáhnout lze jen .dsl/.json soubor nebo nesystémovou složku.',
    unknownExample: 'Neznámý příklad: {name}',
    updateInstalling: 'Instalace aktualizace už běží.',
    noUpdateReady: 'Není připravená žádná aktualizace ke stažení.',
    installerStarted: 'Instalátor nové verze byl spuštěn, aplikace se ukončí.',
    appimageReplaced: 'Nová verze byla nainstalována, aplikace se restartuje.',
    dmgOpened: 'Otevřel se instalační balíček — přetáhni DSLViewer do složky Aplikace.',
    packageOpened: 'Instalátor byl stažen a otevřen: {path}',
    autoComponents: 'Komponenty (automaticky)',
    unsupportedFile: 'Nepodporovaný typ souboru: {name}. Otevři soubor .dsl, .json nebo .txt.',
    fileTooLarge: 'Soubor je příliš velký (limit {limit} MB).',
    pathNotAllowed: 'Tato cesta nebyla otevřena přes aplikaci a nelze k ní přistoupit.',
    updateDownloadFailedDetail: 'Stažení instalátoru selhalo: {detail}',
    updateDownloadFailedHttp: 'Stažení instalátoru selhalo (HTTP {status}).',
    updateDownloadTimeout: 'Stažení instalátoru vypršelo (nepřicházela žádná data).',
    updateTooLarge: 'Instalátor je nečekaně velký, stahování bylo zastaveno.',
    updateNotInstaller: 'Stažený soubor nevypadá jako instalátor (možná chybová stránka).',
    updateChecksumMismatch: 'Kontrolní součet SHA-256 staženého instalátoru nesouhlasí, instalace byla zastavena.',
    updateBadInstallerType: 'Nečekaný typ instalátoru, aktualizace byla zastavena.',
    updateUntrustedUrl: 'Instalátor nemá důvěryhodnou adresu ke stažení, aktualizace byla zastavena.',
    updateInstallFailed: 'Instalace aktualizace selhala: {detail}',
    updateTruncated: 'Stahování instalátoru bylo useknuté (nesouhlasí velikost); instalace byla zastavena.',
    exportInProgress: 'Export už probíhá.',
    exportProblemsCsvTitle: 'Exportovat problémy do CSV',
    noProblemsExport: 'Žádné problémy k exportu.',
    problemsExportTooLarge: 'Příliš mnoho problémů k exportu.',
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
    onlyDslJsonOpen: 'Mogu se otvoriti samo .dsl/.json/.txt datoteke.',
    onlyDslJsonSave: 'Mogu se spremiti samo .dsl/.json/.txt datoteke.',
    unknownFormat: 'Nepoznat format: {format}', noViewExport: 'Radni prostor nema prikaz za izvoz.',
    dropOnly: 'Može se ispustiti samo .dsl/.json datoteka ili nesustavna mapa.',
    unknownExample: 'Nepoznat primjer: {name}',
    updateInstalling: 'Instalacija ažuriranja već traje.',
    noUpdateReady: 'Nijedno ažuriranje nije spremno za preuzimanje.',
    installerStarted: 'Instalacijski program nove verzije je pokrenut; aplikacija će se zatvoriti.',
    appimageReplaced: 'Nova verzija je instalirana; aplikacija će se ponovno pokrenuti.',
    dmgOpened: 'Instalacijski paket je otvoren — povuci DSLViewer u Aplikacije.',
    packageOpened: 'Instalacijski program je preuzet i otvoren: {path}',
    autoComponents: 'Komponente (automatski)',
    unsupportedFile: 'Nepodržana vrsta datoteke: {name}. Otvori .dsl, .json ili .txt datoteku.',
    fileTooLarge: 'Datoteka je prevelika (ograničenje {limit} MB).',
    pathNotAllowed: 'Ova putanja nije otvorena kroz aplikaciju i ne može joj se pristupiti.',
    updateDownloadFailedDetail: 'Preuzimanje instalacijskog programa nije uspjelo: {detail}',
    updateDownloadFailedHttp: 'Preuzimanje instalacijskog programa nije uspjelo (HTTP {status}).',
    updateDownloadTimeout: 'Preuzimanje instalacijskog programa je isteklo (nema podataka).',
    updateTooLarge: 'Instalacijski program je neočekivano velik; preuzimanje je zaustavljeno.',
    updateNotInstaller: 'Preuzeta datoteka ne izgleda kao instalacijski program (možda stranica s pogreškom).',
    updateChecksumMismatch: 'SHA-256 kontrolni zbroj preuzetog instalacijskog programa ne podudara se; instalacija je zaustavljena.',
    updateBadInstallerType: 'Neočekivana vrsta instalacijskog programa; ažuriranje je zaustavljeno.',
    updateUntrustedUrl: 'Adresa za preuzimanje instalacijskog programa nije pouzdana; ažuriranje je zaustavljeno.',
    updateInstallFailed: 'Instalacija ažuriranja nije uspjela: {detail}',
    updateTruncated: 'Preuzimanje instalacijskog programa je prekinuto (veličina se ne podudara); instalacija je zaustavljena.',
    exportInProgress: 'Izvoz je već u tijeku.',
    exportProblemsCsvTitle: 'Izvezi probleme u CSV',
    noProblemsExport: 'Nema problema za izvoz.',
    problemsExportTooLarge: 'Previše problema za izvoz.',
  },
};
let currentLang = 'en';
/** 'cs-CZ' -> 'cs', 'hr-HR' -> 'hr', anything unknown -> 'en'. */
function normalizeLang(lang) {
  const primary = String(lang || '').toLowerCase().split(/[-_]/)[0];
  return MAIN_I18N[primary] ? primary : 'en';
}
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

/** Apply styled fontSize (core nodeSvg uses fixed CSS sizes). */
function applyFontSizes(svg, workspace, elements) {
  const rules = [];
  for (const e of elements) {
    if (e.type === 'Deployment Node') continue;
    let fontSize;
    try { fontSize = clamp(styleFor(workspace, e).fontSize, 8, 32, 15); } catch { continue; }
    if (fontSize === 15) continue;
    // Full CSS escaping: an id with </style> or quotes must not be
    // able to break out of the injected <style> block.
    const id = escapeCssAttrValue(e.id);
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

/**
 * A file without views still deserves a diagram (and an export):
 * synthesize one with all elements and dashed parent links. Shared by
 * the on-screen summary and export so both show the same diagram.
 */
function ensureSyntheticView(workspace, lang) {
  if (workspace.views.length || !workspace.model.elements.length) return workspace;
  return { ...workspace, views: [{
    key: '__components', type: 'components-auto',
    title: (MAIN_I18N[normalizeLang(lang)] || MAIN_I18N.en).autoComponents,
    include: ['*'], exclude: [],
    autoLayout: { direction: 'lr' },
  }] };
}

async function summarize(workspace, manualLayouts, onlyViewKey, source, lang) {
  workspace = ensureSyntheticView(clampStyles(workspace), lang);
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

// ------------------------------------------------- known paths / recents
// IPC path tightening: the renderer may only read/write/watch paths the
// main process itself handed out (open dialog, drop, file association,
// folder scan, example, save dialog) or that are in the main-owned
// recent-files list. A compromised renderer cannot point the IPC at
// arbitrary .dsl/.json paths on disk.
const WORKSPACE_EXT = /\.(dsl|json|txt)$/i;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const knownPaths = new Map(); // resolved path -> last-used timestamp
let openedFolderRoot = null;
let recentsCache = null;

function recentsFile() {
  return path.join(app.getPath('userData'), 'recent-files.json');
}
function loadRecents() {
  if (recentsCache) return recentsCache;
  try {
    if (fs.statSync(recentsFile()).size > 64 * 1024) throw new Error('recents too large');
    const parsed = JSON.parse(fs.readFileSync(recentsFile(), 'utf8'));
    recentsCache = Array.isArray(parsed.recent)
      ? parsed.recent.filter(p => typeof p === 'string') : [];
  } catch {
    recentsCache = null; // not initialized yet (legacy import allowed)
  }
  return recentsCache;
}
function saveRecents() {
  try {
    fs.mkdirSync(path.dirname(recentsFile()), { recursive: true });
    atomicWriteFileSync(recentsFile(),
      JSON.stringify({ recent: recentsCache || [] }, null, 2),
      { followSymlink: false });
  } catch {}
}
function getRecents() {
  return loadRecents() || [];
}
const MAX_KNOWN_PATHS = 500;
function rememberKnown(filePath) {
  if (filePath) {
    const resolved = path.resolve(filePath);
    knownPaths.delete(resolved);
    knownPaths.set(resolved, Date.now());
    while (knownPaths.size > MAX_KNOWN_PATHS) {
      knownPaths.delete(knownPaths.keys().next().value);
    }
  }
  return filePath;
}
/** Forget paths under a folder that is no longer the opened folder. */
function forgetKnownUnder(root) {
  if (!root) return;
  const recents = new Set(getRecents().map(p => path.resolve(p)));
  for (const known of [...knownPaths.keys()]) {
    if (!recents.has(known) && isPathInsideRoot(root, known)) {
      knownPaths.delete(known);
    }
  }
}
function isKnownPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const resolved = path.resolve(filePath);
  if (knownPaths.has(resolved)) { rememberKnown(resolved); return true; }
  if (getRecents().some(p => path.resolve(p) === resolved)) return true;
  // Blanket opened-folder access is read-only and only for workspace
  // files (not hidden configs or .txt) inside that folder.
  if (openedFolderRoot && /\.(dsl|json)$/i.test(resolved) &&
      !path.basename(resolved).startsWith('.') &&
      isInsideFolder(openedFolderRoot, resolved)) return true;
  return false;
}
/** Writing is stricter than reading: only a file the app itself
 *  handed out (dialog/drop/association/folder tree) or a recent may
 *  be overwritten without a save dialog. Being inside the opened
 *  folder is not enough to overwrite e.g. a config .json there. */
function isWritablePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const resolved = path.resolve(filePath);
  return knownPaths.has(resolved) ||
    getRecents().some(p => path.resolve(p) === resolved);
}
function addRecent(filePath) {
  if (!filePath || !isKnownPath(filePath)) return getRecents();
  const resolved = path.resolve(filePath);
  recentsCache = [resolved,
    ...getRecents().filter(p => path.resolve(p) !== resolved)].slice(0, 10);
  saveRecents();
  return recentsCache;
}
/** One-time migration of the renderer's legacy localStorage recents.
 *  Only existing .dsl/.json files outside system/hidden locations. */
function importLegacyRecents(list) {
  if (loadRecents() !== null) return recentsCache;
  recentsCache = sanitizeRecentsList(list, { homeDir: app.getPath('home') });
  saveRecents();
  return recentsCache;
}
/** Read a workspace file with extension/size/binary guards. */
function readWorkspaceFile(filePath) {
  if (!WORKSPACE_EXT.test(filePath || '')) {
    throw new Error(mt('unsupportedFile', { name: path.basename(String(filePath || '')) }));
  }
  try {
    return readTextFileLimited(filePath, MAX_FILE_BYTES);
  } catch (e) {
    if (e.code === 'too-large') {
      throw new Error(mt('fileTooLarge', { limit: MAX_FILE_BYTES / 1024 / 1024 }));
    }
    if (e.code === 'binary' || e.code === 'not-file') {
      throw new Error(mt('unsupportedFile', { name: path.basename(filePath) }));
    }
    throw e;
  }
}
function checkSourceSize(source) {
  // Byte length, not char count: multibyte text must not slip past.
  if (typeof source !== 'string' || sourceTooLarge(source, MAX_FILE_BYTES)) {
    throw new Error(mt('fileTooLarge', { limit: MAX_FILE_BYTES / 1024 / 1024 }));
  }
}
/**
 * Confinement for !include/!docs/extends/!components during parse and
 * export: the opened folder, the opened file's directory, and exact
 * files already handed out. A draft with no file gets no file access.
 */
function confinementOptions(basePath, lang) {
  const roots = [];
  if (openedFolderRoot) roots.push(openedFolderRoot);
  if (basePath) roots.push(path.dirname(path.resolve(basePath)));
  return {
    roots,
    allowedFiles: [...knownPaths.keys(), ...getRecents()],
    lang: lang || currentLang,
  };
}
/** Manual layouts come from renderer storage: keep only sane numbers. */
function sanitizeManualLayouts(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [viewKey, positions] of Object.entries(input).slice(0, 100)) {
    if (!positions || typeof positions !== 'object') continue;
    const clean = {};
    for (const [id, pos] of Object.entries(positions).slice(0, 5000)) {
      const x = Number(pos && pos.x);
      const y = Number(pos && pos.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        clean[id] = {
          x: Math.min(200000, Math.max(-5000, x)),
          y: Math.min(200000, Math.max(-5000, y)),
        };
      }
    }
    if (Object.keys(clean).length) out[String(viewKey).slice(0, 200)] = clean;
  }
  return out;
}
/** Path the renderer may use as parse base dir, or null. */
function allowedBasePath(filePath) {
  return filePath && isKnownPath(filePath) ? filePath : null;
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
  // The app needs no camera/mic/geolocation/notifications/etc.
  session.defaultSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false));
  if (session.defaultSession.setPermissionCheckHandler) {
    session.defaultSession.setPermissionCheckHandler(() => false);
  }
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
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingOpenPath) {
      const filePath = pendingOpenPath;
      pendingOpenPath = null;
      mainWindow.webContents.send('open-path', filePath);
    }
  });
  mainWindow.loadFile(APP_INDEX);
  buildMenu();
}

ipcMain.handle('set-language', (_event, lang) => {
  const normalized = normalizeLang(lang);
  if (normalized !== currentLang) {
    currentLang = normalized;
    buildMenu();
  }
  return currentLang;
});

// Parse cache: switching views (or re-parsing unchanged source) must not
// re-parse/re-summarize the whole workspace; only the requested view's
// SVG is rendered, from the cached workspace + resolved view. The cache
// is invalidated when any file the workspace includes changes on disk.
let parseCache = null; // {key, workspace, viewData, result, svgs, deps, depsSig}
let parseGeneration = 0;
let watchDepsGeneration = 0;
ipcMain.handle('parse', async (_event, source, filePath, manualLayouts, onlyViewKey, lang) => {
  const generation = ++parseGeneration;
  try {
    checkSourceSize(source);
    const basePath = allowedBasePath(filePath);
    const layouts = sanitizeManualLayouts(manualLayouts);
    const language = normalizeLang(lang);
    const viewKey = typeof onlyViewKey === 'string' ? onlyViewKey.slice(0, 200) : null;
    const key = crypto.createHash('sha1')
      .update(source).update('\0')
      .update(String(basePath || '')).update('\0')
      .update(language).digest('hex');
    if (parseCache && parseCache.key === key &&
        parseCache.depsSig === dependencySignature(parseCache.deps)) {
      const { workspace, viewData, result, svgs } = parseCache;
      const views = result.views.map(v => ({ ...v, svg: null }));
      const targetKey = viewKey && viewData.has(viewKey)
        ? viewKey : (views[0] && views[0].key);
      if (targetKey) {
        const manual = layouts[targetKey];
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
      if (parseCache && parseCache.depsSig !== dependencySignature(parseCache.deps)) {
        parseCache = null; // a dependency changed while rendering
      }
      return { ok: true, result: { ...result, views } };
    }
    const { workspace: parsed, deps } = parseWorkspaceTracked(
      source, basePath, confinementOptions(basePath, language));
    // Signature BEFORE the await: if a dependency changes while
    // summarizing, the result must not be cached as current.
    const depsSigBefore = dependencySignature(deps);
    const { result, workspace, viewData } = await summarize(
      parsed, layouts, viewKey, source, language);
    const svgs = new Map();
    for (const v of result.views) {
      if (v.svg) {
        svgs.set(`${v.key}\0${JSON.stringify(layouts[v.key] || null)}`, v.svg);
      }
    }
    if (generation === parseGeneration &&
        dependencySignature(deps) === depsSigBefore) {
      parseCache = { key, workspace, viewData, result, svgs, deps,
        depsSig: depsSigBefore };
    }
    updateWatchDependencies(deps, generation);
    return { ok: true, result };
  } catch (e) {
    if (generation === parseGeneration) parseCache = null;
    if (e && e.deps) updateWatchDependencies(e.deps, generation);
    let scanned = null;
    try { scanned = scanDslSource(source); } catch {}
    return { ok: false, error: e.message, scanned };
  }
});

ipcMain.handle('open-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: mt('openDslTitle'),
    filters: [
      { name: 'Structurizr workspace', extensions: ['dsl', 'json', 'txt'] },
      { name: mt('allFiles'), extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return null;
  const filePath = filePaths[0];
  // A .txt chosen via "All files" opens as DSL text; anything else is a
  // clear message instead of a dead-end document that cannot be saved.
  if (!WORKSPACE_EXT.test(filePath)) {
    return { unsupported: true, filePath,
      message: mt('unsupportedFile', { name: path.basename(filePath) }) };
  }
  rememberKnown(filePath);
  return { filePath, content: readWorkspaceFile(filePath) };
});

async function scanAndRemember(root) {
  const data = await scanFolder(root, currentLang);
  for (const file of data.files) rememberKnown(file.filePath);
  return data;
}

ipcMain.handle('open-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: mt('openFolderTitle'),
    properties: ['openDirectory'],
  });
  if (canceled || !filePaths.length) return null;
  if (openedFolderRoot && openedFolderRoot !== filePaths[0]) {
    forgetKnownUnder(openedFolderRoot);
  }
  openedFolderRoot = filePaths[0];
  return scanAndRemember(openedFolderRoot);
});

ipcMain.handle('rescan-folder', () => {
  if (!openedFolderRoot) return null;
  return scanAndRemember(openedFolderRoot);
});

ipcMain.handle('read-folder-file', (_event, filePath) => {
  if (!WORKSPACE_EXT.test(filePath || '')) throw new Error(mt('onlyDslJsonOpen'));
  if (!openedFolderRoot || !isInsideFolder(openedFolderRoot, filePath)) {
    throw new Error(mt('notInFolder'));
  }
  rememberKnown(filePath);
  return { filePath, content: readWorkspaceFile(filePath) };
});

ipcMain.handle('read-file-path', (_event, filePath) => {
  if (!WORKSPACE_EXT.test(filePath || '')) throw new Error(mt('onlyDslJsonOpen'));
  if (!isKnownPath(filePath)) throw new Error(mt('pathNotAllowed'));
  return { filePath, content: readWorkspaceFile(filePath) };
});

ipcMain.handle('get-recents', () => getRecents());
ipcMain.handle('remember-recent', (_event, filePath) => addRecent(filePath));
ipcMain.handle('import-recents', (_event, list) => importLegacyRecents(list));

// ------------------------------------------------------------- watcher
// Watch the parent directories, not the files themselves: an external
// editor saving atomically (write temp + rename over, VS Code style)
// replaces the inode, and a file watcher would silently stop seeing
// further edits. A directory watch survives the rename. Included files
// are watched too, so editing a fragment re-parses the workspace.
let watchState = null; // {filePath, deps, watchers: [], generation}
let watchTimer = null;
let watchGeneration = 0;
// Content we just wrote ourselves: the watcher must not treat our own
// save as an external change (save/watcher race).
const recentlySaved = new Map(); // resolved filePath -> {content, at}

function armWatchers() {
  if (!watchState) return;
  for (const watcher of watchState.watchers) {
    try { watcher.close(); } catch {}
  }
  watchState.watchers = [];
  const generation = watchState.generation;
  const byDir = new Map(); // dir -> Set of basenames
  const targets = [watchState.filePath, ...watchState.deps].filter(Boolean);
  for (const target of targets) {
    const dir = path.dirname(path.resolve(target));
    if (!byDir.has(dir)) byDir.set(dir, new Set());
    byDir.get(dir).add(path.basename(target));
  }
  for (const [dir, names] of byDir) {
    try {
      const watcher = fs.watch(dir, (_event, filename) => {
        if (filename && !names.has(String(filename))) return;
        scheduleWatchCheck(generation);
      });
      watcher.on('error', () => {
        // Directory replaced/removed: re-arm shortly if still current.
        setTimeout(() => {
          if (watchState && watchState.generation === generation) armWatchers();
        }, 1000);
      });
      watchState.watchers.push(watcher);
    } catch { /* directory gone; a later watch-file call re-arms */ }
  }
}

function scheduleWatchCheck(generation, attempt = 0) {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    if (!watchState || watchState.generation !== generation) return;
    const { filePath } = watchState;
    let content;
    try {
      content = readTextFileLimited(filePath, MAX_FILE_BYTES);
    } catch (e) {
      if (e.code === 'too-large' || e.code === 'binary' || e.code === 'not-file') {
        // Never push an oversized/binary file through IPC.
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('file-changed', {
            filePath,
            error: e.code === 'too-large'
              ? mt('fileTooLarge', { limit: MAX_FILE_BYTES / 1024 / 1024 })
              : mt('unsupportedFile', { name: path.basename(filePath) }),
          });
        }
        return;
      }
      // Temporarily missing mid-rename: retry a few times.
      if (attempt < 5) scheduleWatchCheck(generation, attempt + 1);
      return;
    }
    const saved = recentlySaved.get(path.resolve(filePath));
    const ownSave = saved && saved.content === content &&
      Date.now() - saved.at < 10000;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const depsSig = dependencySignature(watchState.deps);
    const depsChanged = depsSig !== watchState.depsSig;
    watchState.depsSig = depsSig;
    if (!ownSave && content !== watchState.lastContent) {
      watchState.lastContent = content;
      mainWindow.webContents.send('file-changed', { filePath, content });
    } else if (depsChanged) {
      // Main file unchanged but an included file changed.
      watchState.lastContent = content;
      mainWindow.webContents.send('dependency-changed', { filePath });
    } else {
      watchState.lastContent = content;
    }
  }, 250);
}

/** Called after each parse with the files the workspace includes. */
function updateWatchDependencies(deps, generation) {
  if (!watchState) return;
  // A stale parse finishing late must not rewind the watched deps.
  if (generation !== undefined && generation < watchDepsGeneration) return;
  if (generation !== undefined) watchDepsGeneration = generation;
  const next = [...new Set((deps || []).map(d => path.resolve(d)))]
    .filter(d => d !== path.resolve(watchState.filePath));
  const current = watchState.deps;
  if (next.length === current.length && next.every(d => current.includes(d))) return;
  watchState.deps = next;
  watchState.depsSig = dependencySignature(next);
  armWatchers();
}

ipcMain.handle('watch-file', (_event, filePath) => {
  clearTimeout(watchTimer);
  if (watchState) {
    for (const watcher of watchState.watchers) {
      try { watcher.close(); } catch {}
    }
    watchState = null;
  }
  if (!filePath || !WORKSPACE_EXT.test(filePath) || !isKnownPath(filePath)) {
    return false;
  }
  let lastContent = null;
  try { lastContent = readTextFileLimited(filePath, MAX_FILE_BYTES); } catch {}
  watchState = {
    filePath, deps: [], depsSig: dependencySignature([]), watchers: [],
    generation: ++watchGeneration, lastContent,
  };
  armWatchers();
  return watchState.watchers.length > 0;
});

ipcMain.handle('save-file', async (_event, filePath, content) => {
  checkSourceSize(content);
  let target = filePath;
  if (target && !isWritablePath(target)) target = null; // force the dialog
  if (!target) {
    const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
      title: mt('saveDslTitle'),
      defaultPath: 'workspace.dsl',
      filters: [{ name: 'Structurizr DSL', extensions: ['dsl', 'json', 'txt'] }],
    });
    if (canceled || !chosen) return null;
    target = WORKSPACE_EXT.test(chosen) ? chosen : `${chosen}.dsl`;
  }
  if (!WORKSPACE_EXT.test(target)) throw new Error(mt('onlyDslJsonSave'));
  rememberKnown(target);
  recentlySaved.set(path.resolve(target), { content, at: Date.now() });
  if (recentlySaved.size > 20) recentlySaved.delete(recentlySaved.keys().next().value);
  atomicWriteFileSync(target, content);
  // Refresh the timestamp after the write so the watcher echo of our
  // own atomic rename is still recognised as ours.
  recentlySaved.set(path.resolve(target), { content, at: Date.now() });
  if (watchState && path.resolve(watchState.filePath) === path.resolve(target)) {
    watchState.lastContent = content;
  }
  addRecent(target);
  return target;
});

let exportInFlight = false;
ipcMain.handle('export', async (_event, formatName, source, filePath, viewKey, manualLayouts) => {
  if (exportInFlight) throw new Error(mt('exportInProgress'));
  // Own-property lookup only: 'constructor'/'__proto__' are not formats.
  const format = typeof formatName === 'string' &&
    Object.prototype.hasOwnProperty.call(FORMATS, formatName)
    ? FORMATS[formatName] : null;
  if (!format) throw new Error(mt('unknownFormat', { format: formatName }));
  exportInFlight = true;
  try {
    return await exportOnce(format, formatName, source, filePath, viewKey, manualLayouts);
  } finally {
    exportInFlight = false;
  }
});

async function exportOnce(format, formatName, source, filePath, viewKey, manualLayouts) {
  checkSourceSize(source);
  const basePath = allowedBasePath(filePath);
  // Same preparation as the displayed diagram: clamped styles, the
  // synthetic components view when the file has no views, deployment
  // normalization and the manual layout the user arranged on screen.
  const workspace = ensureSyntheticView(
    clampStyles(parseWorkspaceTracked(source, basePath,
      confinementOptions(basePath)).workspace), currentLang);
  const view = workspace.views.find(v => v.key === viewKey) || workspace.views[0];
  if (format.perView && !view) throw new Error(mt('noViewExport'));
  let content;
  if (formatName === 'svg') {
    let resolved = resolveView(workspace, view);
    if (view.type === 'deployment') resolved = normalizeDeploymentResolved(resolved);
    const manual = sanitizeManualLayouts(manualLayouts)[view.key];
    content = applyFontSizes(
      await renderSvg(workspace, view, resolved, manual),
      workspace, resolved.elements);
  } else {
    content = await format.fn(workspace, view);
  }
  const base = (basePath ? path.basename(basePath).replace(/\.(dsl|json|txt)$/i, '')
    : 'workspace').replace(/[^\w.-]+/g, '_');
  const safeViewKey = String(view ? view.key : '').replace(/[^\w.-]+/g, '_');
  const defaultName = format.perView
    ? `${base}-${safeViewKey}.${format.ext}` : `${base}.${format.ext}`;
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: mt('exportTitle', { format: formatName }),
    defaultPath: defaultName,
    filters: [{ name: formatName.toUpperCase(), extensions: [format.ext] }],
  });
  if (canceled || !chosen) return null;
  const target = chosen.toLowerCase().endsWith(`.${format.ext}`)
    ? chosen : `${chosen}.${format.ext}`;
  atomicWriteFileSync(target, content);
  return target;
}

ipcMain.handle('save-binary', async (_event, defaultName, base64) => {
  // PNG export only: fixed extension, sanitized name, size/magic check.
  const safeName = path.basename(String(defaultName || 'diagram.png'))
    .replace(/[^\w.-]+/g, '_').replace(/\.png$/i, '') + '.png';
  if (typeof base64 !== 'string' || base64.length > 64 * 1024 * 1024) {
    throw new Error(mt('fileTooLarge', { limit: 48 }));
  }
  const buffer = Buffer.from(base64, 'base64');
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(pngMagic)) {
    throw new Error(mt('unsupportedFile', { name: safeName }));
  }
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: mt('saveImageTitle'),
    defaultPath: safeName,
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  if (canceled || !chosen) return null;
  const target = chosen.toLowerCase().endsWith('.png') ? chosen : `${chosen}.png`;
  atomicWriteFileSync(target, buffer);
  return target;
});

ipcMain.handle('export-problems-csv', async (_event, items, file) => {
  // Narrow handler: the renderer sends problem items, main builds the
  // CSV itself (no arbitrary content), the user picks the target in a
  // save dialog, and the file is not added to recents/known paths.
  if (!Array.isArray(items) || !items.length) {
    throw new Error(mt('noProblemsExport'));
  }
  if (items.length > MAX_PROBLEMS) {
    throw new Error(mt('problemsExportTooLarge'));
  }
  const normalized = items.map(normalizeProblem);
  const fileLabel = typeof file === 'string' ? file.slice(0, 1024) : '';
  const content = buildProblemsCsv(normalized, fileLabel);
  if (Buffer.byteLength(content, 'utf8') > MAX_CSV_BYTES) {
    throw new Error(mt('problemsExportTooLarge'));
  }
  const { canceled, filePath: chosen } = await dialog.showSaveDialog(mainWindow, {
    title: mt('exportProblemsCsvTitle'),
    defaultPath: problemsCsvDefaultName(fileLabel),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !chosen) return null;
  const target = chosen.toLowerCase().endsWith('.csv') ? chosen : `${chosen}.csv`;
  atomicWriteFileSync(target, content);
  return target;
});

ipcMain.handle('open-dropped', async (_event, filePath) => {
  // The renderer can call this with any string, so a drop is only
  // honoured for an existing .dsl/.json file or a non-system folder
  // (no roots, home itself, hidden configs, .txt). A real OS drop of
  // a workspace file/folder passes; openDropped('/') does not.
  const verdict = validateDroppedPath(filePath, { homeDir: app.getPath('home') });
  if (!verdict.ok) throw new Error(mt('dropOnly'));
  if (verdict.kind === 'folder') {
    if (openedFolderRoot && openedFolderRoot !== filePath) {
      forgetKnownUnder(openedFolderRoot);
    }
    openedFolderRoot = filePath;
    return { kind: 'folder', data: await scanAndRemember(filePath) };
  }
  rememberKnown(filePath);
  return { kind: 'file', filePath, content: readWorkspaceFile(filePath) };
});

ipcMain.handle('load-example', (_event, name) => {
  if (!['getting-started', 'big-bank'].includes(name)) throw new Error(mt('unknownExample', { name }));
  const file = path.join(__dirname, '..', '..', 'examples', `${name}.dsl`);
  rememberKnown(file);
  return { filePath: file, content: readTextFileLimited(file, MAX_FILE_BYTES) };
});

// ------------------------------------------------------------- updates
let pendingUpdate = null;

let updateCheckInFlight = null;
let updateCheckManual = false;
async function runUpdateCheck(manual) {
  // Concurrent checks coalesce: a second caller must not overwrite
  // pendingUpdate with a stale result or leave the status hanging.
  if (manual) updateCheckManual = true;
  if (updateCheckInFlight) return updateCheckInFlight;
  updateCheckInFlight = (async () => {
    let result;
    try {
      result = await updater.checkForUpdate(
        app.getVersion(), process.platform, process.arch, undefined,
        { isAppImage: !!process.env.APPIMAGE });
    } catch (e) {
      result = { status: 'error', messageKey: 'updateCheckFailedDetail',
        messageParams: { detail: e.message },
        message: `Update check failed: ${e.message}` };
    }
    // Clear any stale pending update: only a fresh update-available
    // with a downloadable asset may be installed.
    pendingUpdate = (result.status === 'update-available' && result.asset)
      ? result : null;
    const wasManual = updateCheckManual;
    updateCheckManual = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-status',
        { ...result, manual: wasManual });
    }
    return result;
  })();
  try {
    return await updateCheckInFlight;
  } finally {
    updateCheckInFlight = null;
  }
}

ipcMain.handle('app-version', () => app.getVersion());
ipcMain.handle('check-update', () => runUpdateCheck(true));

let installingUpdate = false;

/** Spawn detached, but surface an immediate spawn failure. */
function spawnDetached(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      detached: true, stdio: 'ignore',
      env: env ? { ...process.env, ...env } : process.env,
    });
    let settled = false;
    child.on('error', (e) => {
      if (!settled) { settled = true; reject(e); }
    });
    setTimeout(() => {
      if (!settled) { settled = true; child.unref(); resolve(); }
    }, 400);
  });
}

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
  let willQuit = false;
  // Unpredictable private download directory (mkdtemp): a predictable
  // temp path could be pre-planted as a symlink by another local user.
  let downloadDir = null;
  try {
    downloadDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'dslviewer-update-'));
    const file = await updater.downloadAsset(pendingUpdate.asset, downloadDir, sendProgress);

    if (process.platform === 'win32') {
      await spawnDetached(file);
      pendingUpdate = null;
      willQuit = true;
      setTimeout(() => app.quit(), 500);
      return { action: 'installer-started', message: mt('installerStarted') };
    }
    if (process.platform === 'linux' && process.env.APPIMAGE) {
      const target = process.env.APPIMAGE;
      const backup = `${target}.bak`;
      fs.chmodSync(file, 0o755);
      // Keep the previous AppImage as .bak for rollback, replace
      // atomically, and restore the backup if the new one won't start.
      try { fs.copyFileSync(target, backup); } catch {}
      const staged = `${target}.new-${crypto.randomBytes(6).toString('hex')}`;
      try { fs.renameSync(file, staged); }
      catch (e) {
        if (e.code !== 'EXDEV') throw e;
        fs.copyFileSync(file, staged);
        fs.chmodSync(staged, 0o755);
      }
      fs.renameSync(staged, target);
      // Release the single-instance lock before spawning the new
      // AppImage, or it would see this instance, forward to it and
      // quit — and then this instance quits too, leaving no app.
      // The env flag also makes the new instance retry the lock for
      // a few seconds in case we have not exited yet.
      try { app.releaseSingleInstanceLock(); } catch {}
      try {
        await spawnDetached(target, { DSLVIEWER_UPDATE_RELAUNCH: '1' });
      } catch (e) {
        try { fs.copyFileSync(backup, target); fs.chmodSync(target, 0o755); } catch {}
        throw e;
      }
      pendingUpdate = null;
      willQuit = true;
      setTimeout(() => app.quit(), 500);
      return { action: 'appimage-replaced', message: mt('appimageReplaced') };
    }
    // macOS (.dmg) and Linux without AppImage: open the package for the user.
    const openError = await shell.openPath(file);
    if (openError) throw new Error(openError);
    pendingUpdate = null;
    return {
      action: 'package-opened',
      message: process.platform === 'darwin'
        ? mt('dmgOpened')
        : mt('packageOpened', { path: file }),
    };
  } catch (e) {
    if (downloadDir) {
      try { fs.rmSync(downloadDir, { recursive: true, force: true }); } catch {}
    }
    // Localize updater errors by their message key; anything else is
    // wrapped so the renderer never shows a raw Czech string in EN/HR.
    if (e && e.messageKey && MAIN_I18N.en[e.messageKey]) {
      throw new Error(mt(e.messageKey, e.messageParams || {}));
    }
    throw new Error(mt('updateInstallFailed', { detail: e.message }));
  } finally {
    // Never leave the flow wedged: only a successful hand-off that is
    // about to quit keeps the flag set.
    if (!willQuit) installingUpdate = false;
  }
});

// ------------------------------------------------- file association
// .dsl association (package.json fileAssociations): the OS passes the
// path via argv (Windows/Linux), the macOS open-file event, or a second
// instance invocation, which the single-instance lock forwards here.
let pendingOpenPath = null;
function extractFileArg(argv) {
  for (const arg of (argv || []).slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    if (!WORKSPACE_EXT.test(arg)) continue;
    try {
      if (fs.statSync(arg).isFile()) return path.resolve(arg);
    } catch {}
  }
  return null;
}
function openPathInWindow(filePath) {
  if (!filePath || !WORKSPACE_EXT.test(filePath)) return;
  rememberKnown(filePath);
  if (mainWindow && !mainWindow.isDestroyed() &&
      !mainWindow.webContents.isLoading()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('open-path', filePath);
  } else {
    pendingOpenPath = filePath;
  }
}

let appStarted = false;
function startApp() {
  if (appStarted) return;
  appStarted = true;
  app.on('second-instance', (_event, argv) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    openPathInWindow(extractFileArg(argv));
  });
  // macOS: must be registered before ready to catch the launch file.
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    openPathInWindow(filePath);
  });
  app.whenReady().then(() => {
    createWindow();
    openPathInWindow(extractFileArg(process.argv));
    // Automatic check shortly after start, then every 6 hours.
    setTimeout(() => runUpdateCheck(false), 5000);
    setInterval(() => runUpdateCheck(false), 6 * 60 * 60 * 1000);
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}
if (app.requestSingleInstanceLock()) {
  startApp();
} else if (process.env.DSLVIEWER_UPDATE_RELAUNCH === '1') {
  // We are the freshly installed AppImage and the old instance may
  // not have released the lock yet: retry briefly instead of
  // forwarding to it and quitting.
  let attempts = 0;
  const retry = setInterval(() => {
    attempts += 1;
    if (app.requestSingleInstanceLock()) {
      clearInterval(retry);
      startApp();
    } else if (attempts >= 20) {
      clearInterval(retry);
      app.quit();
    }
  }, 250);
} else {
  app.quit();
}
