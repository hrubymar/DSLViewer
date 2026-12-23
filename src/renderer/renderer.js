'use strict';
const $ = (id) => document.getElementById(id);
const editor = $('editor');
let currentFile = null;
let currentViews = [];
let currentViewKey = null;
let zoom = 1;
let parseTimer = null;

function setStatus(html) { $('status').innerHTML = html; }
function setDirty(dirty) { $('dirty').textContent = dirty ? '● neuloženo' : ''; }

function updateLineNumbers() {
  const count = editor.value.split('\n').length;
  $('line-numbers').textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
  $('line-numbers').scrollTop = editor.scrollTop;
}
editor.addEventListener('scroll', () => { $('line-numbers').scrollTop = editor.scrollTop; });
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart, selectionEnd } = editor;
    editor.setRangeText('    ', selectionStart, selectionEnd, 'end');
    scheduleParse();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(false); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); open(); }
});

async function parse() {
  updateLineNumbers();
  const { ok, result, error } = await window.api.parse(editor.value, currentFile);
  const problems = $('problems');
  if (!ok) {
    setStatus(`<span class="err">Chyba parsování: ${escapeHtml(error)}</span>`);
    problems.style.display = 'block';
    problems.innerHTML = `<div class="error">${escapeHtml(error)}</div>`;
    return;
  }
  currentViews = result.views;
  const select = $('view-select');
  const previous = currentViewKey;
  select.innerHTML = currentViews.map(v =>
    `<option value="${escapeHtml(v.key)}">${escapeHtml(v.title)} (${escapeHtml(v.type)})</option>`).join('');
  currentViewKey = currentViews.some(v => v.key === previous)
    ? previous : (currentViews[0] && currentViews[0].key);
  select.value = currentViewKey || '';
  showView();

  const items = [
    ...result.warnings.map(w => ({ severity: 'warning', message: `Řádek ${w.line}: ${w.message}` })),
    ...result.violations,
  ];
  if (items.length) {
    problems.style.display = 'block';
    problems.innerHTML = items.map(v =>
      `<div class="${v.severity}">[${v.severity}] ${escapeHtml(v.message)}</div>`).join('');
  } else {
    problems.style.display = 'none';
    problems.innerHTML = '';
  }
  setStatus(`${escapeHtml(result.name)} — ${result.stats.elements} prvků, ` +
    `${result.stats.relationships} vztahů, ${result.stats.views} pohledů` +
    (items.length ? `, ${items.length} nálezů` : ''));
  localStorage.setItem('draft', editor.value);
}

function showView() {
  const view = currentViews.find(v => v.key === currentViewKey);
  $('diagram-title').textContent = view ? view.title : 'Diagram (žádný pohled)';
  $('diagram').innerHTML = view ? view.svg : '<p style="color:#556;padding:20px">Přidej do DSL sekci views.</p>';
  applyZoom();
}
function applyZoom() {
  $('diagram').style.transform = `scale(${zoom})`;
  $('zoom-level').textContent = `${Math.round(zoom * 100)} %`;
}
function zoomFit() {
  const svg = $('diagram').querySelector('svg');
  if (!svg) return;
  const viewport = $('diagram-viewport');
  const w = Number(svg.getAttribute('width')) || 800;
  const h = Number(svg.getAttribute('height')) || 500;
  zoom = Math.min((viewport.clientWidth - 30) / w, (viewport.clientHeight - 30) / h, 1.4);
  applyZoom();
}

function scheduleParse() {
  setDirty(true);
  clearTimeout(parseTimer);
  parseTimer = setTimeout(parse, 350);
}
editor.addEventListener('input', scheduleParse);
$('view-select').addEventListener('change', (e) => { currentViewKey = e.target.value; showView(); zoomFit(); renderFileTree(); });
$('btn-zoom-in').addEventListener('click', () => { zoom = Math.min(zoom * 1.2, 4); applyZoom(); });
$('btn-zoom-out').addEventListener('click', () => { zoom = Math.max(zoom / 1.2, 0.1); applyZoom(); });
$('btn-zoom-fit').addEventListener('click', zoomFit);

async function open() {
  const file = await window.api.openFile();
  if (!file) return;
  currentFile = file.filePath;
  editor.value = file.content;
  $('file-name').textContent = currentFile;
  setDirty(false);
  await parse();
  zoomFit();
}
async function save(as) {
  const target = await window.api.saveFile(as ? null : currentFile, editor.value);
  if (target) {
    currentFile = target;
    $('file-name').textContent = target;
    setDirty(false);
    setStatus(`Uloženo: ${escapeHtml(target)}`);
  }
}
$('btn-open').addEventListener('click', open);
$('btn-save').addEventListener('click', () => save(false));
$('example-select').addEventListener('change', async (e) => {
  if (!e.target.value) return;
  const example = await window.api.loadExample(e.target.value);
  currentFile = null;
  editor.value = example.content;
  $('file-name').textContent = `${e.target.value}.dsl (příklad)`;
  e.target.value = '';
  setDirty(false);
  await parse();
  zoomFit();
});

async function exportPng() {
  const view = currentViews.find(v => v.key === currentViewKey);
  if (!view) return;
  const blob = new Blob([view.svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = img.width * scale;
  canvas.height = img.height * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(url);
  const base64 = canvas.toDataURL('image/png').split(',')[1];
  const saved = await window.api.saveBinary(`${view.key}.png`, base64);
  if (saved) setStatus(`Exportováno: ${escapeHtml(saved)}`);
}

async function doExport(format) {
  if (!format) return;
  try {
    if (format === 'png') { await exportPng(); return; }
    const saved = await window.api.exportDiagram(format, editor.value, currentFile, currentViewKey);
    if (saved) setStatus(`Exportováno: ${escapeHtml(saved)}`);
  } catch (e) {
    setStatus(`<span class="err">Export selhal: ${escapeHtml(e.message)}</span>`);
  }
}
$('export-select').addEventListener('change', (e) => {
  const format = e.target.value;
  e.target.value = '';
  doExport(format);
});

// ------------------------------------------------------------- folder
let folderData = null;

function renderFileTree() {
  const tree = $('file-tree');
  const query = $('folder-search').value.trim().toLowerCase();
  if (!folderData) { tree.innerHTML = ''; return; }
  const parts = [];
  let lastDir = null;
  for (const file of folderData.files) {
    const fileMatches = !query ||
      file.relativePath.toLowerCase().includes(query) ||
      (file.workspaceName || '').toLowerCase().includes(query);
    const matchingViews = file.views.filter(v =>
      !query || fileMatches || v.title.toLowerCase().includes(query) || v.key.toLowerCase().includes(query));
    if (!fileMatches && !matchingViews.length) continue;
    if (file.directory !== lastDir) {
      lastDir = file.directory;
      parts.push(`<div class="tree-dir">${escapeHtml(file.directory || folderData.root.split(/[\\/]/).pop())}</div>`);
    }
    const isActive = currentFile === file.filePath;
    parts.push(`<button class="tree-file${isActive ? ' active' : ''}" data-file="${escapeHtml(file.filePath)}">
      ${escapeHtml(file.name)}${file.isFragment ? ' <span class="ws-name">(include)</span>' : ''}
      ${file.workspaceName && !file.isFragment ? `<span class="ws-name">${escapeHtml(file.workspaceName)}</span>` : ''}
      ${file.isFragment && file.includedBy.length ? `<span class="ws-name">zahrnuto v ${escapeHtml(file.includedBy.join(', '))}</span>` : ''}
      ${file.error ? `<span class="file-error">${escapeHtml(file.error)}</span>` : ''}
    </button>`);
    if (matchingViews.length) {
      parts.push('<div class="tree-views">' + matchingViews.map(v =>
        `<button class="tree-view${isActive && currentViewKey === v.key ? ' active' : ''}"
           data-file="${escapeHtml(file.filePath)}" data-view="${escapeHtml(v.key)}"
           title="${escapeHtml(v.type)}">${escapeHtml(v.title)}</button>`).join('') + '</div>');
    }
  }
  tree.innerHTML = parts.length ? parts.join('')
    : '<div class="tree-dir">Žádné .dsl soubory</div>';
  tree.querySelectorAll('[data-file]').forEach(btn => {
    btn.addEventListener('click', () => openFolderFile(btn.dataset.file, btn.dataset.view || null));
  });
}

async function openFolderFile(filePath, viewKey) {
  try {
    const file = await window.api.readFolderFile(filePath);
    currentFile = file.filePath;
    editor.value = file.content;
    $('file-name').textContent = file.filePath;
    setDirty(false);
    if (viewKey) currentViewKey = viewKey;
    await parse();
    zoomFit();
    renderFileTree();
  } catch (e) {
    setStatus(`<span class="err">Nelze otevřít soubor: ${escapeHtml(e.message)}</span>`);
  }
}

async function openFolder() {
  const data = await window.api.openFolder();
  if (!data) return;
  folderData = data;
  $('sidebar').hidden = false;
  $('folder-name').textContent = data.root;
  $('folder-name').title = data.root;
  renderFileTree();
  setStatus(`Složka ${escapeHtml(data.root)}: ${data.files.length} DSL souborů.`);
  const first = data.files.find(f => f.name.toLowerCase() === 'workspace.dsl' && !f.directory)
    || data.files[0];
  if (first) openFolderFile(first.filePath, null);
}
$('btn-open-folder').addEventListener('click', openFolder);
$('btn-rescan').addEventListener('click', async () => {
  const data = await window.api.rescanFolder();
  if (data) { folderData = data; renderFileTree(); setStatus(`Složka znovu načtena: ${data.files.length} DSL souborů.`); }
});
$('btn-close-folder').addEventListener('click', () => {
  folderData = null;
  $('sidebar').hidden = true;
});
$('folder-search').addEventListener('input', renderFileTree);

// pan by dragging + ctrl/wheel zoom directly in the diagram
(() => {
  const viewport = $('diagram-viewport');
  let dragging = null;
  viewport.addEventListener('mousedown', (e) => {
    if (e.target.closest('#zoom-controls')) return;
    dragging = { x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    viewport.scrollLeft = dragging.left - (e.clientX - dragging.x);
    viewport.scrollTop = dragging.top - (e.clientY - dragging.y);
  });
  document.addEventListener('mouseup', () => { dragging = null; });
  viewport.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoom = Math.min(4, Math.max(0.1, zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
    applyZoom();
  }, { passive: false });
})();

// ------------------------------------------------------------- settings
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const choice = localStorage.getItem('theme') || 'system';
  const effective = choice === 'system' ? (themeMedia.matches ? 'dark' : 'light') : choice;
  document.body.dataset.theme = effective;
  document.querySelectorAll('input[name="theme"]').forEach(radio => {
    radio.checked = radio.value === choice;
  });
}
themeMedia.addEventListener('change', applyTheme);
document.querySelectorAll('input[name="theme"]').forEach(radio => {
  radio.addEventListener('change', () => {
    localStorage.setItem('theme', radio.value);
    applyTheme();
  });
});
function openSettings(tab) {
  $('settings-overlay').hidden = false;
  if (tab) switchSettingsTab(tab);
}
function switchSettingsTab(tab) {
  document.querySelectorAll('.settings-tab').forEach(btn =>
    btn.classList.toggle('active', btn.dataset.tab === tab));
  $('settings-general').hidden = tab !== 'general';
  $('settings-version').hidden = tab !== 'version';
}
document.querySelectorAll('.settings-tab').forEach(btn =>
  btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab)));
$('btn-settings').addEventListener('click', () => openSettings('general'));
$('btn-close-settings').addEventListener('click', () => { $('settings-overlay').hidden = true; });
$('settings-overlay').addEventListener('click', (e) => {
  if (e.target === $('settings-overlay')) $('settings-overlay').hidden = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('settings-overlay').hidden = true;
  if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); openSettings('general'); }
});
$('btn-settings-check').addEventListener('click', async () => {
  $('settings-update-status').textContent = 'Kontroluji aktualizace…';
  await window.api.checkUpdate();
});
$('btn-settings-install').addEventListener('click', async () => {
  $('btn-settings-install').disabled = true;
  $('settings-update-status').textContent = 'Stahuji aktualizaci…';
  try {
    const result = await window.api.installUpdate();
    $('settings-update-status').textContent = result.message;
    $('btn-settings-install').hidden = true;
  } catch (e) {
    $('btn-settings-install').disabled = false;
    $('settings-update-status').textContent = `Aktualizace selhala: ${e.message}`;
  }
});
applyTheme();

// ------------------------------------------------------------- updates
let updateAvailable = false;
function showUpdateBanner(text, canInstall) {
  $('update-text').textContent = text;
  $('btn-install-update').style.display = canInstall ? '' : 'none';
  $('btn-install-update').disabled = false;
  $('update-banner').hidden = false;
}
window.api.onUpdateStatus((status) => {
  const versionStatus = $('settings-update-status');
  if (status.status === 'update-available') {
    versionStatus.textContent = `Je dostupná nová verze ${status.latestVersion} (máš ${status.currentVersion}).` +
      (status.asset ? '' : ' ' + (status.message || ''));
    $('btn-settings-install').hidden = !status.asset;
    $('btn-settings-install').disabled = false;
  } else if (status.status === 'up-to-date') {
    versionStatus.textContent = `Máš nejnovější verzi (${status.currentVersion}).`;
    $('btn-settings-install').hidden = true;
  } else if (status.manual || status.status === 'error') {
    versionStatus.textContent = status.message || 'Kontrola verze selhala.';
  }
  if (status.status === 'update-available') {
    updateAvailable = true;
    showUpdateBanner(
      `Je dostupná nová verze ${status.latestVersion} (máš ${status.currentVersion}).` +
      (status.asset ? '' : ' ' + (status.message || '')),
      !!status.asset);
  } else if (status.manual) {
    if (status.status === 'up-to-date') setStatus(`Máš nejnovější verzi (${status.currentVersion}).`);
    else setStatus(`<span class="err">${escapeHtml(status.message || 'Kontrola verze selhala.')}</span>`);
  }
});
window.api.onUpdateProgress((percent) => {
  $('update-text').textContent = `Stahuji aktualizaci… ${percent} %`;
  $('settings-update-status').textContent = `Stahuji aktualizaci… ${percent} %`;
});
$('btn-update').addEventListener('click', async () => {
  setStatus('Kontroluji aktualizace…');
  await window.api.checkUpdate();
});
$('btn-dismiss-update').addEventListener('click', () => { $('update-banner').hidden = true; });
$('btn-install-update').addEventListener('click', async () => {
  $('btn-install-update').disabled = true;
  $('update-text').textContent = 'Stahuji aktualizaci…';
  try {
    const result = await window.api.installUpdate();
    $('update-text').textContent = result.message;
    $('btn-install-update').style.display = 'none';
  } catch (e) {
    $('btn-install-update').disabled = false;
    $('update-text').textContent = `Aktualizace selhala: ${e.message}`;
  }
});

window.api.onMenu((action) => {
  if (action === 'open') open();
  else if (action === 'open-folder') openFolder();
  else if (action === 'save') save(false);
  else if (action === 'save-as') save(true);
  else if (action.startsWith('example:')) {
    $('example-select').value = action.slice(8);
    $('example-select').dispatchEvent(new Event('change'));
  } else if (action.startsWith('export:')) doExport(action.slice(7));
  else if (action === 'zoom-in') $('btn-zoom-in').click();
  else if (action === 'zoom-out') $('btn-zoom-out').click();
  else if (action === 'zoom-fit') zoomFit();
  else if (action === 'check-update') $('btn-update').click();
});

// draggable divider
$('divider').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const pane = document.querySelector('.editor-pane');
  const move = (ev) => { pane.style.width = `${Math.max(280, ev.clientX)}px`; };
  const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
});

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

(async () => {
  try {
    const version = await window.api.appVersion();
    $('version-badge').textContent = 'v' + version;
    $('settings-current-version').textContent = version;
  } catch {}
  const draft = localStorage.getItem('draft');
  if (draft) {
    editor.value = draft;
    $('file-name').textContent = 'workspace.dsl (rozpracováno)';
  } else {
    const example = await window.api.loadExample('big-bank');
    editor.value = example.content;
    $('file-name').textContent = 'big-bank.dsl (příklad)';
  }
  await parse();
  zoomFit();
})();
