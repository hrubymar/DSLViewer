'use strict';
const $ = (id) => document.getElementById(id);
const editor = $('editor');
let currentFile = null;
let currentViews = [];
let currentModel = { elements: [], relationships: [] };
let panelSelection = null; // {kind:'element'|'relationship'|'view', id}
const collapsedSections = loadJsonSetSafe('collapsedSections');
let currentViewKey = null;
let zoom = 1;
let parseTimer = null;
let currentDocumentation = null;
let isDirty = false;
let problemsItems = [];
let problemsFilter = 'all';
let appVersion = '';
let updateVersion = null;
let lastStats = null;

function setStatus(html) { $('status').innerHTML = html; }
function setDirty(dirty) {
  isDirty = dirty;
  $('dirty').textContent = dirty ? '● neuloženo' : '';
}

// ------------------------------------------------- syntax highlighting
const DSL_KEYWORDS = new Set(('workspace model views configuration archetypes group person ' +
  'softwaresystem container component deploymentenvironment deploymentnode infrastructurenode ' +
  'containerinstance softwaresysteminstance deploymentgroup element systemlandscape systemcontext ' +
  'deployment dynamic filtered custom image include exclude autolayout animation title description ' +
  'styles element relationship tags tag technology url properties perspectives healthcheck ' +
  'impliedrelationships enterprise terminology branding themes theme defaultview docs decisions').split(' '));
function tokenizeLine(line) {
  const pattern = new RegExp(
    '("[^"]*")' +                      // string
    '|(//.*$|#.*$)' +                  // comment
    '|(![A-Za-z]+)' +                  // directive
    '|(--[A-Za-z]+->|->)' +            // arrow
    '|\\b([A-Za-z][A-Za-z0-9]*)\\b', 'gm');
  const segments = [];
  let last = 0;
  for (const m of line.matchAll(pattern)) {
    if (m.index > last) segments.push({ start: last, end: m.index, cls: '' });
    const [match, str, comment, directive, arrow, word] = m;
    const cls = str ? 'tok-str' : comment ? 'tok-com' : directive ? 'tok-dir'
      : arrow ? 'tok-arrow'
      : (word && DSL_KEYWORDS.has(word.toLowerCase())) ? 'tok-kw' : '';
    segments.push({ start: m.index, end: m.index + match.length, cls });
    last = m.index + match.length;
  }
  if (last < line.length) segments.push({ start: last, end: line.length, cls: '' });
  return segments;
}
// decorations: Map lineIndex -> [{start, end, cls}] in visible-text coords
function highlightDsl(source, decorations) {
  return source.split('\n').map((line, lineIndex) => {
    const decos = (decorations && decorations.get(lineIndex)) || [];
    let out = '';
    for (const seg of tokenizeLine(line)) {
      // split the token segment at decoration boundaries
      const cuts = new Set([seg.start, seg.end]);
      for (const d of decos) {
        if (d.start > seg.start && d.start < seg.end) cuts.add(d.start);
        if (d.end > seg.start && d.end < seg.end) cuts.add(d.end);
      }
      const points = [...cuts].sort((a, b) => a - b);
      for (let i = 0; i + 1 < points.length; i++) {
        const [a, b] = [points[i], points[i + 1]];
        if (a === b) continue;
        const deco = decos.find(d => a >= d.start && b <= d.end);
        const cls = [seg.cls, deco ? deco.cls : ''].filter(Boolean).join(' ');
        const text = escapeHtml(line.slice(a, b));
        out += cls ? `<span class="${cls}">${text}</span>` : text;
      }
    }
    return out;
  }).join('\n');
}
function syncHighlightScroll() {
  // transform, not scrollTop: the highlight layer's scrollHeight is
  // smaller than the textarea's, so scrollTop clamps near the file end
  // and the two layers drift apart (doubled text)
  $('highlight-code').style.transform =
    `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
}
// editor decorations state (phase 3): current line, find matches, brackets
let findMatches = [];
let findCurrent = -1;
function editorDecorations() {
  const decorations = new Map();
  const add = (offset, length, cls) => {
    const before = editor.value.slice(0, offset);
    const lineIndex = before.split('\n').length - 1;
    const column = offset - (before.lastIndexOf('\n') + 1);
    if (!decorations.has(lineIndex)) decorations.set(lineIndex, []);
    decorations.get(lineIndex).push({ start: column, end: column + length, cls });
  };
  findMatches.forEach((m, i) =>
    add(m.start, m.end - m.start, i === findCurrent ? 'find-current' : 'find-match'));
  for (const pos of bracketPairPositions()) add(pos, 1, 'bracket-match');
  return decorations;
}
function bracketPairPositions() {
  const pos = editor.selectionStart || 0;
  const text = editor.value;
  const pairs = { '{': '}', '}': '{', '(': ')', ')': '(', '[': ']', ']': '[' };
  for (const at of [pos - 1, pos]) {
    const ch = text[at];
    if (!ch || !pairs[ch]) continue;
    const forward = '{(['.includes(ch);
    let depth = 0;
    for (let i = at; forward ? i < text.length : i >= 0; i += forward ? 1 : -1) {
      if (text[i] === ch) depth++;
      else if (text[i] === pairs[ch]) {
        depth--;
        if (!depth) return [at, i];
      }
    }
  }
  return [];
}
function currentLineIndex() {
  return editor.value.slice(0, editor.selectionStart || 0).split('\n').length - 1;
}
function updateHighlight() {
  const visible = visibleLines();
  const highlighted = highlightDsl(editor.value, editorDecorations()).split('\n');
  const current = currentLineIndex();
  $('highlight-code').innerHTML = highlighted.map((html, i) => {
    const orig = visible[i] ? visible[i].orig : i + 1;
    const diags = lineDiagnostics.get(orig) || [];
    const cls = diags.some(d => d.severity === 'error') ? 'line-error'
      : diags.length ? 'line-warning'
      : i === current ? 'line-current' : '';
    return cls ? `<span class="${cls}">${html || ' '}</span>` : html;
  }).join('\n') + '\n';
  syncHighlightScroll();
}
let highlightFrame = 0;
function scheduleHighlight() {
  if (highlightFrame) return;
  highlightFrame = requestAnimationFrame(() => {
    highlightFrame = 0;
    updateHighlight();
    // move the gutter current-line marker without re-rendering the gutter
    const current = currentLineIndex();
    $('gutter').querySelectorAll('.gutter-row').forEach((row, i) =>
      row.classList.toggle('current', i === current));
  });
}

// ------------------------------------------------------ recent files
function rememberRecent(filePath) {
  if (!filePath) return;
  let recent = [];
  try { recent = JSON.parse(localStorage.getItem('recentFiles') || '[]'); } catch {}
  recent = [filePath, ...recent.filter(f => f !== filePath)].slice(0, 10);
  localStorage.setItem('recentFiles', JSON.stringify(recent));
  renderRecent();
}
function recentFiles() {
  try { return JSON.parse(localStorage.getItem('recentFiles') || '[]'); } catch { return []; }
}
function renderRecent() {
  const recent = recentFiles();
  $('recent-menu').innerHTML = recent.length
    ? recent.map(f => `<button data-recent="${escapeHtml(f)}" title="${escapeHtml(f)}">${escapeHtml(f.split(/[\\/]/).pop())}</button>`).join('')
    : '<div class="menu-empty">Žádné nedávné soubory</div>';
  $('recent-menu').querySelectorAll('[data-recent]').forEach(btn =>
    btn.addEventListener('click', () => { closeMenus(); openRecentFile(btn.dataset.recent); }));
  $('welcome-recent').innerHTML = recent.length
    ? recent.map(f => `<button data-recent="${escapeHtml(f)}" title="${escapeHtml(f)}">${escapeHtml(f)}</button>`).join('')
    : '<div class="welcome-empty">Zatím žádné nedávné soubory.</div>';
  $('welcome-recent').querySelectorAll('[data-recent]').forEach(btn =>
    btn.addEventListener('click', () => openRecentFile(btn.dataset.recent)));
}
async function openRecentFile(filePath) {
  if (!confirmDiscard()) return;
  try {
    const file = await window.api.readFilePath(filePath);
    currentFile = file.filePath;
    hideWelcome();
    setEditorSource(file.content);
    $('file-name').textContent = currentFile;
    setDirty(false);
    rememberRecent(currentFile);
    window.api.watchFile(currentFile);
    await parse();
    zoomFit();
  } catch (err) {
    setStatus(`<span class="err">${escapeHtml(err.message)}</span>`);
  }
}

// ------------------------------------------- documentation / ADR view
function renderMarkdown(md) {
  const lines = String(md || '').split('\n');
  const out = [];
  let inCode = false, inList = false;
  const inline = (text) => escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  for (const line of lines) {
    if (line.startsWith('```')) {
      out.push(inCode ? '</pre>' : '<pre>');
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(escapeHtml(line)); continue; }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      if (inList) { out.push('</ul>'); inList = false; }
      const level = Math.min(heading[1].length + 1, 4);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const item = line.match(/^\s*[-*]\s+(.+)$/);
    if (item) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${inline(item[1])}</li>`);
      continue;
    }
    if (inList) { out.push('</ul>'); inList = false; }
    if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (inList) out.push('</ul>');
  if (inCode) out.push('</pre>');
  return out.join('\n');
}
function openDocs() {
  const docs = currentDocumentation;
  const parts = [];
  if (!docs || (!(docs.sections || []).length && !(docs.decisions || []).length)) {
    parts.push('<p>Workspace nemá importovanou dokumentaci. Přidej do DSL ' +
      '<code>!docs &lt;adresář&gt;</code> nebo <code>!decisions &lt;adresář&gt;</code>.</p>');
  }
  for (const section of (docs && docs.sections) || []) {
    parts.push(renderMarkdown(section.content));
  }
  for (const decision of (docs && docs.decisions) || []) {
    parts.push(`<h2>${escapeHtml(decision.id)}. ${escapeHtml(decision.title)}</h2>` +
      `<p><span class="decision-status">${escapeHtml(decision.status)}</span>` +
      (decision.date ? ` · ${escapeHtml(decision.date)}` : '') + '</p>' +
      renderMarkdown(decision.content));
  }
  $('docs-content').innerHTML = parts.join('\n');
  $('docs-overlay').hidden = false;
}

// ------------------------------------------- editor folding + diagnostics
let fullSource = '';
let foldedStarts = new Set();
let lineDiagnostics = new Map(); // origLine -> [{severity, message}]

function computeFoldRanges(source) {
  const ranges = new Map(); // startLine(1-based) -> endLine
  const stack = [];
  const lines = source.split('\n');
  lines.forEach((raw, index) => {
    const line = raw.replace(/"[^"]*"/g, '""').replace(/\/\/.*$/, '');
    for (const ch of line) {
      if (ch === '{') stack.push(index + 1);
      else if (ch === '}' && stack.length) {
        const start = stack.pop();
        if (index + 1 > start) ranges.set(start, index + 1);
      }
    }
  });
  return ranges;
}
function visibleLines() {
  const lines = fullSource.split('\n');
  const ranges = computeFoldRanges(fullSource);
  const out = [];
  let skipUntil = 0;
  lines.forEach((text, index) => {
    const orig = index + 1;
    if (orig <= skipUntil) return;
    const end = ranges.get(orig);
    const folded = end && foldedStarts.has(orig);
    out.push({
      orig,
      text: folded ? `${text} … (${end - orig} řádků) }` : text,
      foldEnd: end || null,
      folded: !!folded,
    });
    if (folded) skipUntil = end;
  });
  return out;
}
function renderEditorDisplay() {
  const visible = visibleLines();
  editor.value = visible.map(v => v.text).join('\n');
  renderGutter(visible);
  updateHighlight();
}
function setEditorSource(content) {
  fullSource = content;
  foldedStarts = new Set();
  renderEditorDisplay();
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
  editor.scrollLeft = 0;
  syncHighlightScroll();
}
function getEditorSource() {
  // reconstruct full source from possibly folded display text
  const visible = visibleLines();
  const edited = editor.value.split('\n');
  const fullLines = fullSource.split('\n');
  const ranges = computeFoldRanges(fullSource);
  if (edited.length === visible.length) {
    visible.forEach((v, i) => {
      let text = edited[i];
      if (v.folded) text = text.replace(/\s*… \(\d+ řádků\) \}\s*$/, '');
      fullLines[v.orig - 1] = text;
    });
    fullSource = fullLines.join('\n');
  } else if (!foldedStarts.size) {
    fullSource = editor.value;
  } else {
    // lines added/removed while folded: unfold to stay safe, keep text
    // around placeholders by expanding them back
    const out = [];
    let foldIndex = 0;
    const foldedList = visible.filter(v => v.folded);
    for (const line of edited) {
      const placeholder = line.match(/^(.*?)\s*… \(\d+ řádků\) \}\s*$/);
      if (placeholder && foldIndex < foldedList.length) {
        const v = foldedList[foldIndex++];
        out.push(placeholder[1]);
        for (let o = v.orig + 1; o <= v.foldEnd; o++) out.push(fullLines[o - 1]);
      } else {
        out.push(line);
      }
    }
    fullSource = out.join('\n');
    foldedStarts = new Set();
    renderEditorDisplay();
  }
  return fullSource;
}
function renderGutter(visible) {
  const gutter = $('gutter');
  const currentOrig = (visibleLines()[currentLineIndex()] || {}).orig;
  gutter.innerHTML = (visible || visibleLines()).map(v => {
    const diags = lineDiagnostics.get(v.orig) || [];
    const severity = diags.some(d => d.severity === 'error') ? 'error'
      : diags.length ? 'warning' : '';
    return `<div class="gutter-row${v.orig === currentOrig ? ' current' : ''}" data-line="${v.orig}">
      <span class="gutter-marker ${severity}" data-line="${v.orig}">${severity ? '●' : ''}</span>
      <span class="gutter-fold" data-fold="${v.orig}">${v.foldEnd ? (v.folded ? '▸' : '▾') : ''}</span>
      <span class="gutter-num">${v.orig}</span>
    </div>`;
  }).join('');
  gutter.scrollTop = editor.scrollTop;
  gutter.querySelectorAll('[data-fold]').forEach(el => {
    el.addEventListener('click', () => {
      const line = Number(el.dataset.fold);
      getEditorSource();
      if (foldedStarts.has(line)) foldedStarts.delete(line);
      else foldedStarts.add(line);
      renderEditorDisplay();
    });
  });
  gutter.querySelectorAll('.gutter-marker').forEach(el => {
    const show = () => showLineBubble(Number(el.dataset.line), el);
    el.addEventListener('mouseenter', show);
    el.addEventListener('click', show);
    el.addEventListener('mouseleave', () => { $('line-bubble').hidden = true; });
  });
}
function showLineBubble(line, anchor) {
  const diags = lineDiagnostics.get(line) || [];
  if (!diags.length) return;
  const bubble = $('line-bubble');
  bubble.innerHTML = diags.map(d =>
    `<div class="${d.severity}"><strong>${d.severity === 'error' ? 'Chyba' : 'Varování'} (řádek ${line}):</strong> ${escapeHtml(d.message)}</div>`).join('');
  const rect = anchor.getBoundingClientRect();
  const wrap = document.querySelector('.editor-wrap').getBoundingClientRect();
  bubble.style.left = `${rect.right - wrap.left + 8}px`;
  bubble.style.top = `${rect.top - wrap.top}px`;
  bubble.hidden = false;
}
function setLineDiagnostics(warnings, errorText) {
  lineDiagnostics = new Map();
  for (const w of warnings || []) {
    if (!lineDiagnostics.has(w.line)) lineDiagnostics.set(w.line, []);
    lineDiagnostics.get(w.line).push({ severity: 'warning', message: w.message });
  }
  if (errorText) {
    const m = String(errorText).match(/řádek\s+(\d+)|line\s+(\d+)/i);
    const line = m ? Number(m[1] || m[2]) : 1;
    if (!lineDiagnostics.has(line)) lineDiagnostics.set(line, []);
    lineDiagnostics.get(line).push({ severity: 'error', message: String(errorText) });
  }
  renderGutter();
  updateHighlight();
}

editor.addEventListener('scroll', () => {
  // only sync positions; re-highlighting the whole file on scroll was
  // the main source of editor jank on large workspaces
  $('gutter').scrollTop = editor.scrollTop;
  syncHighlightScroll();
});
editor.addEventListener('keydown', (e) => {
  if (autocompleteKey(e)) return;
  if (e.key === 'Tab') {
    e.preventDefault();
    indentSelection(e.shiftKey);
  }
  if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    autoIndentEnter();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(false); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); open(); }
});
function indentSelection(outdent) {
  const { selectionStart, selectionEnd, value } = editor;
  const lineStart = value.lastIndexOf('\n', selectionStart - 1) + 1;
  const multiline = value.slice(selectionStart, selectionEnd).includes('\n');
  if (!multiline && !outdent) {
    editor.setRangeText('    ', selectionStart, selectionEnd, 'end');
    scheduleParse();
    return;
  }
  const blockEnd = value.indexOf('\n', selectionEnd);
  const end = blockEnd < 0 ? value.length : blockEnd;
  const lines = value.slice(lineStart, end).split('\n');
  const changed = lines.map(line => outdent
    ? line.replace(/^( {1,4}|\t)/, '')
    : '    ' + line);
  editor.setRangeText(changed.join('\n'), lineStart, end, 'select');
  scheduleParse();
}
function autoIndentEnter() {
  const { selectionStart, selectionEnd, value } = editor;
  const lineStart = value.lastIndexOf('\n', selectionStart - 1) + 1;
  const lineBefore = value.slice(lineStart, selectionStart);
  const indent = (lineBefore.match(/^\s*/) || [''])[0];
  const opensBlock = /\{\s*$/.test(lineBefore.replace(/"[^"]*"/g, '""'));
  const extra = opensBlock ? '    ' : '';
  const closesNext = value[selectionEnd] === '}';
  const insert = '\n' + indent + extra + (closesNext && opensBlock ? '\n' + indent : '');
  editor.setRangeText(insert, selectionStart, selectionEnd, 'end');
  if (closesNext && opensBlock) {
    const pos = selectionStart + 1 + indent.length + extra.length;
    editor.setSelectionRange(pos, pos);
  }
  scheduleParse();
  updateCursorStatus();
}

function renderProblems() {
  const errors = problemsItems.filter(i => i.severity === 'error').length;
  const warnings = problemsItems.filter(i => i.severity === 'warning').length;
  const panel = $('problems');
  panel.hidden = !problemsItems.length;
  $('problems-count').textContent = problemsItems.length ? `(${problemsItems.length})` : '';
  const statusBtn = $('status-problems');
  statusBtn.hidden = !(errors + warnings);
  statusBtn.innerHTML =
    (errors ? `<span class="err-count">● ${errors}</span> ` : '') +
    (warnings ? `<span class="warn-count">▲ ${warnings}</span>` : '');
  const shown = problemsItems.filter(i =>
    problemsFilter === 'all' || i.severity === problemsFilter);
  $('problems-list').innerHTML = shown.map(i => {
    const label = `[${i.severity}] ${i.line ? `Řádek ${i.line}: ` : ''}${i.message}`;
    return i.line
      ? `<button class="problem-item ${i.severity}" data-problem-line="${i.line}">${escapeHtml(label)}</button>`
      : `<div class="problem-item ${i.severity}">${escapeHtml(label)}</div>`;
  }).join('') || '<div class="problem-item info">Žádné položky pro tento filtr.</div>';
  $('problems-list').querySelectorAll('[data-problem-line]').forEach(btn =>
    btn.addEventListener('click', () => goToLine(Number(btn.dataset.problemLine))));
}
function goToLine(origLine) {
  getEditorSource();
  // unfold any fold hiding the target line
  for (const [start, end] of computeFoldRanges(fullSource)) {
    if (origLine > start && origLine <= end) foldedStarts.delete(start);
  }
  renderEditorDisplay();
  const visible = visibleLines();
  const index = visible.findIndex(v => v.orig === origLine);
  if (index < 0) return;
  const lines = editor.value.split('\n');
  const offset = lines.slice(0, index).reduce((sum, l) => sum + l.length + 1, 0);
  editor.focus();
  editor.setSelectionRange(offset, offset + (lines[index] || '').length);
  editor.scrollTop = Math.max(0, (index - 4) * lineHeightPx());
  updateCursorStatus();
}
function lineHeightPx() {
  return parseInt(getComputedStyle(document.documentElement)
    .getPropertyValue('--editor-line-height'), 10) || 20;
}

let parseSeq = 0;
async function parse() {
  const seq = ++parseSeq;
  renderGutter();
  updateHighlight();
  const { ok, result, error, scanned } = await window.api.parse(getEditorSource(), currentFile, manualLayoutsForCurrentFile(), currentViewKey);
  if (seq !== parseSeq) return; // a newer parse superseded this one
  if (!ok) {
    setLineDiagnostics([], error);
    setStatus(`<span class="err">Chyba parsování: ${escapeHtml(error)}</span>`);
    const m = String(error).match(/řádek\s+(\d+)|line\s+(\d+)/i);
    problemsItems = [{ severity: 'error', message: String(error),
      line: m ? Number(m[1] || m[2]) : null }];
    renderProblems();
    if (scanned && (scanned.elements.length || scanned.relationships.length)) {
      currentModel = { elements: scanned.elements, relationships: scanned.relationships,
        scannedViews: scanned.views, includes: scanned.includes, scanned: true };
      renderFileTree();
    }
    return;
  }
  setLineDiagnostics(result.warnings, null);
  currentViews = result.views;
  currentModel = result.model || { elements: [], relationships: [] };
  renderFileTree();
  renderModelPanel();
  currentDocumentation = result.documentation;
  const previous = currentViewKey;
  currentViewKey = currentViews.some(v => v.key === previous)
    ? previous : (currentViews[0] && currentViews[0].key);
  showView();

  problemsItems = [
    ...result.warnings.map(w => ({ severity: 'warning', line: w.line, message: w.message })),
    ...result.violations.map(v => ({ ...v, line: v.line || null })),
  ];
  renderProblems();
  lastStats = result.stats;
  $('status-stats').textContent =
    `${result.stats.elements} prvků · ${result.stats.relationships} vztahů · ${result.stats.views} pohledů`;
  setStatus(escapeHtml(result.name) +
    (problemsItems.length ? ` — ${problemsItems.length} nálezů` : ''));
  localStorage.setItem('draft', getEditorSource());
}

async function showView() {
  let view = currentViews.find(v => v.key === currentViewKey);
  if (view && !view.svg) {
    setStatus('Vykresluji pohled…');
    await new Promise(r => requestAnimationFrame(r));
    await parse();
    view = currentViews.find(v => v.key === currentViewKey);
  }
  $('diagram-title').textContent = view ? view.title : 'Diagram (žádný pohled)';
  $('diagram').innerHTML = view ? view.svg : '<p style="color:#556;padding:20px">Přidej do DSL sekci views.</p>';
  applyZoom();
  applySelection();
  recordViewHistory();
  updateMinimap();
}
function applyZoom() {
  $('diagram').style.transform = `scale(${zoom})`;
  $('zoom-level').textContent = `${Math.round(zoom * 100)} %`;
  updateMinimapViewport();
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
  updateHighlight();
  clearTimeout(parseTimer);
  parseTimer = setTimeout(parse, 350);
}
editor.addEventListener('input', scheduleParse);
$('btn-zoom-in').addEventListener('click', () => { zoom = Math.min(zoom * 1.2, 4); applyZoom(); });
$('btn-zoom-out').addEventListener('click', () => { zoom = Math.max(zoom / 1.2, 0.1); applyZoom(); });
$('btn-zoom-fit').addEventListener('click', zoomFit);

function confirmDiscard() {
  return !isDirty || window.confirm('Máš neuložené úpravy. Zahodit je a pokračovat?');
}
async function open() {
  if (!confirmDiscard()) return;
  let file;
  try { file = await window.api.openFile(); }
  catch (e) { setStatus(`<span class="err">Nelze otevřít soubor: ${escapeHtml(e.message)}</span>`); return; }
  if (!file) return;
  currentFile = file.filePath;
  hideWelcome();
  setEditorSource(file.content);
  $('file-name').textContent = currentFile;
  setDirty(false);
  rememberRecent(currentFile);
  window.api.watchFile(currentFile);
  await parse();
  zoomFit();
}
async function save(as) {
  let target;
  try { target = await window.api.saveFile(as ? null : currentFile, getEditorSource()); }
  catch (e) { setStatus(`<span class="err">Nelze uložit: ${escapeHtml(e.message)}</span>`); return; }
  if (target) {
    currentFile = target;
    $('file-name').textContent = target;
    setDirty(false);
    rememberRecent(currentFile);
    window.api.watchFile(currentFile);
    setStatus(`Uloženo: ${escapeHtml(target)}`);
  }
}
$('btn-open').addEventListener('click', open);
$('btn-save').addEventListener('click', () => save(false));
async function loadExample(name) {
  if (!confirmDiscard()) return;
  const example = await window.api.loadExample(name);
  currentFile = null;
  window.api.watchFile(null);
  hideWelcome();
  setEditorSource(example.content);
  $('file-name').textContent = `${name}.dsl (příklad)`;
  setDirty(false);
  await parse();
  zoomFit();
}
document.querySelectorAll('[data-example]').forEach(btn =>
  btn.addEventListener('click', () => { closeMenus(); loadExample(btn.dataset.example); }));

// toolbar dropdown menus (Export / Nedávné / Příklad)
const EXPORT_FORMATS = [
  ['svg', 'SVG'], ['png', 'PNG'], ['mermaid', 'Mermaid'],
  ['plantuml', 'PlantUML (C4)'], ['dot', 'Graphviz DOT'],
  ['json', 'Structurizr JSON'], ['websequencediagrams', 'WebSequenceDiagrams'],
  ['ilograph', 'Ilograph (YAML)'], ['theme', 'Téma (JSON)'], ['dsl', 'DSL'],
];
$('export-menu').innerHTML = EXPORT_FORMATS.map(([format, label]) =>
  `<button data-export="${format}">${label}</button>`).join('');
$('export-menu').querySelectorAll('[data-export]').forEach(btn =>
  btn.addEventListener('click', () => { closeMenus(); doExport(btn.dataset.export); }));
function closeMenus() {
  document.querySelectorAll('.menu').forEach(m => { m.hidden = true; });
}
for (const [btnId, menuId] of [['btn-export', 'export-menu'],
    ['btn-recent', 'recent-menu'], ['btn-example', 'example-menu']]) {
  $(btnId).addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $(menuId);
    const wasHidden = menu.hidden;
    closeMenus();
    menu.hidden = !wasHidden;
  });
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.dropdown')) closeMenus();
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
    const saved = await window.api.exportDiagram(format, getEditorSource(), currentFile, currentViewKey);
    if (saved) setStatus(`Exportováno: ${escapeHtml(saved)}`);
  } catch (e) {
    setStatus(`<span class="err">Export selhal: ${escapeHtml(e.message)}</span>`);
  }
}


// ------------------------------------------------------------- folder
let folderData = null;

function loadJsonSetSafe(key) { try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch { return new Set(); } }
function loadJsonSet(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); }
  catch { return new Set(); }
}
const collapsedDirs = loadJsonSet('collapsedDirs');
const collapsedFiles = loadJsonSet('collapsedFiles');
function persistCollapsed() {
  localStorage.setItem('collapsedDirs', JSON.stringify([...collapsedDirs]));
  localStorage.setItem('collapsedFiles', JSON.stringify([...collapsedFiles]));
}
function setSidebarVisible(visible) {
  $('sidebar').hidden = !visible;
  $('activity-explorer').classList.toggle('active', visible);
  localStorage.setItem('sidebarVisible', visible ? '1' : '0');
}
function toggleSidebar() {
  if ($('sidebar').hidden && !folderData) { openFolder(); return; }
  setSidebarVisible($('sidebar').hidden);
}


function panelHighlights() {
  const hl = { elements: new Map(), relationships: new Set(), views: new Set() };
  if (!panelSelection) return hl;
  const { kind, id } = panelSelection;
  if (kind === 'element') {
    hl.elements.set(id, 'sel');
    for (const r of currentModel.relationships) {
      if (r.sourceId === id || r.destinationId === id) hl.relationships.add(r.id);
    }
    for (const v of currentViews) {
      if ((v.memberElements || []).includes(id)) hl.views.add(v.key);
    }
  } else if (kind === 'relationship') {
    const rel = currentModel.relationships.find(r => r.id === id);
    if (rel) {
      hl.elements.set(rel.sourceId, 'start');
      hl.elements.set(rel.destinationId, 'end');
      hl.relationships.add(id);
      for (const v of currentViews) {
        if ((v.memberRelationships || []).includes(id)) hl.views.add(v.key);
      }
    }
  } else if (kind === 'view') {
    const view = currentViews.find(v => v.key === id);
    if (view) {
      for (const eid of view.memberElements || []) hl.elements.set(eid, 'related');
      for (const rid of view.memberRelationships || []) hl.relationships.add(rid);
      hl.views.add(id);
    }
  }
  return hl;
}

const PANEL_LIMIT = 200;
const expandedSections = new Set();
function modelMatchesQuery(query) {
  if (!query) return true;
  return currentModel.elements.some(e =>
      e.name.toLowerCase().includes(query) || e.id.toLowerCase().includes(query)) ||
    currentModel.relationships.some(r =>
      (r.description || '').toLowerCase().includes(query) ||
      r.sourceId.toLowerCase().includes(query) ||
      r.destinationId.toLowerCase().includes(query));
}
function renderModelSections(file, matchingViews, query) {
  const hl = panelHighlights();
  const nameOf = (id) => (currentModel.elements.find(e => e.id === id) || {}).name || id;
  const section = (key, label, shown, total, body) => {
    const collapsed = collapsedSections.has(key) && !query;
    const count = shown === total ? `${total}` : `${shown}/${total}`;
    return `<div class="tree-section">
      <button class="tree-section-head" data-section="${key}">${collapsed ? '▸' : '▾'} ${label} <span class="ws-name">(${count})</span></button>
      ${collapsed ? '' : `<div class="tree-section-body">${body}</div>`}
    </div>`;
  };
  const limited = (key, items, render) => {
    const expanded = expandedSections.has(key);
    const slice = expanded ? items : items.slice(0, PANEL_LIMIT);
    let html = slice.map(render).join('');
    if (!expanded && items.length > PANEL_LIMIT) {
      html += `<button class="tree-item tree-show-all" data-show-all="${key}">${t('showAll')} (${items.length})</button>`;
    }
    return html;
  };
  const elements = currentModel.elements.filter(e => !query ||
    e.name.toLowerCase().includes(query) || e.id.toLowerCase().includes(query) ||
    (e.type || '').toLowerCase().includes(query));
  const relationships = currentModel.relationships.filter(r => !query ||
    nameOf(r.sourceId).toLowerCase().includes(query) ||
    nameOf(r.destinationId).toLowerCase().includes(query) ||
    r.sourceId.toLowerCase().includes(query) ||
    r.destinationId.toLowerCase().includes(query) ||
    (r.description || '').toLowerCase().includes(query));
  const objects = limited('objects', elements, e =>
    `<button class="tree-item${hl.elements.has(e.id) ? ' hl-' + hl.elements.get(e.id) : ''}"
       data-element="${escapeHtml(e.id)}" title="${escapeHtml(e.id)} · ${escapeHtml(e.type)}">${escapeHtml(e.name)}</button>`);
  const rels = limited('relationships', relationships, r =>
    `<button class="tree-item${hl.relationships.has(r.id) ? ' hl-related' : ''}"
       data-relationship="${escapeHtml(r.id)}">${escapeHtml(nameOf(r.sourceId))} → ${escapeHtml(nameOf(r.destinationId))}${r.description ? ` <span class="ws-name">${escapeHtml(r.description)}</span>` : ''}</button>`);
  const panelViews = matchingViews.length ? matchingViews : (currentModel.scannedViews || []);
  const views = limited('views', panelViews, v =>
    `<button class="tree-item tree-view${currentViewKey === v.key ? ' active' : ''}${hl.views.has(v.key) ? ' hl-related' : ''}"
       data-file="${escapeHtml(file.filePath)}" data-view="${escapeHtml(v.key)}"
       data-panel-view="${escapeHtml(v.key)}" title="${escapeHtml(v.type)}">${escapeHtml(v.title)}</button>`);
  return '<div class="tree-sections">'
    + (currentModel.scanned ? `<div class="tree-scanned-note">${t('scannedNote')}</div>` : '')
    + section('objects', t('objects'), elements.length, currentModel.elements.length, objects)
    + section('relationships', t('relationships'), relationships.length, currentModel.relationships.length, rels)
    + section('views', t('views'), panelViews.length, Math.max(currentViews.length, panelViews.length), views)
    + '</div>';
}

function renderModelPanel() {
  const tree = $('model-tree');
  if (!tree) return;
  const query = ($('model-search').value || '').trim().toLowerCase();
  const file = { filePath: currentFile };
  tree.innerHTML = renderModelSections(file, currentViews, query);
  bindModelSectionHandlers(tree);
}
function bindModelSectionHandlers(tree) {
  tree.querySelectorAll('[data-section]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.section;
      collapsedSections.has(key) ? collapsedSections.delete(key) : collapsedSections.add(key);
      try { localStorage.setItem('collapsedSections', JSON.stringify([...collapsedSections])); } catch {}
      renderModelPanel();
    });
  });
  tree.querySelectorAll('[data-element]').forEach(btn => {
    btn.addEventListener('click', () => {
      panelSelection = { kind: 'element', id: btn.dataset.element };
      renderModelPanel();
    });
    btn.addEventListener('dblclick', () => goToDefinition(btn.dataset.element));
  });
  tree.querySelectorAll('[data-relationship]').forEach(btn => {
    btn.addEventListener('click', () => {
      panelSelection = { kind: 'relationship', id: btn.dataset.relationship };
      renderModelPanel();
    });
  });
  tree.querySelectorAll('[data-panel-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      panelSelection = { kind: 'view', id: btn.dataset.panelView };
      openFolderFile(currentFile, btn.dataset.panelView);
      renderModelPanel();
    });
  });
  tree.querySelectorAll('[data-show-all]').forEach(btn => {
    btn.addEventListener('click', () => {
      expandedSections.add(btn.dataset.showAll);
      renderModelPanel();
    });
  });
}
function setModelPanelVisible(visible) {
  $('model-panel').hidden = !visible;
  $('activity-model').classList.toggle('active', visible);
  localStorage.setItem('modelPanelVisible', visible ? '1' : '0');
  if (visible) renderModelPanel();
}

function renderFileTree() {
  const tree = $('file-tree');
  const query = $('folder-search').value.trim().toLowerCase();
  if (!folderData) {
    tree.innerHTML = '<div class="tree-dir">Žádná složka není otevřená. Použij „Otevřít složku“.</div>';
    return;
  }
  const parts = [];
  let lastDir = null;
  for (const file of folderData.files) {
    const fileMatches = !query ||
      file.relativePath.toLowerCase().includes(query) ||
      (file.workspaceName || '').toLowerCase().includes(query);
    const matchingViews = file.views.filter(v =>
      !query || fileMatches || v.title.toLowerCase().includes(query) || v.key.toLowerCase().includes(query));
    const isActiveFile = currentFile === file.filePath;
    if (!fileMatches && !matchingViews.length &&
        !(isActiveFile && modelMatchesQuery(query))) continue;
    const dirKey = file.directory || '';
    if (file.directory !== lastDir) {
      lastDir = file.directory;
      const dirCollapsed = !query && collapsedDirs.has(dirKey);
      parts.push(`<button class="tree-dir tree-toggle" data-dir="${escapeHtml(dirKey)}"
        title="Sbalit/rozbalit adresář">${dirCollapsed ? '▸' : '▾'} ${escapeHtml(file.directory || folderData.root.split(/[\\/]/).pop())}</button>`);
    }
    if (!query && collapsedDirs.has(dirKey)) continue;
    const isActive = currentFile === file.filePath;
    const fileCollapsed = !query && collapsedFiles.has(file.filePath);
    parts.push(`<div class="tree-file-row">
      <button class="tree-caret" data-caret="${escapeHtml(file.filePath)}"
        title="Sbalit/rozbalit pohledy">${matchingViews.length ? (fileCollapsed ? '▸' : '▾') : '·'}</button>
      <button class="tree-file${isActive ? ' active' : ''}" data-file="${escapeHtml(file.filePath)}">
        ${escapeHtml(file.name)}${file.isFragment ? ' <span class="ws-name">(include)</span>' : ''}
        ${file.workspaceName && !file.isFragment ? `<span class="ws-name">${escapeHtml(file.workspaceName)}</span>` : ''}
        ${file.isFragment && file.includedBy.length ? `<span class="ws-name">zahrnuto v ${escapeHtml(file.includedBy.join(', '))}</span>` : ''}
        ${file.error ? `<span class="file-error">${escapeHtml(file.error)}</span>` : ''}
      </button>
    </div>`);
    if (isActive && (!fileCollapsed || query)) {
      parts.push(renderModelSections(file, matchingViews, query));
    } else if (matchingViews.length && !fileCollapsed) {
      parts.push('<div class="tree-views">' + matchingViews.map(v =>
        `<button class="tree-view${isActive && currentViewKey === v.key ? ' active' : ''}"
           data-file="${escapeHtml(file.filePath)}" data-view="${escapeHtml(v.key)}"
           title="${escapeHtml(v.type)}">${escapeHtml(v.title)}</button>`).join('') + '</div>');
    }
  }
  tree.innerHTML = parts.length ? parts.join('')
    : '<div class="tree-dir">Žádné .dsl soubory</div>';
  tree.querySelectorAll('[data-file]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.panelView) {
        panelSelection = { kind: 'view', id: btn.dataset.panelView };
      }
      openFolderFile(btn.dataset.file, btn.dataset.view || null);
    });
  });
  tree.querySelectorAll('[data-section]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.section;
      collapsedSections.has(key) ? collapsedSections.delete(key) : collapsedSections.add(key);
      try { localStorage.setItem('collapsedSections', JSON.stringify([...collapsedSections])); } catch {}
      renderFileTree();
    });
  });
  tree.querySelectorAll('[data-show-all]').forEach(btn => {
    btn.addEventListener('click', () => {
      expandedSections.add(btn.dataset.showAll);
      renderFileTree();
    });
  });
  tree.querySelectorAll('[data-element]').forEach(btn => {
    btn.addEventListener('click', () => {
      panelSelection = { kind: 'element', id: btn.dataset.element };
      selectedElementId = btn.dataset.element;
      applySelection();
      renderFileTree();
    });
  });
  tree.querySelectorAll('[data-relationship]').forEach(btn => {
    btn.addEventListener('click', () => {
      panelSelection = { kind: 'relationship', id: btn.dataset.relationship };
      renderFileTree();
    });
  });
  tree.querySelectorAll('[data-dir]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.dir;
      if (collapsedDirs.has(key)) collapsedDirs.delete(key); else collapsedDirs.add(key);
      persistCollapsed(); renderFileTree();
    });
  });
  tree.querySelectorAll('[data-caret]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.caret;
      if (collapsedFiles.has(key)) collapsedFiles.delete(key); else collapsedFiles.add(key);
      persistCollapsed(); renderFileTree();
    });
  });
}

async function openFolderFile(filePath, viewKey) {
  // Clicking another view of the already-open file must not re-read
  // and re-parse the whole workspace.
  if (filePath === currentFile && !isDirty) {
    if (viewKey) currentViewKey = viewKey;
    await showView();
    zoomFit();
    renderFileTree();
    return;
  }
  if (!confirmDiscard()) return;
  try {
    const file = await window.api.readFolderFile(filePath);
    currentFile = file.filePath;
    hideWelcome();
    rememberRecent(currentFile);
    window.api.watchFile(currentFile);
    setEditorSource(file.content);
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
  if (data) applyFolder(data);
}
function applyFolder(data) {
  folderData = data;
  setSidebarVisible(true);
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
$('btn-close-folder').addEventListener('click', () => setSidebarVisible(false));
$('activity-explorer').addEventListener('click', toggleSidebar);
$('activity-docs').addEventListener('click', openDocs);
$('activity-model').addEventListener('click', () => setModelPanelVisible($('model-panel').hidden));
$('btn-close-model').addEventListener('click', () => setModelPanelVisible(false));
$('model-search').addEventListener('input', renderModelPanel);
applyI18n();
$('language-select').value = currentLang;
$('language-select').addEventListener('change', (e) => {
  currentLang = e.target.value;
  localStorage.setItem('language', currentLang);
  applyI18n();
  renderFileTree();
  renderModelPanel();
});
if (localStorage.getItem('modelPanelVisible') === '1') setModelPanelVisible(true);
$('activity-settings').addEventListener('click', () => openSettings('general'));
// VS Code-style sidebar resize
(() => {
  const saved = Number(localStorage.getItem('sidebarWidth'));
  if (saved >= 180 && saved <= 560) $('sidebar').style.width = `${saved}px`;
  let resizing = null;
  $('sidebar-resizer').addEventListener('mousedown', (e) => {
    resizing = { x: e.clientX, width: $('sidebar').offsetWidth };
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!resizing) return;
    const width = Math.min(560, Math.max(180, resizing.width + e.clientX - resizing.x));
    $('sidebar').style.width = `${width}px`;
  });
  document.addEventListener('mouseup', () => {
    if (!resizing) return;
    localStorage.setItem('sidebarWidth', String($('sidebar').offsetWidth));
    resizing = null;
  });
})();
$('btn-expand-all').addEventListener('click', () => {
  collapsedDirs.clear(); collapsedFiles.clear(); persistCollapsed(); renderFileTree();
});
$('btn-collapse-all').addEventListener('click', () => {
  if (!folderData) return;
  for (const f of folderData.files) {
    collapsedDirs.add(f.directory || '');
    collapsedFiles.add(f.filePath);
  }
  persistCollapsed(); renderFileTree();
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
    e.preventDefault(); toggleSidebar();
  }
});
$('folder-search').addEventListener('input', renderFileTree);

// ------------------------------------------------- manual layout (phase 6)
function manualLayoutsForCurrentFile() {
  try {
    const all = JSON.parse(localStorage.getItem('manualLayouts') || '{}');
    return all[currentFile || 'draft'] || {};
  } catch { return {}; }
}
function saveManualPosition(viewKey, elementId, x, y) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('manualLayouts') || '{}'); } catch {}
  const fileKey = currentFile || 'draft';
  all[fileKey] = all[fileKey] || {};
  all[fileKey][viewKey] = all[fileKey][viewKey] || {};
  all[fileKey][viewKey][elementId] = { x: Math.round(x), y: Math.round(y) };
  localStorage.setItem('manualLayouts', JSON.stringify(all));
}
async function resetLayout() {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('manualLayouts') || '{}'); } catch {}
  const fileKey = currentFile || 'draft';
  if (all[fileKey]) delete all[fileKey][currentViewKey];
  localStorage.setItem('manualLayouts', JSON.stringify(all));
  await parse();
  setStatus('Ruční rozmístění pohledu zrušeno, použit automatický layout.');
}
$('btn-reset-layout').addEventListener('click', resetLayout);
(() => {
  let nodeDrag = null;
  $('diagram').addEventListener('mousedown', (e) => {
    const node = e.target.closest('.node');
    if (!node) return;
    e.preventDefault();
    e.stopPropagation();
    nodeDrag = {
      id: node.dataset.id,
      startX: e.clientX, startY: e.clientY,
      origX: Number(node.dataset.x), origY: Number(node.dataset.y),
      node, moved: false,
    };
    node.style.cursor = 'grabbing';
  });
  document.addEventListener('mousemove', (e) => {
    if (!nodeDrag) return;
    const dx = (e.clientX - nodeDrag.startX) / zoom;
    const dy = (e.clientY - nodeDrag.startY) / zoom;
    if (Math.abs(dx) + Math.abs(dy) > 2) nodeDrag.moved = true;
    nodeDrag.node.setAttribute('transform', `translate(${dx} ${dy})`);
    nodeDrag.dx = dx; nodeDrag.dy = dy;
  });
  document.addEventListener('mouseup', async () => {
    if (!nodeDrag) return;
    const drag = nodeDrag;
    nodeDrag = null;
    if (!drag.moved) return;
    saveManualPosition(currentViewKey, drag.id,
      Math.max(0, drag.origX + (drag.dx || 0)),
      Math.max(0, drag.origY + (drag.dy || 0)));
    await parse();
    setStatus(`Prvek ${escapeHtml(drag.id)} přesunut, pozice uložena pro tento pohled.`);
  });
})();

// --------------------------------- selection: highlight connected parts
let selectedElementId = null;
function applySelection() {
  const diagram = $('diagram');
  const nodes = diagram.querySelectorAll('.node');
  const edges = diagram.querySelectorAll('.edge');
  const labels = diagram.querySelectorAll('.edge-label');
  if (!selectedElementId) {
    nodes.forEach(n => n.classList.remove('dim', 'selected', 'connected'));
    edges.forEach(e => e.classList.remove('dim', 'highlight'));
    labels.forEach(l => l.classList.remove('dim'));
    return;
  }
  const connected = new Set([selectedElementId]);
  edges.forEach(e => {
    const hit = e.dataset.source === selectedElementId ||
      e.dataset.destination === selectedElementId;
    e.classList.toggle('highlight', hit);
    e.classList.toggle('dim', !hit);
    if (hit) { connected.add(e.dataset.source); connected.add(e.dataset.destination); }
  });
  labels.forEach(l => {
    const hit = l.dataset.source === selectedElementId ||
      l.dataset.destination === selectedElementId;
    l.classList.toggle('dim', !hit);
  });
  nodes.forEach(n => {
    n.classList.toggle('selected', n.dataset.id === selectedElementId);
    n.classList.toggle('connected', n.dataset.id !== selectedElementId && connected.has(n.dataset.id));
    n.classList.toggle('dim', !connected.has(n.dataset.id));
  });
}
(() => {
  let downAt = null;
  $('diagram').addEventListener('mousedown', (e) => {
    downAt = { x: e.clientX, y: e.clientY };
  });
  $('diagram').addEventListener('click', (e) => {
    if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 4) return;
    const node = e.target.closest('.node');
    selectedElementId = node
      ? (selectedElementId === node.dataset.id ? null : node.dataset.id)
      : null;
    applySelection();
    if (selectedElementId) {
      const count = $('diagram').querySelectorAll('.edge.highlight').length;
      setStatus(`Vybrán prvek ${escapeHtml(selectedElementId)} — zvýrazněno ${count} spojnic a navázaných prvků. Kliknutím mimo výběr zrušíš.`);
    }
  });
})();

// pan by dragging + ctrl/wheel zoom directly in the diagram
(() => {
  const viewport = $('diagram-viewport');
  let dragging = null;
  viewport.addEventListener('mousedown', (e) => {
    if (e.target.closest('#zoom-controls') || e.target.closest('.node')) return;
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

$('btn-close-docs').addEventListener('click', () => { $('docs-overlay').hidden = true; });
$('docs-overlay').addEventListener('click', (e) => {
  if (e.target === $('docs-overlay')) $('docs-overlay').hidden = true;
});
renderRecent();

// auto-reload when the file changes on disk (phase 5)
window.api.onFileChanged(async ({ filePath, content }) => {
  if (filePath !== currentFile || content === getEditorSource()) return;
  if (isDirty) {
    setStatus('Soubor se změnil na disku, ale máš neuložené úpravy — auto-reload přeskočen.');
    return;
  }
  setEditorSource(content);
  await parse();
  setStatus(`Auto-reload: ${escapeHtml(filePath)}`);
});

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
    updateVersion = status.latestVersion;
    renderStatusVersion();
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
async function checkUpdate() {
  setStatus('Kontroluji aktualizace…');
  await window.api.checkUpdate();
}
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
  else if (action.startsWith('example:')) loadExample(action.slice(8));
  else if (action.startsWith('export:')) doExport(action.slice(7));
  else if (action.startsWith('layout:')) setLayoutMode(action.slice(7));
  else if (action === 'zoom-in') $('btn-zoom-in').click();
  else if (action === 'zoom-out') $('btn-zoom-out').click();
  else if (action === 'zoom-fit') zoomFit();
  else if (action === 'toggle-sidebar') toggleSidebar();
  else if (action === 'check-update') checkUpdate();
  else if (action === 'palette') openPalette();
  else if (action === 'find') openFind(false);
});

// draggable divider
$('divider').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const pane = document.querySelector('.editor-pane');
  const startX = e.clientX, startWidth = pane.offsetWidth;
  const move = (ev) => { pane.style.width = `${Math.max(280, startWidth + ev.clientX - startX)}px`; };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    localStorage.setItem('editorWidth', String(pane.offsetWidth));
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
});

// ------------------------------------------------- layout modes
function setLayoutMode(mode) {
  if (!['editor', 'split', 'diagram'].includes(mode)) mode = 'split';
  $('main').dataset.layout = mode;
  for (const m of ['editor', 'split', 'diagram']) {
    $(`layout-${m}`).classList.toggle('active', m === mode);
  }
  localStorage.setItem('layoutMode', mode);
  if (mode !== 'editor') requestAnimationFrame(() => { applyZoom(); });
}
for (const m of ['editor', 'split', 'diagram']) {
  $(`layout-${m}`).addEventListener('click', () => setLayoutMode(m));
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && ['1', '2', '3'].includes(e.key)) {
    e.preventDefault();
    setLayoutMode(['editor', 'split', 'diagram'][Number(e.key) - 1]);
  }
});

// ------------------------------------------------- cursor position
function updateCursorStatus() {
  const pos = editor.selectionStart || 0;
  const before = editor.value.slice(0, pos);
  const lineIndex = before.split('\n').length - 1;
  const column = pos - before.lastIndexOf('\n');
  const visible = visibleLines();
  const orig = visible[lineIndex] ? visible[lineIndex].orig : lineIndex + 1;
  $('status-cursor').textContent = `Řádek ${orig}, sloupec ${column}`;
}
for (const event of ['keyup', 'click', 'select']) {
  editor.addEventListener(event, () => { updateCursorStatus(); scheduleHighlight(); });
}

// ------------------------------------------------- problems panel wiring
$('problems-toggle').addEventListener('click', () => {
  const panel = $('problems');
  panel.classList.toggle('collapsed');
  $('problems-toggle').firstChild.textContent =
    panel.classList.contains('collapsed') ? '▸ Problémy ' : '▾ Problémy ';
});
document.querySelectorAll('[data-problems-filter]').forEach(btn =>
  btn.addEventListener('click', () => {
    problemsFilter = btn.dataset.problemsFilter;
    document.querySelectorAll('[data-problems-filter]').forEach(b =>
      b.classList.toggle('active', b === btn));
    renderProblems();
  }));
$('status-problems').addEventListener('click', () => {
  $('problems').hidden = false;
  $('problems').classList.remove('collapsed');
});
$('status-version').addEventListener('click', () => openSettings('version'));
function renderStatusVersion() {
  const btn = $('status-version');
  btn.textContent = updateVersion
    ? `v${appVersion} → ${updateVersion} ⬆` : `v${appVersion}`;
  btn.classList.toggle('update', !!updateVersion);
  btn.title = updateVersion
    ? `Je dostupná verze ${updateVersion} — klikni pro aktualizaci`
    : 'Verze a aktualizace';
}

// ------------------------------------------------- welcome screen
function hideWelcome() { $('welcome').hidden = true; }
$('welcome-open').addEventListener('click', open);
$('welcome-open-folder').addEventListener('click', openFolder);

// ------------------------------------------------- drag & drop
let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  $('drop-overlay').hidden = false;
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop-overlay').hidden = true;
});
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  const file = e.dataTransfer && e.dataTransfer.files[0];
  if (!file) return;
  const filePath = window.api.getPathForFile(file);
  if (!filePath) {
    setStatus('<span class="err">Nepodařilo se zjistit cestu přetaženého souboru.</span>');
    return;
  }
  try {
    const dropped = await window.api.openDropped(filePath);
    if (!dropped) return;
    if (dropped.kind === 'folder') {
      applyFolder(dropped.data);
    } else {
      if (!confirmDiscard()) return;
      currentFile = dropped.filePath;
      hideWelcome();
      setEditorSource(dropped.content);
      $('file-name').textContent = currentFile;
      setDirty(false);
      rememberRecent(currentFile);
      window.api.watchFile(currentFile);
      await parse();
      zoomFit();
    }
  } catch (err) {
    setStatus(`<span class="err">${escapeHtml(err.message)}</span>`);
  }
});

// ------------------------------------------------- go to definition
function findDefinitionLine(id) {
  const short = String(id).split('.').pop();
  const escaped = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`^\\s*${escaped}\\s*=`),
    new RegExp(`\\b${escaped}\\s*=\\s*(person|softwareSystem|container|component|deploymentNode|infrastructureNode|containerInstance|softwareSystemInstance)\\b`, 'i'),
  ];
  const lines = getEditorSource().split('\n');
  for (const pattern of patterns) {
    const index = lines.findIndex(line => pattern.test(line));
    if (index >= 0) return index + 1;
  }
  return null;
}
function goToDefinition(id) {
  const line = findDefinitionLine(id);
  if (!line) {
    setStatus(`Definice prvku ${escapeHtml(id)} v otevřeném souboru není ` +
      '(pravděpodobně je z !include nebo jiného souboru).');
    return false;
  }
  if ($('main').dataset.layout === 'diagram') setLayoutMode('split');
  goToLine(line);
  setStatus(`Definice prvku ${escapeHtml(id)} — řádek ${line}.`);
  return true;
}
$('diagram').addEventListener('dblclick', (e) => {
  const node = e.target.closest('.node');
  if (node) goToDefinition(node.dataset.id);
});
// Ctrl+click identifier in editor -> highlight element in diagram
editor.addEventListener('click', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const pos = editor.selectionStart || 0;
  const text = editor.value;
  let start = pos, end = pos;
  while (start > 0 && /[A-Za-z0-9_.]/.test(text[start - 1])) start--;
  while (end < text.length && /[A-Za-z0-9_.]/.test(text[end])) end++;
  const word = text.slice(start, end);
  if (!word) return;
  const element = currentModel.elements.find(el => el.id === word) ||
    currentModel.elements.find(el => el.id.split('.').pop() === word.split('.').pop());
  if (!element) {
    setStatus(`Prvek ${escapeHtml(word)} v modelu není.`);
    return;
  }
  selectedElementId = element.id;
  panelSelection = { kind: 'element', id: element.id };
  applySelection();
  renderFileTree();
  const node = $('diagram').querySelector(`.node[data-id="${CSS.escape(element.id)}"]`);
  if (node) {
    node.scrollIntoView({ block: 'center', inline: 'center' });
    setStatus(`Prvek ${escapeHtml(element.id)} zvýrazněn v diagramu.`);
  } else {
    const view = currentViews.find(v => (v.memberElements || []).includes(element.id));
    setStatus(view
      ? `Prvek ${escapeHtml(element.id)} není v aktuálním pohledu — najdeš ho v pohledu „${escapeHtml(view.title)}“ (panel → Pohledy).`
      : `Prvek ${escapeHtml(element.id)} není v žádném pohledu.`);
  }
});

// ------------------------------------------------- context menu
function showContextMenu(x, y, items) {
  const menu = $('context-menu');
  menu.innerHTML = items.map((item, i) => item.separator
    ? '<div class="menu-sep"></div>'
    : `<button data-ctx="${i}">${escapeHtml(item.label)}</button>`).join('');
  menu.hidden = false;
  menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 8)}px`;
  menu.querySelectorAll('[data-ctx]').forEach(btn =>
    btn.addEventListener('click', () => {
      menu.hidden = true;
      items[Number(btn.dataset.ctx)].action();
    }));
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('#context-menu')) $('context-menu').hidden = true;
});
$('diagram-viewport').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const node = e.target.closest('.node');
  if (node) {
    const id = node.dataset.id;
    showContextMenu(e.clientX, e.clientY, [
      { label: `Kopírovat ID (${id})`, action: async () => {
          try { await navigator.clipboard.writeText(id); setStatus(`ID ${escapeHtml(id)} zkopírováno.`); }
          catch { setStatus(`ID prvku: ${escapeHtml(id)}`); }
        } },
      { label: 'Přejít na definici', action: () => goToDefinition(id) },
      { label: 'Zvýraznit vazby', action: () => {
          selectedElementId = id;
          panelSelection = { kind: 'element', id };
          applySelection(); renderFileTree();
        } },
    ]);
  } else {
    showContextMenu(e.clientX, e.clientY, [
      { label: 'Přizpůsobit oknu', action: zoomFit },
      { label: 'Reset layoutu', action: resetLayout },
      { separator: true },
      { label: 'Export SVG', action: () => doExport('svg') },
      { label: 'Export PNG', action: () => doExport('png') },
    ]);
  }
});

// ------------------------------------------------- view history
let viewHistory = [];
let viewHistoryIndex = -1;
let historyNavigating = false;
function recordViewHistory() {
  if (!currentViewKey || historyNavigating) return;
  const current = viewHistory[viewHistoryIndex];
  if (current && current.key === currentViewKey && current.file === currentFile) return;
  viewHistory = viewHistory.slice(0, viewHistoryIndex + 1);
  viewHistory.push({ file: currentFile, key: currentViewKey });
  viewHistoryIndex = viewHistory.length - 1;
  updateHistoryButtons();
}
function updateHistoryButtons() {
  $('btn-view-back').disabled = viewHistoryIndex <= 0;
  $('btn-view-forward').disabled = viewHistoryIndex >= viewHistory.length - 1;
}
async function navigateHistory(delta) {
  const target = viewHistory[viewHistoryIndex + delta];
  if (!target) return;
  viewHistoryIndex += delta;
  historyNavigating = true;
  try {
    if (target.file && target.file !== currentFile) {
      await openFolderFile(target.file, target.key);
    } else {
      currentViewKey = target.key;
      await showView();
      zoomFit();
      renderFileTree();
    }
  } finally {
    historyNavigating = false;
    updateHistoryButtons();
  }
}
$('btn-view-back').addEventListener('click', () => navigateHistory(-1));
$('btn-view-forward').addEventListener('click', () => navigateHistory(1));
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.target === editor) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); navigateHistory(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); navigateHistory(1); }
});

// ------------------------------------------------- minimap
let minimapScale = 1;
let minimapFrame = 0;
function minimapVisible() { return localStorage.getItem('minimapVisible') !== '0'; }
function updateMinimap() {
  const minimap = $('minimap');
  const svg = $('diagram').querySelector('svg');
  minimap.hidden = !minimapVisible() || !svg;
  $('btn-minimap').classList.toggle('active', minimapVisible());
  if (minimap.hidden) return;
  const w = Number(svg.getAttribute('width')) || 800;
  const h = Number(svg.getAttribute('height')) || 500;
  minimapScale = Math.min(200 / (w + 24), 140 / (h + 24));
  const content = $('minimap-content');
  content.innerHTML = svg.outerHTML;
  content.style.transform =
    `translate(${12 * minimapScale}px, ${12 * minimapScale}px) scale(${minimapScale})`;
  updateMinimapViewport();
}
function updateMinimapViewport() {
  if ($('minimap').hidden) return;
  if (minimapFrame) return;
  minimapFrame = requestAnimationFrame(() => {
    minimapFrame = 0;
    const viewport = $('diagram-viewport');
    const rect = $('minimap-viewport');
    rect.style.left = `${(viewport.scrollLeft / zoom) * minimapScale}px`;
    rect.style.top = `${(viewport.scrollTop / zoom) * minimapScale}px`;
    rect.style.width = `${Math.min(200, (viewport.clientWidth / zoom) * minimapScale)}px`;
    rect.style.height = `${Math.min(140, (viewport.clientHeight / zoom) * minimapScale)}px`;
  });
}
$('diagram-viewport').addEventListener('scroll', updateMinimapViewport);
$('btn-minimap').addEventListener('click', () => {
  localStorage.setItem('minimapVisible', minimapVisible() ? '0' : '1');
  updateMinimap();
});
(() => {
  let dragging = false;
  const jump = (e) => {
    const rect = $('minimap').getBoundingClientRect();
    const viewport = $('diagram-viewport');
    viewport.scrollLeft = ((e.clientX - rect.left) / minimapScale) * zoom - viewport.clientWidth / 2;
    viewport.scrollTop = ((e.clientY - rect.top) / minimapScale) * zoom - viewport.clientHeight / 2;
  };
  $('minimap').addEventListener('mousedown', (e) => { dragging = true; jump(e); e.preventDefault(); });
  document.addEventListener('mousemove', (e) => { if (dragging) jump(e); });
  document.addEventListener('mouseup', () => { dragging = false; });
})();

// ------------------------------------------------- find & replace
$('find-bar').innerHTML =
  '<input id="find-input" type="text" placeholder="Hledat">' +
  '<span id="find-count"></span>' +
  '<button id="find-prev" title="Předchozí (Shift+Enter)">↑</button>' +
  '<button id="find-next" title="Další (Enter)">↓</button>' +
  '<input id="replace-input" type="text" placeholder="Nahradit">' +
  '<button id="replace-one">Nahradit</button>' +
  '<button id="replace-all">Nahradit vše</button>' +
  '<button id="find-close" title="Zavřít (Esc)">✕</button>';
function computeFindMatches() {
  const query = $('find-input').value;
  findMatches = [];
  if (query) {
    const haystack = editor.value.toLowerCase();
    const needle = query.toLowerCase();
    let index = haystack.indexOf(needle);
    while (index >= 0) {
      findMatches.push({ start: index, end: index + needle.length });
      index = haystack.indexOf(needle, index + Math.max(1, needle.length));
    }
  }
  if (findCurrent >= findMatches.length) findCurrent = findMatches.length - 1;
  $('find-count').textContent = query
    ? (findMatches.length ? `${findCurrent + 1} / ${findMatches.length}` : '0 shod')
    : '';
  updateHighlight();
}
function gotoFindMatch(delta) {
  if (!findMatches.length) return;
  findCurrent = ((findCurrent + delta) % findMatches.length + findMatches.length) %
    findMatches.length;
  const match = findMatches[findCurrent];
  editor.focus();
  editor.setSelectionRange(match.start, match.end);
  const lineIndex = editor.value.slice(0, match.start).split('\n').length - 1;
  editor.scrollTop = Math.max(0, (lineIndex - 4) * lineHeightPx());
  computeFindMatches();
  updateCursorStatus();
}
function openFind(replace) {
  $('find-bar').hidden = false;
  const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
  if (selected && !selected.includes('\n')) $('find-input').value = selected;
  findCurrent = 0;
  computeFindMatches();
  (replace ? $('replace-input') : $('find-input')).focus();
  $('find-input').select();
}
function closeFind() {
  $('find-bar').hidden = true;
  findMatches = [];
  findCurrent = -1;
  updateHighlight();
  editor.focus();
}
$('find-input').addEventListener('input', () => { findCurrent = 0; computeFindMatches(); });
$('find-next').addEventListener('click', () => gotoFindMatch(1));
$('find-prev').addEventListener('click', () => gotoFindMatch(-1));
$('find-close').addEventListener('click', closeFind);
for (const id of ['find-input', 'replace-input']) {
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); gotoFindMatch(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
}
$('replace-one').addEventListener('click', () => {
  if (findCurrent < 0 || !findMatches[findCurrent]) return;
  const match = findMatches[findCurrent];
  editor.setRangeText($('replace-input').value, match.start, match.end, 'end');
  scheduleParse();
  computeFindMatches();
  if (findMatches.length) gotoFindMatch(0);
});
$('replace-all').addEventListener('click', () => {
  if (!findMatches.length) return;
  const replacement = $('replace-input').value;
  let text = editor.value;
  for (const match of [...findMatches].reverse()) {
    text = text.slice(0, match.start) + replacement + text.slice(match.end);
  }
  const count = findMatches.length;
  editor.value = text;
  scheduleParse();
  findCurrent = 0;
  computeFindMatches();
  setStatus(`Nahrazeno ${count} výskytů.`);
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault(); openFind(false);
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') {
    e.preventDefault(); openFind(true);
  }
});

// ------------------------------------------------- autocomplete
const DSL_KEYWORD_COMPLETIONS = ('workspace model views configuration archetypes group ' +
  'person softwareSystem container component deploymentEnvironment deploymentNode ' +
  'infrastructureNode containerInstance softwareSystemInstance deploymentGroup element ' +
  'systemLandscape systemContext deployment dynamic filtered custom image include exclude ' +
  'autoLayout animation title description styles relationship tags tag technology url ' +
  'properties perspectives healthCheck impliedRelationships enterprise terminology branding ' +
  'themes theme defaultView docs decisions').split(' ');
let autocompleteItems = [];
let autocompleteIndex = 0;
let autocompleteWordStart = 0;
function currentWord() {
  const pos = editor.selectionStart || 0;
  let start = pos;
  while (start > 0 && /[A-Za-z0-9_]/.test(editor.value[start - 1])) start--;
  return { start, word: editor.value.slice(start, pos) };
}
function showAutocomplete(force) {
  const { start, word } = currentWord();
  if (!force && word.length < 2) { hideAutocomplete(); return; }
  // not inside a string on this line
  const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
  const before = editor.value.slice(lineStart, start);
  if ((before.match(/"/g) || []).length % 2 === 1) { hideAutocomplete(); return; }
  const lower = word.toLowerCase();
  const candidates = [
    ...DSL_KEYWORD_COMPLETIONS.map(text => ({ text, kind: 'klíčové slovo' })),
    ...currentModel.elements.map(e => ({ text: e.id, kind: e.type || 'prvek' })),
  ].filter(c => c.text.toLowerCase().startsWith(lower) && c.text !== word);
  const seen = new Set();
  autocompleteItems = candidates.filter(c =>
    !seen.has(c.text) && seen.add(c.text)).slice(0, 12);
  if (!autocompleteItems.length) { hideAutocomplete(); return; }
  autocompleteIndex = 0;
  autocompleteWordStart = start;
  renderAutocomplete();
  positionAutocomplete(start);
}
function renderAutocomplete() {
  const box = $('autocomplete');
  box.innerHTML = autocompleteItems.map((item, i) =>
    `<button data-ac="${i}" class="${i === autocompleteIndex ? 'active' : ''}">` +
    `<span>${escapeHtml(item.text)}</span><span class="ac-kind">${escapeHtml(item.kind)}</span></button>`).join('');
  box.hidden = false;
  box.querySelectorAll('[data-ac]').forEach(btn =>
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      acceptAutocomplete(Number(btn.dataset.ac));
    }));
}
let charWidthCache = 0;
function positionAutocomplete(wordStart) {
  if (!charWidthCache) {
    const ctx = document.createElement('canvas').getContext('2d');
    const size = parseInt(getComputedStyle(document.documentElement)
      .getPropertyValue('--editor-font-size'), 10) || 13;
    ctx.font = `${size}px Consolas, "DejaVu Sans Mono", monospace`;
    charWidthCache = ctx.measureText('M').width;
  }
  const before = editor.value.slice(0, wordStart);
  const lineIndex = before.split('\n').length - 1;
  const column = wordStart - (before.lastIndexOf('\n') + 1);
  const box = $('autocomplete');
  box.style.left = `${Math.max(0, 12 + column * charWidthCache - editor.scrollLeft)}px`;
  box.style.top = `${12 + (lineIndex + 1) * lineHeightPx() - editor.scrollTop}px`;
}
function hideAutocomplete() { $('autocomplete').hidden = true; autocompleteItems = []; }
function acceptAutocomplete(index) {
  const item = autocompleteItems[index];
  if (!item) return;
  editor.setRangeText(item.text, autocompleteWordStart, editor.selectionStart, 'end');
  hideAutocomplete();
  editor.focus();
  scheduleParse();
  updateCursorStatus();
}
function autocompleteKey(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === ' ') {
    e.preventDefault();
    showAutocomplete(true);
    return true;
  }
  if ($('autocomplete').hidden) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    autocompleteIndex = (autocompleteIndex +
      (e.key === 'ArrowDown' ? 1 : -1) + autocompleteItems.length) % autocompleteItems.length;
    renderAutocomplete();
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    acceptAutocomplete(autocompleteIndex);
    return true;
  }
  if (e.key === 'Escape') { e.preventDefault(); hideAutocomplete(); return true; }
  return false;
}
editor.addEventListener('input', () => {
  if (!$('find-bar').hidden) computeFindMatches();
  showAutocomplete(false);
});
editor.addEventListener('blur', () => setTimeout(hideAutocomplete, 150));

// ------------------------------------------------- command palette
function paletteCommands() {
  const commands = [
    { label: 'Otevřít soubor…', hint: 'Ctrl+O', action: open },
    { label: 'Otevřít složku…', hint: 'Ctrl+Shift+O', action: openFolder },
    { label: 'Uložit', hint: 'Ctrl+S', action: () => save(false) },
    { label: 'Uložit jako…', hint: 'Ctrl+Shift+S', action: () => save(true) },
    { label: 'Hledat v editoru', hint: 'Ctrl+F', action: () => openFind(false) },
    { label: 'Hledat a nahradit', hint: 'Ctrl+H', action: () => openFind(true) },
    { label: 'Boční panel souborů', hint: 'Ctrl+B', action: toggleSidebar },
    { label: 'Jen editor', hint: 'Ctrl+1', action: () => setLayoutMode('editor') },
    { label: 'Editor i diagram', hint: 'Ctrl+2', action: () => setLayoutMode('split') },
    { label: 'Jen diagram', hint: 'Ctrl+3', action: () => setLayoutMode('diagram') },
    { label: 'Přizpůsobit diagram oknu', hint: 'Ctrl+0', action: zoomFit },
    { label: 'Reset layoutu pohledu', action: resetLayout },
    { label: 'Minimapa zap/vyp', action: () => $('btn-minimap').click() },
    { label: 'Dokumentace a ADR', action: openDocs },
    { label: 'Nastavení', hint: 'Ctrl+,', action: () => openSettings('general') },
    { label: 'Zkontrolovat aktualizace', action: checkUpdate },
    { label: 'Příklad: Getting Started', action: () => loadExample('getting-started') },
    { label: 'Příklad: Big Bank plc', action: () => loadExample('big-bank') },
  ];
  for (const [format, label] of EXPORT_FORMATS) {
    commands.push({ label: `Export: ${label}`, action: () => doExport(format) });
  }
  for (const view of currentViews) {
    commands.push({ label: `Pohled: ${view.title}`, hint: view.type, action: async () => {
      currentViewKey = view.key;
      await showView();
      zoomFit();
      renderFileTree();
    } });
  }
  for (const file of recentFiles()) {
    commands.push({ label: `Nedávný: ${file.split(/[\\/]/).pop()}`, hint: file,
      action: () => openRecentFile(file) });
  }
  return commands;
}
let paletteItems = [];
let paletteIndex = 0;
function renderPalette() {
  const query = $('palette-input').value.trim().toLowerCase();
  paletteItems = paletteCommands().filter(c =>
    !query || c.label.toLowerCase().includes(query));
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  $('palette-list').innerHTML = paletteItems.map((c, i) =>
    `<button data-palette="${i}" class="${i === paletteIndex ? 'active' : ''}">` +
    `<span>${escapeHtml(c.label)}</span>` +
    (c.hint ? `<span class="palette-hint">${escapeHtml(c.hint)}</span>` : '') +
    '</button>').join('') || '<div class="menu-empty">Žádný příkaz</div>';
  $('palette-list').querySelectorAll('[data-palette]').forEach(btn =>
    btn.addEventListener('click', () => runPaletteCommand(Number(btn.dataset.palette))));
}
function openPalette() {
  $('palette-overlay').hidden = false;
  $('palette-input').value = '';
  paletteIndex = 0;
  renderPalette();
  $('palette-input').focus();
}
function closePalette() {
  $('palette-overlay').hidden = true;
  editor.focus();
}
function runPaletteCommand(index) {
  const command = paletteItems[index];
  closePalette();
  if (command) command.action();
}
$('palette-input').addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
$('palette-input').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    paletteIndex = (paletteIndex + (e.key === 'ArrowDown' ? 1 : -1) +
      paletteItems.length) % Math.max(1, paletteItems.length);
    renderPalette();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    runPaletteCommand(paletteIndex);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closePalette();
  }
});
$('palette-overlay').addEventListener('click', (e) => {
  if (e.target === $('palette-overlay')) closePalette();
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    openPalette();
  }
  if (e.key === 'Escape') {
    $('context-menu').hidden = true;
    closeMenus();
  }
});

// ------------------------------------------------- editor font size
function applyEditorFontSize(size) {
  const clamped = Math.min(18, Math.max(12, Number(size) || 13));
  document.documentElement.style.setProperty('--editor-font-size', `${clamped}px`);
  // integer line-height keeps highlight layer and textarea in sync
  document.documentElement.style.setProperty('--editor-line-height',
    `${Math.round(clamped * 1.55)}px`);
  $('settings-font-size').value = clamped;
  $('settings-font-size-value').textContent = `${clamped} px`;
  charWidthCache = 0;
  localStorage.setItem('editorFontSize', String(clamped));
  renderGutter();
  updateHighlight();
}
$('settings-font-size').addEventListener('input', (e) =>
  applyEditorFontSize(e.target.value));

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

(async () => {
  try {
    appVersion = await window.api.appVersion();
    $('version-badge').textContent = 'v' + appVersion;
    $('settings-current-version').textContent = appVersion;
    renderStatusVersion();
  } catch {}
  applyEditorFontSize(localStorage.getItem('editorFontSize') || 13);
  setLayoutMode(localStorage.getItem('layoutMode') || 'split');
  const savedWidth = Number(localStorage.getItem('editorWidth'));
  if (savedWidth >= 280) $('editor-pane').style.width = `${savedWidth}px`;
  if (localStorage.getItem('sidebarVisible') === '1') setSidebarVisible(true);
  const draft = localStorage.getItem('draft');
  if (draft) {
    setEditorSource(draft);
    $('file-name').textContent = 'workspace.dsl (rozpracováno)';
    await parse();
    zoomFit();
  } else {
    $('welcome').hidden = false;
    renderRecent();
    setStatus('Připraveno — otevři soubor, složku, nebo příklad.');
  }
  updateCursorStatus();
})();
