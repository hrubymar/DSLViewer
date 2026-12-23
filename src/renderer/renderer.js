'use strict';
const $ = (id) => document.getElementById(id);
const editor = $('editor');
let currentFile = null;
let currentExampleName = null;
let currentExamplePath = null;
let selectedElementId = null;
let selectedRelationshipId = null;
let lastSavedContent = null; // content as last read from / written to disk
let baseContentHash = null; // hash of lastSavedContent, stored with the draft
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
let externalChangePending = null; // {filePath, content} while dirty

function setStatus(html) { $('status').innerHTML = html; }
function setDirty(dirty) {
  isDirty = dirty;
  $('dirty').textContent = dirty ? t('unsaved') : '';
}
// localStorage writes can throw (quota); never let that break editing.
let storageWarned = false;
function lsSet(key, value) {
  try { localStorage.setItem(key, value); return true; }
  catch {
    pruneLocalStorage();
    try { localStorage.setItem(key, value); return true; } catch {}
    if (!storageWarned) {
      storageWarned = true;
      setStatus(`<span class="err">${escapeHtml(t('storageFull'))}</span>`);
    }
    return false;
  }
}
/** Keep localStorage bounded: cap collapsed sets and manual layouts
 *  (oldest files first), drop the legacy recents copy. */
function pruneLocalStorage() {
  try {
    localStorage.removeItem('recentFiles');
    for (const key of ['collapsedDirs', 'collapsedFiles', 'collapsedSections']) {
      const values = JSON.parse(localStorage.getItem(key) || '[]');
      if (Array.isArray(values) && values.length > 500) {
        localStorage.setItem(key, JSON.stringify(values.slice(-500)));
      }
    }
    const layouts = JSON.parse(localStorage.getItem('manualLayouts') || '{}');
    const fileKeys = Object.keys(layouts);
    if (fileKeys.length > 20) {
      const keep = new Set([currentFile || 'draft', ...fileKeys.slice(-19)]);
      for (const key of fileKeys) if (!keep.has(key)) delete layouts[key];
      localStorage.setItem('manualLayouts', JSON.stringify(layouts));
    }
  } catch {}
}
function hashContent(text) {
  let h = 5381;
  const str = String(text || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return `${str.length}:${h.toString(16)}`;
}
/**
 * Persist the draft with the identity of the file it belongs to, so
 * Ctrl+S after a restart saves the original file (not a save-as dialog)
 * and broken (unparsable) edits are not silently lost.
 */
function persistDraft() {
  lsSet('draft', JSON.stringify({
    v: 2,
    filePath: currentFile,
    exampleName: currentExampleName,
    content: reconstructSource(),
    dirty: isDirty,
    baseHash: baseContentHash,
  }));
}
let draftTimer = null;
let lastDraftAt = 0;
function persistDraftSoon() {
  const now = Date.now();
  if (now - lastDraftAt > 1000) {
    lastDraftAt = now;
    persistDraft();
    return;
  }
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => { lastDraftAt = Date.now(); persistDraft(); }, 600);
}
function resetPanelSelection() {
  panelSelection = null;
  selectedElementId = null;
  selectedRelationshipId = null;
}
/** Adopt freshly read file content as the current document. */
async function adoptFile(filePath, content, viewKey) {
  externalChangePending = null;
  currentFile = filePath;
  currentExampleName = null;
  currentExamplePath = null;
  resetPanelSelection();
  hideWelcome();
  setEditorSource(content);
  $('file-name').textContent = currentFile;
  lastSavedContent = content;
  baseContentHash = hashContent(content);
  setDirty(false);
  if (viewKey) currentViewKey = viewKey;
  rememberRecent(currentFile);
  window.api.watchFile(currentFile);
  persistDraft();
  await parse();
  zoomFit();
}

// ------------------------------------------------- syntax highlighting
const DSL_KEYWORDS = new Set(('workspace model views configuration archetypes group person ' +
  'softwaresystem container component deploymentenvironment deploymentnode infrastructurenode ' +
  'containerinstance softwaresysteminstance deploymentgroup element systemlandscape systemcontext ' +
  'deployment dynamic filtered custom image include exclude autolayout animation title description ' +
  'styles element relationship tags tag technology url properties perspectives healthcheck ' +
  'impliedrelationships enterprise terminology branding themes theme defaultview docs decisions').split(' '));
const TOKEN_PATTERN = new RegExp(
  '("[^"]*")' +                      // string
  '|(//.*$|#.*$)' +                  // comment
  '|(![A-Za-z]+)' +                  // directive
  '|(--[A-Za-z]+->|->)' +            // arrow
  '|\\b([A-Za-z][A-Za-z0-9]*)\\b', 'gm');
function tokenizeLine(line) {
  const segments = [];
  let last = 0;
  TOKEN_PATTERN.lastIndex = 0;
  let m;
  while ((m = TOKEN_PATTERN.exec(line)) !== null) {
    if (m.index > last) segments.push({ start: last, end: m.index, cls: '' });
    const [match, str, comment, directive, arrow, word] = m;
    const cls = str ? 'tok-str' : comment ? 'tok-com' : directive ? 'tok-dir'
      : arrow ? 'tok-arrow'
      : (word && DSL_KEYWORDS.has(word.toLowerCase())) ? 'tok-kw' : '';
    segments.push({ start: m.index, end: m.index + match.length, cls });
    last = m.index + match.length;
    if (!match.length) TOKEN_PATTERN.lastIndex += 1;
  }
  if (last < line.length) segments.push({ start: last, end: line.length, cls: '' });
  return segments;
}
// Per-line highlight cache: a keystroke only re-tokenizes the edited
// line instead of the whole file (835 elements: ~110 ms -> ~1 ms).
const highlightLineCache = new Map();
function highlightLine(line, decos) {
  const decoKey = decos && decos.length
    ? decos.map(d => `${d.start}:${d.end}:${d.cls}`).join(',')
    : '';
  const cacheKey = decoKey ? `${line}\0${decoKey}` : line;
  const cached = highlightLineCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let out = '';
  for (const seg of tokenizeLine(line)) {
    if (!decos || !decos.length) {
      const text = escapeHtml(line.slice(seg.start, seg.end));
      out += seg.cls ? `<span class="${seg.cls}">${text}</span>` : text;
      continue;
    }
    // split the token segment at decoration boundaries
    const cuts = [seg.start, seg.end];
    for (const d of decos) {
      if (d.start > seg.start && d.start < seg.end) cuts.push(d.start);
      if (d.end > seg.start && d.end < seg.end) cuts.push(d.end);
    }
    cuts.sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (a === b) continue;
      const deco = decos.find(d => a >= d.start && b <= d.end);
      const cls = seg.cls && deco ? `${seg.cls} ${deco.cls}`
        : (seg.cls || (deco ? deco.cls : ''));
      const text = escapeHtml(line.slice(a, b));
      out += cls ? `<span class="${cls}">${text}</span>` : text;
    }
  }
  if (highlightLineCache.size > 10000) highlightLineCache.clear();
  highlightLineCache.set(cacheKey, out);
  return out;
}
// decorations: Map lineIndex -> [{start, end, cls}] in visible-text coords
function highlightDsl(source, decorations) {
  const lines = source.split('\n');
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    out[i] = highlightLine(lines[i], decorations && decorations.get(i));
  }
  return out.join('\n');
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
let findVersion = 0;
/**
 * Linear decorations: line starts are computed once and matches are
 * swept in order (the old per-match slice+split was quadratic:
 * 3339 matches took ~115 ms).
 */
function decorationsForMatches(text, matches, current, brackets) {
  const decorations = new Map();
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const add = (offset, length, cls) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    const column = offset - lineStarts[lo];
    if (!decorations.has(lo)) decorations.set(lo, []);
    decorations.get(lo).push({ start: column, end: column + length, cls });
  };
  (matches || []).forEach((m, i) =>
    add(m.start, m.end - m.start, i === current ? 'find-current' : 'find-match'));
  for (const pos of brackets || []) add(pos, 1, 'bracket-match');
  return decorations;
}
function editorDecorations() {
  return decorationsForMatches(
    editor.value, findMatches, findCurrent, bracketPairPositions());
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
  const pos = editor.selectionStart || 0;
  const text = editor.value;
  let line = 0;
  for (let i = 0; i < pos && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}
let lastHighlightSignature = null;
let diagnosticsVersion = 0;
function updateHighlight() {
  if ($('main').dataset.layout === 'diagram') return;
  const source = editor.value;
  const current = currentLineIndex();
  // Skip the innerHTML rebuild when nothing visible changed (parse
  // used to re-highlight at least twice per keystroke).
  const signature = `${source.length}:${hashContent(source)}|${current}|` +
    `${diagnosticsVersion}|${findVersion}|${findCurrent}|${editor.selectionStart}`;
  if (signature === lastHighlightSignature) { syncHighlightScroll(); return; }
  lastHighlightSignature = signature;
  const visible = visibleLines();
  const highlighted = highlightDsl(source, editorDecorations()).split('\n');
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
    const rows = $('gutter').children;
    const current = currentLineIndex();
    for (let i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('current', i === current);
    }
  });
}

// ------------------------------------------------------ recent files
// Recent files are owned by the main process (it only accepts paths it
// handed out itself); the renderer keeps a display copy.
let recentCache = [];
function rememberRecent(filePath) {
  if (!filePath) return;
  recentCache = [filePath, ...recentCache.filter(f => f !== filePath)].slice(0, 10);
  renderRecent();
  if (window.api.rememberRecent) {
    window.api.rememberRecent(filePath).then(list => {
      if (Array.isArray(list)) { recentCache = list; renderRecent(); }
    }).catch(() => {});
  }
}
function recentFiles() { return recentCache; }
async function loadRecents() {
  try {
    let legacy = [];
    try { legacy = JSON.parse(localStorage.getItem('recentFiles') || '[]'); } catch {}
    if (legacy.length && window.api.importRecents) {
      recentCache = await window.api.importRecents(legacy);
      try { localStorage.removeItem('recentFiles'); } catch {}
    } else if (window.api.getRecents) {
      recentCache = await window.api.getRecents();
    }
  } catch {}
  renderRecent();
}
function renderRecent() {
  const recent = recentFiles();
  $('recent-menu').innerHTML = recent.length
    ? recent.map(f => `<button data-recent="${escapeHtml(f)}" title="${escapeHtml(f)}">${escapeHtml(f.split(/[\\/]/).pop())}</button>`).join('')
    : `<div class="menu-empty">${t('noRecent')}</div>`;
  $('recent-menu').querySelectorAll('[data-recent]').forEach(btn =>
    btn.addEventListener('click', () => { closeMenus(); openRecentFile(btn.dataset.recent); }));
  $('welcome-recent').innerHTML = recent.length
    ? recent.map(f => `<button data-recent="${escapeHtml(f)}" title="${escapeHtml(f)}">${escapeHtml(f)}</button>`).join('')
    : `<div class="welcome-empty">${t('noRecentYet')}</div>`;
  $('welcome-recent').querySelectorAll('[data-recent]').forEach(btn =>
    btn.addEventListener('click', () => openRecentFile(btn.dataset.recent)));
}
async function openRecentFile(filePath) {
  if (!confirmDiscard()) return;
  try {
    const file = await window.api.readFilePath(filePath);
    await adoptFile(file.filePath, file.content);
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
    parts.push(`<p>${t('docsEmpty')}</p>`);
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
  lastDialogReturnFocus = document.activeElement;
  $('docs-overlay').hidden = false;
  $('btn-close-docs').focus();
}
let lastDialogReturnFocus = null;
function closeOverlay(overlayId) {
  $(overlayId).hidden = true;
  if (lastDialogReturnFocus && lastDialogReturnFocus.focus) {
    lastDialogReturnFocus.focus();
  }
  lastDialogReturnFocus = null;
}
function trapTab(e, overlayId) {
  if (e.key !== 'Tab' || $(overlayId).hidden) return;
  const focusable = [...$(overlayId).querySelectorAll(
    'button, input, select, a[href], [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.disabled && el.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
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
let visibleCache = null; // {source, foldedKey, out}
function visibleLines() {
  const foldedKey = [...foldedStarts].sort((a, b) => a - b).join(',');
  if (visibleCache && visibleCache.source === fullSource &&
      visibleCache.foldedKey === foldedKey) return visibleCache.out;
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
      text: folded ? `${text} … (${end - orig}) }` : text,
      foldEnd: end || null,
      folded: !!folded,
    });
    if (folded) skipUntil = end;
  });
  visibleCache = { source: fullSource, foldedKey, out };
  return out;
}
let lastValidDisplay = '';
function renderEditorDisplay() {
  const visible = visibleLines();
  // Preserve cursor + scroll across the rewrite (fold toggles etc.).
  const selStart = editor.selectionStart || 0;
  const selEnd = editor.selectionEnd || 0;
  const scrollTop = editor.scrollTop;
  const scrollLeft = editor.scrollLeft;
  editor.value = visible.map(v => v.text).join('\n');
  lastValidDisplay = editor.value;
  const clampPos = (pos) => Math.min(pos, editor.value.length);
  try { editor.setSelectionRange(clampPos(selStart), clampPos(selEnd)); } catch {}
  editor.scrollTop = scrollTop;
  editor.scrollLeft = scrollLeft;
  renderGutter(visible);
  updateHighlight();
}
function unfoldAll() {
  if (!foldedStarts.size) return;
  // Map the cursor from folded coordinates to the unfolded text so
  // unfolding does not throw the user back to a random offset.
  const visible = visibleLines();
  const before = editor.value.slice(0, editor.selectionStart || 0);
  const lineIndex = before.split('\n').length - 1;
  const column = before.length - (before.lastIndexOf('\n') + 1);
  const origLine = visible[lineIndex] ? visible[lineIndex].orig : lineIndex + 1;
  getEditorSource();
  foldedStarts = new Set();
  renderEditorDisplay();
  const lines = editor.value.split('\n');
  const offset = lines.slice(0, origLine - 1)
    .reduce((sum, l) => sum + l.length + 1, 0) +
    Math.min(column, (lines[origLine - 1] || '').length);
  try { editor.setSelectionRange(offset, offset); } catch {}
}
/**
 * Guard against corrupting the source by editing/deleting a folded
 * placeholder: the hidden lines only exist in fullSource, so a damaged
 * placeholder would silently drop them on reconstruction. Revert the
 * edit and tell the user to unfold first.
 */
function guardFoldPlaceholders() {
  if (!foldedStarts.size) { lastValidDisplay = editor.value; return true; }
  const expected = visibleLines().filter(v => v.folded)
    .map(v => v.text.match(/… \(\d+\) \}$/)[0]);
  const actual = editor.value.match(/… \(\d+\) \}/g) || [];
  const intact = actual.length === expected.length &&
    expected.every(suffix => editor.value.includes(suffix));
  if (intact) { lastValidDisplay = editor.value; return true; }
  const pos = Math.min(editor.selectionStart || 0, lastValidDisplay.length);
  editor.value = lastValidDisplay;
  editor.setSelectionRange(pos, pos);
  setStatus(`<span class="err">${escapeHtml(t('foldGuard'))}</span>`);
  updateHighlight();
  return false;
}
function setEditorSource(content, options) {
  const preserve = options && options.preserveView;
  let cursorLine = 0;
  let cursorColumn = 0;
  let scrollTop = 0;
  let scrollLeft = 0;
  let keptFolds = new Set();
  if (preserve) {
    const visible = visibleLines();
    cursorLine = currentLineIndex();
    const lineStart = editor.value.lastIndexOf('\n',
      (editor.selectionStart || 0) - 1) + 1;
    cursorColumn = (editor.selectionStart || 0) - lineStart;
    const orig = visible[cursorLine] ? visible[cursorLine].orig : cursorLine + 1;
    cursorLine = orig - 1;
    scrollTop = editor.scrollTop;
    scrollLeft = editor.scrollLeft;
    keptFolds = new Set(foldedStarts);
  }
  fullSource = content;
  if (preserve && keptFolds.size) {
    const ranges = computeFoldRanges(content);
    foldedStarts = new Set([...keptFolds].filter(line => ranges.has(line)));
  } else {
    foldedStarts = new Set();
  }
  lastHighlightSignature = null;
  renderEditorDisplay();
  if (preserve) {
    const visible = visibleLines();
    let index = visible.findIndex(v => v.orig === cursorLine + 1);
    if (index < 0) index = Math.min(cursorLine, visible.length - 1);
    const lines = editor.value.split('\n');
    const offset = lines.slice(0, Math.max(0, index))
      .reduce((sum, l) => sum + l.length + 1, 0) +
      Math.min(cursorColumn, (lines[index] || '').length);
    try { editor.setSelectionRange(offset, offset); } catch {}
    editor.scrollTop = scrollTop;
    editor.scrollLeft = scrollLeft;
  } else {
    editor.setSelectionRange(0, 0);
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
  }
  syncHighlightScroll();
}
/**
 * Reconstruct the full source from the possibly folded display text,
 * without mutating the editor (safe to call on every keystroke).
 * Also returns where each fold starts in the reconstructed source, so
 * structural edits (adding/removing lines) while folded keep the fold
 * state instead of unfolding everything and losing the cursor.
 */
function reconstructWithFolds() {
  if (!foldedStarts.size) return { source: editor.value, foldedStarts: new Set() };
  const visible = visibleLines();
  const edited = editor.value.split('\n');
  const fullLines = fullSource.split('\n');
  if (edited.length === visible.length) {
    visible.forEach((v, i) => {
      let text = edited[i];
      if (v.folded) text = text.replace(/\s*… \(\d+\) \}\s*$/, '');
      fullLines[v.orig - 1] = text;
    });
    return { source: fullLines.join('\n'), foldedStarts: new Set(foldedStarts) };
  }
  // Lines added/removed while folded: expand placeholders back and
  // remap each fold to its new start line in the expanded source.
  const out = [];
  const newFoldedStarts = new Set();
  let foldIndex = 0;
  const foldedList = visible.filter(v => v.folded);
  for (const line of edited) {
    const placeholder = line.match(/^(.*?)\s*… \(\d+\) \}\s*$/);
    if (placeholder && foldIndex < foldedList.length) {
      const v = foldedList[foldIndex++];
      newFoldedStarts.add(out.length + 1);
      out.push(placeholder[1]);
      for (let o = v.orig + 1; o <= v.foldEnd; o++) out.push(fullLines[o - 1]);
    } else {
      out.push(line);
    }
  }
  return { source: out.join('\n'), foldedStarts: newFoldedStarts };
}
function reconstructSource() {
  return reconstructWithFolds().source;
}
function getEditorSource() {
  if (!foldedStarts.size) {
    fullSource = editor.value;
    return fullSource;
  }
  const oldVisible = visibleLines();
  const before = editor.value.slice(0, editor.selectionStart || 0);
  const cursorLine = before.split('\n').length - 1;
  const cursorColumn = before.length - (before.lastIndexOf('\n') + 1);
  const cursorOrig = oldVisible[cursorLine] ? oldVisible[cursorLine].orig : cursorLine + 1;
  const { source, foldedStarts: remapped } = reconstructWithFolds();
  const lineCountChanged = editor.value.split('\n').length !== oldVisible.length;
  fullSource = source;
  foldedStarts = remapped;
  // The remapped folds must reproduce exactly what is on screen. An
  // edit that changes brace balance can invalidate fold ranges; only
  // then fall back to unfolding (source stays intact, cursor mapped).
  const nowVisible = visibleLines();
  const edited = editor.value.split('\n');
  const consistent = nowVisible.length === edited.length &&
    nowVisible.every((v, i) => v.text === edited[i]);
  if (!consistent) {
    foldedStarts = new Set();
    renderEditorDisplay();
    const lines = editor.value.split('\n');
    const offset = lines.slice(0, cursorOrig - 1)
      .reduce((sum, l) => sum + l.length + 1, 0) +
      Math.min(cursorColumn, (lines[cursorOrig - 1] || '').length);
    try { editor.setSelectionRange(offset, offset); } catch {}
  } else if (lineCountChanged) {
    // Keep folds (remapped to the new line numbers) and leave the
    // editor text/cursor untouched; only the gutter numbers change.
    lastValidDisplay = editor.value;
    renderGutter();
  }
  return fullSource;
}
let lastGutterSignature = null;
function renderGutter(visible) {
  if ($('main').dataset.layout === 'diagram') return;
  const gutter = $('gutter');
  const rows = visible || visibleLines();
  const currentOrig = (rows[currentLineIndex()] || {}).orig;
  const signature = rows.map(v => {
    const diags = lineDiagnostics.get(v.orig) || [];
    const severity = diags.some(d => d.severity === 'error') ? 'e'
      : diags.length ? 'w' : '';
    return `${v.orig}${v.foldEnd ? (v.folded ? '>' : 'v') : ''}${severity}`;
  }).join('|') + `#${currentOrig}|${currentLang}`;
  if (signature === lastGutterSignature && gutter.children.length === rows.length) {
    gutter.scrollTop = editor.scrollTop;
    return;
  }
  const structureChanged = gutter.children.length !== rows.length ||
    !lastGutterSignature ||
    lastGutterSignature.split('#')[0].split('|').length !== rows.length;
  lastGutterSignature = signature;
  if (!structureChanged) {
    // Same row count: update rows in place instead of rebuilding the
    // DOM (and listeners) of every line on each parse.
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i];
      const row = gutter.children[i];
      const diags = lineDiagnostics.get(v.orig) || [];
      const severity = diags.some(d => d.severity === 'error') ? 'error'
        : diags.length ? 'warning' : '';
      row.className = `gutter-row${v.orig === currentOrig ? ' current' : ''}`;
      row.dataset.line = v.orig;
      const marker = row.children[0];
      marker.className = `gutter-marker ${severity}`;
      marker.dataset.line = v.orig;
      marker.textContent = severity ? '●' : '';
      const fold = row.children[1];
      fold.dataset.fold = v.orig;
      fold.textContent = v.foldEnd ? (v.folded ? '▸' : '▾') : '';
      if (v.foldEnd) {
        fold.setAttribute('aria-label', t('foldToggle', { line: v.orig }));
        fold.setAttribute('aria-expanded', v.folded ? 'false' : 'true');
      } else {
        fold.removeAttribute('aria-label');
        fold.removeAttribute('aria-expanded');
      }
      row.children[2].textContent = v.orig;
    }
    gutter.scrollTop = editor.scrollTop;
    return;
  }
  gutter.innerHTML = rows.map(v => {
    const diags = lineDiagnostics.get(v.orig) || [];
    const severity = diags.some(d => d.severity === 'error') ? 'error'
      : diags.length ? 'warning' : '';
    const fold = v.foldEnd
      ? `<button type="button" class="gutter-fold" data-fold="${v.orig}" tabindex="-1" aria-expanded="${v.folded ? 'false' : 'true'}" aria-label="${escapeHtml(t('foldToggle', { line: v.orig }))}">${v.folded ? '▸' : '▾'}</button>`
      : `<span class="gutter-fold" data-fold="${v.orig}"></span>`;
    return `<div class="gutter-row${v.orig === currentOrig ? ' current' : ''}" data-line="${v.orig}">
      <span class="gutter-marker ${severity}" data-line="${v.orig}">${severity ? '●' : ''}</span>
      ${fold}
      <span class="gutter-num">${v.orig}</span>
    </div>`;
  }).join('');
  gutter.scrollTop = editor.scrollTop;
}
function toggleFoldAtLine(line) {
  getEditorSource();
  if (foldedStarts.has(line)) foldedStarts.delete(line);
  else foldedStarts.add(line);
  renderEditorDisplay();
}
// One delegated gutter handler set, not per-row listeners.
$('gutter').addEventListener('click', (e) => {
  const fold = e.target.closest('[data-fold]');
  if (fold && fold.textContent) { toggleFoldAtLine(Number(fold.dataset.fold)); return; }
  const marker = e.target.closest('.gutter-marker');
  if (marker) showLineBubble(Number(marker.dataset.line), marker);
});
$('gutter').addEventListener('mouseover', (e) => {
  const marker = e.target.closest('.gutter-marker');
  if (marker) showLineBubble(Number(marker.dataset.line), marker);
});
$('gutter').addEventListener('mouseleave', () => { $('line-bubble').hidden = true; });
function showLineBubble(line, anchor) {
  const diags = lineDiagnostics.get(line) || [];
  if (!diags.length) return;
  const bubble = $('line-bubble');
  bubble.innerHTML = diags.map(d =>
    `<div class="${d.severity}"><strong>${d.severity === 'error' ? t('errorWord') : t('warningWord')} (${t('lineLabel', { line }).trim()}):</strong> ${escapeHtml(d.message)}</div>`).join('');
  const rect = anchor.getBoundingClientRect();
  const wrap = document.querySelector('.editor-wrap').getBoundingClientRect();
  bubble.style.left = `${rect.right - wrap.left + 8}px`;
  bubble.style.top = `${rect.top - wrap.top}px`;
  bubble.hidden = false;
}
function setLineDiagnostics(warnings, errorText) {
  diagnosticsVersion += 1;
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
  if ((e.ctrlKey || e.metaKey) && e.key === '.') {
    e.preventDefault();
    const visible = visibleLines();
    const orig = (visible[currentLineIndex()] || {}).orig;
    if (orig) toggleFoldAtLine(orig);
  }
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

function problemLabels() {
  return {
    errorWord: t('errorWord'), warningWord: t('warningWord'),
    infoWord: t('infoWord'), lineLabel: t('lineLabel', { line: '{line}' }),
    typeLabel: t('typeLabel', { type: '{type}' }),
  };
}
function problemText(item) {
  return window.ProblemsCore.formatProblemText(item, problemLabels());
}
async function copyProblem(item) {
  try {
    await navigator.clipboard.writeText(problemText(item));
    setStatus(escapeHtml(t('problemCopied')));
  } catch {
    setStatus(`<span class="err">${escapeHtml(t('problemCopyFailed'))}</span>`);
  }
}
let problemsCsvExportInFlight = false;
async function exportProblemsCsv() {
  if (problemsCsvExportInFlight) return;
  if (!problemsItems.length) {
    setStatus(escapeHtml(t('noProblemsToExport')));
    return;
  }
  problemsCsvExportInFlight = true;
  $('problems-export-csv').disabled = true;
  try {
    const items = problemsItems.map(i => ({
      severity: i.severity, line: i.line || null,
      type: i.type || null, message: i.message,
    }));
    const file = currentFile || currentExamplePath ||
      (currentExampleName ? `${currentExampleName}.dsl` : '');
    const target = await window.api.exportProblemsCsv(items, file);
    if (target) {
      setStatus(escapeHtml(t('problemsExported',
        { count: items.length, path: target })));
    } // canceled dialog: no status, nothing written
  } catch (err) {
    setStatus(`<span class="err">${escapeHtml(
      t('problemsExportFailed', { error: err.message }))}</span>`);
  } finally {
    problemsCsvExportInFlight = false;
    $('problems-export-csv').disabled = !problemsItems.length;
  }
}
function renderProblems() {
  const errors = problemsItems.filter(i => i.severity === 'error').length;
  const warnings = problemsItems.filter(i => i.severity === 'warning').length;
  const panel = $('problems');
  panel.hidden = !problemsItems.length;
  $('problems-count').textContent = problemsItems.length ? `(${problemsItems.length})` : '';
  $('problems-export-csv').disabled =
    !problemsItems.length || problemsCsvExportInFlight;
  const statusBtn = $('status-problems');
  statusBtn.hidden = !(errors + warnings);
  statusBtn.innerHTML =
    (errors ? `<span class="err-count">● ${errors}</span> ` : '') +
    (warnings ? `<span class="warn-count">▲ ${warnings}</span>` : '');
  if (panel.classList.contains('collapsed')) return; // counts only
  // Keep the index into problemsItems on each row: the context menu
  // (copy whole problem) must act on the item, not on rendered text.
  const shown = problemsItems
    .map((item, index) => ({ item, index }))
    .filter(({ item }) =>
      problemsFilter === 'all' || item.severity === problemsFilter);
  $('problems-list').innerHTML = shown.map(({ item, index }) => {
    const label = problemText(item);
    return item.line
      ? `<button class="problem-item ${item.severity}" data-problem-index="${index}" data-problem-line="${item.line}">${escapeHtml(label)}</button>`
      : `<div class="problem-item ${item.severity}" data-problem-index="${index}">${escapeHtml(label)}</div>`;
  }).join('') || `<div class="problem-item info">${t('noItemsFilter')}</div>`;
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
let parseInFlight = false;
let parseQueued = false;
let parseWaiters = [];
let lastParsedSourceKey = null;
let lastGoodDocKey = null;
const docKey = () => currentFile || (currentExampleName ? `example:${currentExampleName}` : 'draft');
/**
 * Coalesced parse: while one parse runs, further requests collapse into
 * a single trailing parse of the latest source instead of queueing a
 * full reparse per keystroke burst / view switch.
 */
async function parse() {
  if (parseInFlight) {
    parseQueued = true;
    return new Promise(resolve => parseWaiters.push(resolve));
  }
  parseInFlight = true;
  try {
    await parseOnce();
  } finally {
    parseInFlight = false;
    if (parseQueued) {
      parseQueued = false;
      const waiters = parseWaiters;
      parseWaiters = [];
      parse().then(() => waiters.forEach(resolve => resolve()));
    }
  }
}
async function parseOnce() {
  const seq = ++parseSeq;
  const source = getEditorSource();
  const { ok, result, error, scanned } = await window.api.parse(source, currentFile || currentExamplePath, manualLayoutsForCurrentFile(), currentViewKey, currentLang);
  if (seq !== parseSeq) return; // a newer parse superseded this one
  if (!ok) {
    setLineDiagnostics([], error);
    setStatus(`<span class="err">${escapeHtml(t('parseError', { error }))}</span>`);
    const m = String(error).match(/řádek\s+(\d+)|line\s+(\d+)/i);
    problemsItems = [{ severity: 'error', message: String(error),
      line: m ? Number(m[1] || m[2]) : null }];
    renderProblems();
    // Text scan reaches the model panel too, not just the file tree.
    currentViews = [];
    currentModel = scanned && (scanned.elements.length || scanned.relationships.length || (scanned.views || []).length)
      ? { elements: scanned.elements, relationships: scanned.relationships,
          scannedViews: scanned.views, includes: scanned.includes, scanned: true }
      : { elements: [], relationships: [], includes: scanned ? scanned.includes : [] };
    renderFileTree();
    renderModelPanel();
    if (lastGoodDocKey !== docKey()) {
      // broken file just opened: do not keep the previous file's diagram
      $('diagram').innerHTML = '';
      $('diagram-title').textContent = t('noViewTitle');
      applyZoom();
      updateMinimap();
    }
    persistDraft(); // broken edits survive a restart
    return;
  }
  setLineDiagnostics(result.warnings, null);
  // Preserve already-rendered view SVGs when the source is unchanged
  // (view switch): main renders only the requested view per parse.
  const sourceKey = `${hashContent(source)}|${currentFile || ''}`;
  if (sourceKey === lastParsedSourceKey) {
    const oldSvg = new Map(currentViews.filter(v => v.svg).map(v => [v.key, v.svg]));
    for (const v of result.views) if (!v.svg && oldSvg.has(v.key)) v.svg = oldSvg.get(v.key);
  }
  lastParsedSourceKey = sourceKey;
  lastGoodDocKey = docKey();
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
  $('status-stats').textContent = t('statsLine', result.stats);
  setStatus(problemsItems.length
    ? escapeHtml(t('findings', { name: result.name, count: problemsItems.length }))
    : escapeHtml(result.name));
  persistDraft();
}

async function showView() {
  let view = currentViews.find(v => v.key === currentViewKey);
  if (view && !view.svg) {
    setStatus(escapeHtml(t('renderingView')));
    await new Promise(r => requestAnimationFrame(r));
    await parse();
    view = currentViews.find(v => v.key === currentViewKey);
  }
  if (!view) {
    const scannedView = (currentModel.scannedViews || []).find(v => v.key === currentViewKey);
    if (scannedView) {
      // found by text scan only: keep the last good diagram, say why
      setStatus(`<span class="err">${escapeHtml(t('scannedViewNote', { title: scannedView.title }))}</span>`);
      renderModelPanel();
      return;
    }
    $('diagram-title').textContent = t('noViewTitle');
    $('diagram').innerHTML = `<p style="color:#556;padding:20px">${escapeHtml(t('addViewsHint'))}</p>`;
    applyZoom();
    updateMinimap();
    return;
  }
  $('diagram-title').textContent = view.title;
  $('diagram').innerHTML = view.svg || '';
  $('diagram').querySelectorAll('.node').forEach(node => {
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', t('diagramNode', { id: node.dataset.id || '' }));
  });
  applyZoom();
  applySelection();
  recordViewHistory();
  updateMinimap();
}
function applyZoom() {
  if (!Number.isFinite(zoom) || zoom <= 0) zoom = 1;
  zoom = Math.min(4, Math.max(0.1, zoom));
  const diagram = $('diagram');
  diagram.style.transform = `scale(${zoom})`;
  // The layout box must match the scaled size, otherwise the scrollable
  // area stays at the unscaled size and zoomed-in content on the
  // right/bottom is unreachable.
  const svg = diagram.querySelector('svg');
  if (svg) {
    const w = Number(svg.getAttribute('width')) || 800;
    const h = Number(svg.getAttribute('height')) || 500;
    diagram.style.width = `${Math.ceil((w + 24) * zoom)}px`;
    diagram.style.height = `${Math.ceil((h + 24) * zoom)}px`;
  } else {
    diagram.style.width = '';
    diagram.style.height = '';
  }
  $('zoom-level').textContent = `${Math.round(zoom * 100)} %`;
  updateMinimapViewport();
}
let pendingZoomFit = false;
function zoomFit() {
  const svg = $('diagram').querySelector('svg');
  if (!svg) return;
  const viewport = $('diagram-viewport');
  // Editor-only mode: the viewport has no size and the naive formula
  // produced a negative zoom. Defer until the diagram is visible.
  if (viewport.clientWidth < 60 || viewport.clientHeight < 60) {
    pendingZoomFit = true;
    return;
  }
  pendingZoomFit = false;
  const w = Number(svg.getAttribute('width')) || 800;
  const h = Number(svg.getAttribute('height')) || 500;
  zoom = Math.min(1.4, Math.max(0.1,
    Math.min((viewport.clientWidth - 30) / w, (viewport.clientHeight - 30) / h)));
  applyZoom();
}

function scheduleParse() {
  if (!guardFoldPlaceholders()) return;
  setDirty(true);
  scheduleHighlight();
  persistDraftSoon();
  clearTimeout(parseTimer);
  parseTimer = setTimeout(parse, 350);
}
editor.addEventListener('input', scheduleParse);
$('btn-zoom-in').addEventListener('click', () => { zoom = Math.min(zoom * 1.2, 4); applyZoom(); });
$('btn-zoom-out').addEventListener('click', () => { zoom = Math.max(zoom / 1.2, 0.1); applyZoom(); });
$('btn-zoom-fit').addEventListener('click', zoomFit);

function confirmDiscard() {
  return !isDirty || window.confirm(t('confirmDiscard'));
}
let openInFlight = false;
async function open() {
  if (openInFlight) return;
  if (!confirmDiscard()) return;
  openInFlight = true;
  try { await openOnce(); } finally { openInFlight = false; }
}
async function openOnce() {
  let file;
  try { file = await window.api.openFile(); }
  catch (e) { setStatus(`<span class="err">${escapeHtml(t('cannotOpenFile', { error: e.message }))}</span>`); return; }
  if (!file) return;
  if (file.unsupported) {
    setStatus(`<span class="err">${escapeHtml(file.message || t('unsupportedFile', { name: file.filePath }))}</span>`);
    return;
  }
  await adoptFile(file.filePath, file.content);
}
let saveInFlight = false;
async function save(as) {
  if (saveInFlight) return; // Ctrl+S spam must not race two writes/dialogs
  saveInFlight = true;
  try {
    await saveOnce(as);
  } finally {
    saveInFlight = false;
  }
}
async function saveOnce(as) {
  if (!as && externalChangePending && currentFile &&
      externalChangePending.filePath === currentFile) {
    if (!window.confirm(t('fileChangedConflictConfirm'))) {
      setStatus(`<span class="err">${escapeHtml(t('fileChangedConflict'))}</span>`);
      return;
    }
    externalChangePending = null;
  }
  const snapshot = getEditorSource();
  let target;
  try { target = await window.api.saveFile(as ? null : currentFile, snapshot); }
  catch (e) { setStatus(`<span class="err">${escapeHtml(t('cannotSave', { error: e.message }))}</span>`); return; }
  if (target) {
    currentFile = target;
    currentExampleName = null;
    currentExamplePath = null;
    $('file-name').textContent = target;
    lastSavedContent = snapshot;
    baseContentHash = hashContent(snapshot);
    externalChangePending = null;
    // Edits made while the save dialog/write was in flight stay dirty.
    setDirty(getEditorSource() !== snapshot);
    rememberRecent(currentFile);
    window.api.watchFile(currentFile);
    persistDraft();
    setStatus(escapeHtml(t('savedTo', { path: target })));
  }
}
$('btn-open').addEventListener('click', open);
$('btn-save').addEventListener('click', () => save(false));
async function loadExample(name, viewKey) {
  if (!confirmDiscard()) return;
  const example = await window.api.loadExample(name);
  currentFile = null;
  currentExampleName = name;
  currentExamplePath = example.filePath || null;
  resetPanelSelection();
  window.api.watchFile(null);
  hideWelcome();
  setEditorSource(example.content);
  $('file-name').textContent = t('exampleLabel', { name });
  lastSavedContent = example.content;
  baseContentHash = hashContent(example.content);
  setDirty(false);
  if (viewKey) currentViewKey = viewKey;
  persistDraft();
  await parse();
  zoomFit();
}
document.querySelectorAll('[data-example]').forEach(btn =>
  btn.addEventListener('click', () => { closeMenus(); loadExample(btn.dataset.example); }));

// toolbar dropdown menus
const EXPORT_FORMATS = [
  ['svg', 'SVG'], ['png', 'PNG'], ['mermaid', 'Mermaid'],
  ['plantuml', 'PlantUML (C4)'], ['dot', 'Graphviz DOT'],
  ['json', 'Structurizr JSON'], ['websequencediagrams', 'WebSequenceDiagrams'],
  ['ilograph', 'Ilograph (YAML)'], ['theme', null], ['dsl', 'DSL'],
];
function renderExportMenu() {
  $('export-menu').innerHTML = EXPORT_FORMATS.map(([format, label]) =>
    `<button data-export="${format}">${label || t('themeJson')}</button>`).join('');
  $('export-menu').querySelectorAll('[data-export]').forEach(btn =>
    btn.addEventListener('click', () => { closeMenus(); doExport(btn.dataset.export); }));
}
renderExportMenu();
function closeMenus() {
  document.querySelectorAll('.menu').forEach(m => { m.hidden = true; });
  document.querySelectorAll('[aria-haspopup="menu"]').forEach(btn =>
    btn.setAttribute('aria-expanded', 'false'));
}
for (const [btnId, menuId] of [['btn-export', 'export-menu'],
    ['btn-recent', 'recent-menu'], ['btn-example', 'example-menu']]) {
  $(btnId).setAttribute('aria-expanded', 'false');
  $(btnId).setAttribute('aria-controls', menuId);
  $(btnId).addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $(menuId);
    const wasHidden = menu.hidden;
    closeMenus();
    menu.hidden = !wasHidden;
    $(btnId).setAttribute('aria-expanded', wasHidden ? 'true' : 'false');
    if (wasHidden) {
      menu.querySelectorAll('button').forEach(btn =>
        btn.setAttribute('role', 'menuitem'));
    }
  });
  $(btnId).addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && $(menuId).hidden) {
      e.preventDefault();
      $(btnId).click();
      const first = $(menuId).querySelector('button');
      if (first) first.focus();
    }
  });
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.dropdown')) closeMenus();
});
document.addEventListener('keydown', (e) => {
  const menu = e.target.closest && e.target.closest('.menu:not([hidden])');
  if (!menu) return;
  const items = [...menu.querySelectorAll('button')];
  const index = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = items[(index +
      (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    if (next) next.focus();
  } else if (e.key === 'Home') {
    e.preventDefault();
    if (items[0]) items[0].focus();
  } else if (e.key === 'End') {
    e.preventDefault();
    if (items.length) items[items.length - 1].focus();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeMenus();
    $('context-menu').hidden = true;
    editor.focus();
  }
});

async function exportPng() {
  let view = currentViews.find(v => v.key === currentViewKey);
  if (view && !view.svg) { await showView(); view = currentViews.find(v => v.key === currentViewKey); }
  if (!view || !view.svg) return;
  const blob = new Blob([view.svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
  // Cap the raster size: huge diagrams would allocate gigabytes.
  const MAX_PNG_SIDE = 16000;
  const MAX_PNG_PIXELS = 120000000;
  let scale = 2;
  scale = Math.min(scale,
    MAX_PNG_SIDE / Math.max(1, img.width),
    MAX_PNG_SIDE / Math.max(1, img.height),
    Math.sqrt(MAX_PNG_PIXELS / Math.max(1, img.width * img.height)));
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
  if (saved) setStatus(escapeHtml(t('exportedTo', { path: saved })));
}

let exportInFlight = false;
async function doExport(format) {
  if (!format || exportInFlight) return;
  exportInFlight = true;
  try {
    if (format === 'png') { await exportPng(); return; }
    const saved = await window.api.exportDiagram(format, getEditorSource(), currentFile || currentExamplePath, currentViewKey, manualLayoutsForCurrentFile());
    if (saved) setStatus(escapeHtml(t('exportedTo', { path: saved })));
  } catch (e) {
    setStatus(`<span class="err">${escapeHtml(t('exportFailed', { error: e.message }))}</span>`);
  } finally {
    exportInFlight = false;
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
  lsSet('collapsedDirs', JSON.stringify([...collapsedDirs].slice(-500)));
  lsSet('collapsedFiles', JSON.stringify([...collapsedFiles].slice(-500)));
}
function setSidebarVisible(visible) {
  $('sidebar').hidden = !visible;
  $('activity-explorer').classList.toggle('active', visible);
  lsSet('sidebarVisible', visible ? '1' : '0');
  if (visible) renderFileTree();
}
function toggleSidebar() {
  if ($('sidebar').hidden && !folderData) { openFolder(); return; }
  setSidebarVisible($('sidebar').hidden);
}


// Ancestor chains cached per model object: rebuilding the id map on
// every call made cross-highlighting freeze (~seconds) on large models.
let ancestorCacheModel = null;
let ancestorCache = new Map(); // id -> {list, set}
function elementAncestors(id) {
  if (ancestorCacheModel !== currentModel) {
    ancestorCacheModel = currentModel;
    ancestorCache = new Map();
    const byId = new Map(currentModel.elements.map(e => [e.id, e]));
    for (const e of currentModel.elements) {
      const list = [];
      let cur = e;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.parentId) { list.push(cur.parentId); cur = byId.get(cur.parentId); }
        else if (cur.instanceOf) { list.push(cur.instanceOf); cur = byId.get(cur.instanceOf); }
        else break;
      }
      ancestorCache.set(e.id, { list, set: new Set(list) });
    }
  }
  const entry = ancestorCache.get(id);
  return entry ? entry.list : [];
}
function ancestorSet(id) {
  elementAncestors(id); // ensure cache is built for the current model
  const entry = ancestorCache.get(id);
  return entry ? entry.set : new Set();
}
/** True when `visibleId` in a diagram represents `elementId` (itself,
 *  an ancestor, or the element an instance stands for) or vice versa. */
function represents(visibleId, elementId) {
  return visibleId === elementId ||
    ancestorSet(elementId).has(visibleId) ||
    ancestorSet(visibleId).has(elementId);
}
function viewContainsElement(view, id) {
  return (view.memberElements || []).includes(id) ||
    (view.representedElements || []).includes(id);
}
function viewContainsRelationship(view, id) {
  return (view.memberRelationships || []).includes(id) ||
    (view.representedRelationships || []).includes(id);
}
function panelHighlights() {
  const hl = { elements: new Map(), relationships: new Set(), views: new Set() };
  if (!panelSelection) return hl;
  const { kind, id } = panelSelection;
  if (kind === 'element') {
    hl.elements.set(id, 'sel');
    for (const r of currentModel.relationships) {
      if (represents(r.sourceId, id) || represents(r.destinationId, id)) {
        hl.relationships.add(r.id);
      }
    }
    for (const v of currentViews) {
      if (viewContainsElement(v, id)) hl.views.add(v.key);
    }
  } else if (kind === 'relationship') {
    const rel = currentModel.relationships.find(r => r.id === id);
    if (rel) {
      hl.elements.set(rel.sourceId, 'start');
      hl.elements.set(rel.destinationId, 'end');
      hl.relationships.add(id);
      // implied counterparts of the same endpoints highlight too
      for (const r of currentModel.relationships) {
        if (represents(r.sourceId, rel.sourceId) &&
            represents(r.destinationId, rel.destinationId)) hl.relationships.add(r.id);
      }
      for (const v of currentViews) {
        if (viewContainsRelationship(v, id)) hl.views.add(v.key);
      }
    }
  } else if (kind === 'view') {
    const view = currentViews.find(v => v.key === id);
    if (view) {
      for (const eid of view.memberElements || []) hl.elements.set(eid, 'related');
      for (const eid of view.representedElements || []) {
        if (!hl.elements.has(eid)) hl.elements.set(eid, 'related');
      }
      for (const rid of view.memberRelationships || []) hl.relationships.add(rid);
      for (const rid of view.representedRelationships || []) hl.relationships.add(rid);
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
  const nameById = new Map(currentModel.elements.map(e => [e.id, e.name]));
  const nameOf = (id) => nameById.get(id) || id;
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
       data-element="${escapeHtml(e.id)}" title="${escapeHtml(e.id)} · ${escapeHtml(e.type === 'reference' ? t('referenceType') : e.type)}">${escapeHtml(e.name)}</button>`);
  const rels = limited('relationships', relationships, r =>
    `<button class="tree-item${hl.relationships.has(r.id) ? ' hl-related' : ''}"
       data-relationship="${escapeHtml(r.id)}">${escapeHtml(nameOf(r.sourceId))} → ${escapeHtml(nameOf(r.destinationId))}${r.description ? ` <span class="ws-name">${escapeHtml(r.description)}</span>` : ''}</button>`);
  const allPanelViews = matchingViews.length ? matchingViews : (currentModel.scannedViews || []);
  const panelViews = allPanelViews.filter(v => !query ||
    (v.title || '').toLowerCase().includes(query) ||
    (v.key || '').toLowerCase().includes(query) ||
    (v.type || '').toLowerCase().includes(query));
  const includes = (currentModel.includes || []).filter(inc =>
    !query || inc.toLowerCase().includes(query));
  const views = limited('views', panelViews, v =>
    `<button class="tree-item tree-view${currentViewKey === v.key ? ' active' : ''}${hl.views.has(v.key) ? ' hl-related' : ''}"
       data-file="${escapeHtml(file.filePath)}" data-view="${escapeHtml(v.key)}"
       data-panel-view="${escapeHtml(v.key)}" title="${escapeHtml(v.type)}">${escapeHtml(v.title)}</button>`);
  return '<div class="tree-sections">'
    + (currentModel.scanned ? `<div class="tree-scanned-note">${t('scannedNote')}</div>` : '')
    + section('objects', t('objects'), elements.length, currentModel.elements.length, objects)
    + section('relationships', t('relationships'), relationships.length, currentModel.relationships.length, rels)
    + section('views', t('views'), panelViews.length, Math.max(currentViews.length, allPanelViews.length), views)
    + (includes.length
      ? section('includes', t('includes'), includes.length, (currentModel.includes || []).length,
          includes.map(inc => `<div class="tree-item" title="!include ${escapeHtml(inc)}">${escapeHtml(inc)}</div>`).join(''))
      : '')
    + '</div>';
}

/**
 * Node in the current diagram that stands for `id`: the element
 * itself, its nearest visible ancestor/instance target, or a visible
 * descendant representing it. Represented elements must still scroll
 * into view (to their representative) instead of doing nothing.
 */
function findRepresentativeNode(id) {
  const nodes = [...$('diagram').querySelectorAll('.node')];
  const exact = nodes.find(n => n.dataset.id === id);
  if (exact) return exact;
  const ancestors = elementAncestors(id); // nearest first
  for (const ancestorId of ancestors) {
    const node = nodes.find(n => n.dataset.id === ancestorId);
    if (node) return node;
  }
  return nodes.find(n => ancestorSet(n.dataset.id).has(id)) || null;
}
async function revealElementInDiagram(id) {
  if (!findRepresentativeNode(id)) {
    const view = currentViews.find(v => viewContainsElement(v, id));
    if (view) {
      currentViewKey = view.key;
      await showView();
    }
  }
  selectedElementId = id;
  selectedRelationshipId = null;
  applySelection();
  const node = findRepresentativeNode(id);
  if (node) node.scrollIntoView({ block: 'center', inline: 'center' });
  return !!node;
}
function renderModelPanel() {
  const tree = $('model-tree');
  if (!tree || $('model-panel').hidden) return; // don't render hidden panels
  const scrollTop = tree.scrollTop;
  const query = ($('model-search').value || '').trim().toLowerCase();
  const file = { filePath: currentFile };
  tree.innerHTML = renderModelSections(file, currentViews, query);
  bindModelSectionHandlers(tree);
  tree.scrollTop = scrollTop;
}
/**
 * Switch the displayed view in memory only: never re-reads the file,
 * never asks to discard unsaved edits. Works for examples, drafts and
 * unsaved documents alike.
 */
async function switchViewInMemory(viewKey) {
  panelSelection = { kind: 'view', id: viewKey };
  currentViewKey = viewKey;
  await showView();
  if (currentViews.some(v => v.key === viewKey)) zoomFit();
  renderModelPanel();
  renderFileTree();
}
function edgeMatchesRelationship(edge, rel) {
  if (!rel) return false;
  if (edge.dataset.id && edge.dataset.id === rel.id) return true;
  return represents(edge.dataset.source, rel.sourceId) &&
    represents(edge.dataset.destination, rel.destinationId);
}
async function revealRelationshipInDiagram(id) {
  const rel = currentModel.relationships.find(r => r.id === id);
  selectedRelationshipId = id;
  selectedElementId = null;
  const findEdge = () => [...$('diagram').querySelectorAll('.edge')]
    .find(e => edgeMatchesRelationship(e, rel));
  if (!findEdge()) {
    const view = currentViews.find(v => viewContainsRelationship(v, id));
    if (view && view.key !== currentViewKey) {
      currentViewKey = view.key;
      await showView();
    }
  }
  applySelection();
  const edge = findEdge();
  if (edge) {
    edge.scrollIntoView({ block: 'center', inline: 'center' });
    setStatus(escapeHtml(t('relationshipHighlighted')));
  }
  return !!edge;
}
function bindModelSectionHandlers(tree) {
  tree.querySelectorAll('[data-section]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.section;
      collapsedSections.has(key) ? collapsedSections.delete(key) : collapsedSections.add(key);
      try { lsSet('collapsedSections', JSON.stringify([...collapsedSections])); } catch {}
      renderModelPanel();
    });
  });
  tree.querySelectorAll('[data-element]').forEach(btn => {
    btn.addEventListener('click', async () => {
      panelSelection = { kind: 'element', id: btn.dataset.element };
      renderModelPanel();
      goToDefinition(btn.dataset.element);
      await revealElementInDiagram(btn.dataset.element);
    });
    btn.addEventListener('dblclick', () => goToDefinition(btn.dataset.element));
  });
  tree.querySelectorAll('[data-relationship]').forEach(btn => {
    btn.addEventListener('click', async () => {
      panelSelection = { kind: 'relationship', id: btn.dataset.relationship };
      renderModelPanel();
      await revealRelationshipInDiagram(btn.dataset.relationship);
    });
  });
  tree.querySelectorAll('[data-panel-view]').forEach(btn => {
    btn.addEventListener('click', () => switchViewInMemory(btn.dataset.panelView));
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
  lsSet('modelPanelVisible', visible ? '1' : '0');
  if (visible) renderModelPanel();
}

function renderFileTree() {
  if ($('sidebar').hidden) return; // rendered when shown again
  const tree = $('file-tree');
  const scrollTop = tree.scrollTop;
  const query = $('folder-search').value.trim().toLowerCase();
  if (!folderData) {
    tree.innerHTML = `<div class="tree-dir">${t('noFolder')}</div>`;
    return;
  }
  const parts = [];
  if (folderData.truncated) {
    parts.push(`<div class="tree-dir">${escapeHtml(t('folderTruncated', { limit: folderData.limit || 500 }))}</div>`);
  }
  let lastDir = null;
  for (const file of folderData.files) {
    const matchingViews = (file.views || []).filter(v => !query ||
      (v.title || '').toLowerCase().includes(query) ||
      (v.key || '').toLowerCase().includes(query) ||
      (v.type || '').toLowerCase().includes(query));
    const fileMatches = !query ||
      file.relativePath.toLowerCase().includes(query) ||
      (file.workspaceName || '').toLowerCase().includes(query) ||
      matchingViews.length > 0;
    if (!fileMatches) continue;
    const dirKey = file.directory || '';
    if (file.directory !== lastDir) {
      lastDir = file.directory;
      const dirCollapsed = !query && collapsedDirs.has(dirKey);
      parts.push(`<button class="tree-dir tree-toggle" data-dir="${escapeHtml(dirKey)}"
        title="${escapeHtml(t('collapseExpandDir'))}">${dirCollapsed ? '▸' : '▾'} ${escapeHtml(file.directory || folderData.root.split(/[\\/]/).pop())}</button>`);
    }
    if (!query && collapsedDirs.has(dirKey)) continue;
    const isActive = currentFile === file.filePath;
    parts.push(`<div class="tree-file-row">
      <button class="tree-file${isActive ? ' active' : ''}" data-file="${escapeHtml(file.filePath)}">
        ${escapeHtml(file.name)}${file.isFragment ? ` <span class="ws-name">${escapeHtml(t('includeLabel'))}</span>` : ''}
        ${file.workspaceName && !file.isFragment ? `<span class="ws-name">${escapeHtml(file.workspaceName)}</span>` : ''}
        ${file.isFragment && file.includedBy.length ? `<span class="ws-name">${escapeHtml(t('includedIn'))} ${escapeHtml(file.includedBy.join(', '))}</span>` : ''}
        ${file.error ? `<span class="file-error">${escapeHtml(file.error)}</span>` : ''}
      </button>
    </div>`);
    // When searching, matching views are listed under their file and
    // open that file at that view.
    if (query) {
      for (const view of matchingViews) {
        parts.push(`<button class="tree-item tree-view${isActive && currentViewKey === view.key ? ' active' : ''}"
          data-file="${escapeHtml(file.filePath)}" data-view="${escapeHtml(view.key)}"
          title="${escapeHtml(view.type)}">${escapeHtml(view.title)}</button>`);
      }
    }
  }
  tree.innerHTML = parts.length ? parts.join('')
    : `<div class="tree-dir">${t('noDslFiles')}</div>`;
  tree.querySelectorAll('[data-file]').forEach(btn => {
    btn.addEventListener('click', () => {
      openFolderFile(btn.dataset.file, btn.dataset.view || null);
    });
  });
  tree.querySelectorAll('[data-dir]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.dir;
      if (collapsedDirs.has(key)) collapsedDirs.delete(key); else collapsedDirs.add(key);
      persistCollapsed(); renderFileTree();
    });
  });
  tree.scrollTop = scrollTop;
}

async function openFolderFile(filePath, viewKey) {
  if (!filePath) return false;
  // Clicking another view of the already-open file switches in memory:
  // no re-read, no discard prompt, unsaved edits stay put.
  if (filePath === currentFile) {
    if (viewKey) await switchViewInMemory(viewKey);
    else { renderFileTree(); renderModelPanel(); }
    return true;
  }
  if (!confirmDiscard()) return false;
  try {
    const file = await window.api.readFolderFile(filePath);
    await adoptFile(file.filePath, file.content, viewKey);
    renderFileTree();
    return true;
  } catch (e) {
    setStatus(`<span class="err">${escapeHtml(t('cannotOpenFile', { error: e.message }))}</span>`);
    return false;
  }
}

let openFolderInFlight = false;
async function openFolder() {
  if (openFolderInFlight) return;
  openFolderInFlight = true;
  try {
    const data = await window.api.openFolder();
    if (data) applyFolder(data);
  } finally { openFolderInFlight = false; }
}
function applyFolder(data) {
  folderData = data;
  setSidebarVisible(true);
  $('folder-name').textContent = data.root;
  $('folder-name').title = data.root;
  renderFileTree();
  setStatus(escapeHtml(t('folderStatus', { root: data.root, count: data.files.length })) +
    (data.truncated ? ` ${escapeHtml(t('folderTruncated', { limit: data.limit || 500 }))}` : ''));
  const first = data.files.find(f => f.name.toLowerCase() === 'workspace.dsl' && !f.directory)
    || data.files[0];
  if (first) openFolderFile(first.filePath, null);
}
$('btn-open-folder').addEventListener('click', openFolder);
$('btn-rescan').addEventListener('click', async () => {
  const data = await window.api.rescanFolder();
  if (data) {
    folderData = data;
    renderFileTree();
    setStatus(escapeHtml(t('folderRescanned', { count: data.files.length })) +
      (data.truncated ? ` ${escapeHtml(t('folderTruncated', { limit: data.limit || 500 }))}` : ''));
  }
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
  lsSet('language', currentLang);
  applyI18n();
  if (window.api.setLanguage) window.api.setLanguage(currentLang);
  renderExportMenu();
  renderRecent();
  if (!folderData) $('folder-name').textContent = t('folderDefault');
  if (!updateAvailable) $('settings-update-status').textContent = t('updateAutoNote');
  localizeFindBar();
  setDirty(isDirty);
  if (lastStats) $('status-stats').textContent = t('statsLine', lastStats);
  renderStatusVersion();
  renderProblems();
  updateCursorStatus();
  if (!currentFile && currentExampleName) {
    $('file-name').textContent = t('exampleLabel', { name: currentExampleName });
  } else if (!currentFile && !currentExampleName && $('welcome').hidden) {
    $('file-name').textContent = t('draftLabel');
  }
  renderFileTree();
  renderModelPanel();
  parse();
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
    lsSet('sidebarWidth', String($('sidebar').offsetWidth));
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
function saveManualPositions(viewKey, positions) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('manualLayouts') || '{}'); } catch {}
  const fileKey = currentFile || 'draft';
  all[fileKey] = all[fileKey] || {};
  all[fileKey][viewKey] = { ...(all[fileKey][viewKey] || {}), ...positions };
  const fileKeys = Object.keys(all);
  if (fileKeys.length > 20) {
    for (const key of fileKeys.slice(0, fileKeys.length - 20)) {
      if (key !== fileKey) delete all[key];
    }
  }
  lsSet('manualLayouts', JSON.stringify(all));
}
async function resetLayout() {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('manualLayouts') || '{}'); } catch {}
  const fileKey = currentFile || 'draft';
  if (all[fileKey]) delete all[fileKey][currentViewKey];
  lsSet('manualLayouts', JSON.stringify(all));
  await parse();
  setStatus(escapeHtml(t('manualLayoutReset')));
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
    const view = currentViews.find(v => v.key === currentViewKey);
    const positions = {};
    if (!view || view.type !== 'deployment') {
      // Pin every visible node at its current (shifted) coordinates.
      // Automatic layout shifts content onto the canvas; once any manual
      // position exists the renderer keeps coordinates verbatim, so
      // saving only the dragged node would shift the whole diagram by
      // that offset on the first drag.
      $('diagram').querySelectorAll('.node').forEach(n => {
        positions[n.dataset.id] = {
          x: Math.round(Number(n.dataset.x)),
          y: Math.round(Number(n.dataset.y)),
        };
      });
    }
    positions[drag.id] = {
      x: Math.round(Math.max(0, drag.origX + (drag.dx || 0))),
      y: Math.round(Math.max(0, drag.origY + (drag.dy || 0))),
    };
    saveManualPositions(currentViewKey, positions);
    await parse();
    setStatus(escapeHtml(t('elementMoved', { id: drag.id })));
  });
})();

// --------------------------------- selection: highlight connected parts
function applySelection() {
  const diagram = $('diagram');
  const nodes = diagram.querySelectorAll('.node');
  const edges = diagram.querySelectorAll('.edge');
  const labels = diagram.querySelectorAll('.edge-label');
  if (!selectedElementId && !selectedRelationshipId) {
    nodes.forEach(n => n.classList.remove('dim', 'selected', 'connected'));
    edges.forEach(e => e.classList.remove('dim', 'highlight'));
    labels.forEach(l => l.classList.remove('dim'));
    return;
  }
  const rel = selectedRelationshipId
    ? currentModel.relationships.find(r => r.id === selectedRelationshipId)
    : null;
  const connected = new Set();
  edges.forEach(e => {
    const hit = rel
      ? edgeMatchesRelationship(e, rel)
      : represents(e.dataset.source, selectedElementId) ||
        represents(e.dataset.destination, selectedElementId);
    e.classList.toggle('highlight', hit);
    e.classList.toggle('dim', !hit);
    if (hit) { connected.add(e.dataset.source); connected.add(e.dataset.destination); }
  });
  labels.forEach(l => {
    const hit = rel
      ? represents(l.dataset.source, rel.sourceId) &&
        represents(l.dataset.destination, rel.destinationId)
      : represents(l.dataset.source, selectedElementId) ||
        represents(l.dataset.destination, selectedElementId);
    l.classList.toggle('dim', !hit);
  });
  const selectedAncestors = selectedElementId ? elementAncestors(selectedElementId) : [];
  nodes.forEach(n => {
    const isSelected = rel
      ? represents(n.dataset.id, rel.sourceId) || represents(n.dataset.id, rel.destinationId)
      : n.dataset.id === selectedElementId || selectedAncestors.includes(n.dataset.id);
    n.classList.toggle('selected', isSelected);
    n.classList.toggle('connected', !isSelected && connected.has(n.dataset.id));
    n.classList.toggle('dim', !isSelected && !connected.has(n.dataset.id));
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
    const edge = e.target.closest('.edge, .edge-label');
    if (node) {
      const id = node.dataset.id;
      selectedElementId = selectedElementId === id ? null : id;
      selectedRelationshipId = null;
      panelSelection = selectedElementId ? { kind: 'element', id } : null;
      applySelection();
      renderModelPanel();
      if (selectedElementId) {
        const count = $('diagram').querySelectorAll('.edge.highlight').length;
        setStatus(escapeHtml(t('selectedElementStatus', { id, count })));
      }
      return;
    }
    if (edge) {
      // Resolve the clicked edge to a model relationship (exact id,
      // dynamic/implied/ancestor-mapped endpoints as fallback).
      const rel = currentModel.relationships.find(r => edge.dataset.id && r.id === edge.dataset.id) ||
        currentModel.relationships.find(r => !r.implied &&
          represents(edge.dataset.source, r.sourceId) &&
          represents(edge.dataset.destination, r.destinationId)) ||
        currentModel.relationships.find(r =>
          represents(edge.dataset.source, r.sourceId) &&
          represents(edge.dataset.destination, r.destinationId));
      if (rel) {
        selectedRelationshipId = selectedRelationshipId === rel.id ? null : rel.id;
        selectedElementId = null;
        panelSelection = selectedRelationshipId
          ? { kind: 'relationship', id: rel.id } : null;
        applySelection();
        renderModelPanel();
        if (selectedRelationshipId) setStatus(escapeHtml(t('relationshipHighlighted')));
        return;
      }
    }
    selectedElementId = null;
    selectedRelationshipId = null;
    panelSelection = null;
    applySelection();
    renderModelPanel();
  });
})();

$('diagram').addEventListener('keydown', (e) => {
  const node = e.target.closest && e.target.closest('.node');
  if (!node) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  } else if (e.key.startsWith('Arrow')) {
    e.preventDefault();
    const nodes = [...$('diagram').querySelectorAll('.node')];
    const index = nodes.indexOf(node);
    const next = nodes[(index +
      (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1) +
      nodes.length) % nodes.length];
    if (next) next.focus();
  }
});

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

$('btn-close-docs').addEventListener('click', () => closeOverlay('docs-overlay'));
$('docs-overlay').addEventListener('click', (e) => {
  if (e.target === $('docs-overlay')) closeOverlay('docs-overlay');
});
document.addEventListener('keydown', (e) => {
  if (!$('docs-overlay').hidden) {
    if (e.key === 'Escape') { e.preventDefault(); closeOverlay('docs-overlay'); }
    trapTab(e, 'docs-overlay');
  }
  if (!$('settings-overlay').hidden) trapTab(e, 'settings-overlay');
});
renderRecent();

// auto-reload when the file changes on disk (phase 5)
window.api.onFileChanged(async ({ filePath, content, error }) => {
  if (filePath !== currentFile) return;
  if (error) {
    setStatus(`<span class="err">${escapeHtml(t('externalChangeUnreadable', { error }))}</span>`);
    return;
  }
  if (content === getEditorSource()) return;
  if (content === lastSavedContent) return; // our own save echoing back
  if (isDirty) {
    // Remember the conflict: Ctrl+S must ask before overwriting.
    externalChangePending = { filePath, content };
    setStatus(`<span class="err">${escapeHtml(t('fileChangedDirty'))}</span>`);
    return;
  }
  externalChangePending = null;
  setEditorSource(content, { preserveView: true });
  lastSavedContent = content;
  baseContentHash = hashContent(content);
  await parse();
  setStatus(escapeHtml(t('autoReloaded', { path: filePath })));
});

// An included file changed on disk: re-parse (main invalidates its
// parse cache by dependency signature) and refresh the folder tree.
if (window.api.onDependencyChanged) {
  window.api.onDependencyChanged(async () => {
    await parse();
    if (folderData) {
      const data = await window.api.rescanFolder();
      if (data) { folderData = data; renderFileTree(); }
    }
  });
}
// File association / second instance: open the path the OS handed us.
if (window.api.onOpenPath) {
  window.api.onOpenPath(async (filePath) => {
    if (!filePath || filePath === currentFile) return;
    if (!confirmDiscard()) return;
    try {
      const file = await window.api.readFilePath(filePath);
      hideWelcome();
      await adoptFile(file.filePath, file.content);
    } catch (err) {
      setStatus(`<span class="err">${escapeHtml(err.message)}</span>`);
    }
  });
}
window.addEventListener('beforeunload', () => {
  clearTimeout(draftTimer);
  persistDraft();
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
    lsSet('theme', radio.value);
    applyTheme();
  });
});
function openSettings(tab) {
  lastDialogReturnFocus = document.activeElement;
  $('settings-overlay').hidden = false;
  if (tab) switchSettingsTab(tab);
  $('btn-close-settings').focus();
}
function switchSettingsTab(tab) {
  document.querySelectorAll('.settings-tab').forEach(btn =>
    btn.classList.toggle('active', btn.dataset.tab === tab));
  $('settings-general').hidden = tab !== 'general';
  $('settings-version').hidden = tab !== 'version';
}
document.querySelectorAll('.settings-tab').forEach(btn =>
  btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab)));
$('btn-close-settings').addEventListener('click', () => closeOverlay('settings-overlay'));
$('settings-overlay').addEventListener('click', (e) => {
  if (e.target === $('settings-overlay')) closeOverlay('settings-overlay');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('settings-overlay').hidden) closeOverlay('settings-overlay');
  if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); openSettings('general'); }
});
$('btn-settings-check').addEventListener('click', async () => {
  $('settings-update-status').textContent = t('checkingUpdates');
  await window.api.checkUpdate();
});
$('btn-settings-install').addEventListener('click', async () => {
  $('btn-settings-install').disabled = true;
  $('settings-update-status').textContent = t('downloadingUpdate');
  try {
    const result = await window.api.installUpdate();
    $('settings-update-status').textContent = result.message;
    $('btn-settings-install').hidden = true;
  } catch (e) {
    $('btn-settings-install').disabled = false;
    $('btn-install-update').disabled = false;
    $('settings-update-status').textContent = t('updateFailed', { error: e.message });
    $('update-text').textContent = t('updateFailed', { error: e.message });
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
function updateStatusMessage(status) {
  if (status.messageKey) return t(status.messageKey, status.messageParams || {});
  return status.message || t('updateCheckFailed');
}
window.api.onUpdateStatus((status) => {
  const versionStatus = $('settings-update-status');
  if (status.status !== 'update-available') {
    // No stale banner/button from an earlier check may survive a
    // later up-to-date/error result.
    updateAvailable = false;
    updateVersion = null;
    $('update-banner').hidden = true;
    $('btn-settings-install').hidden = true;
    renderStatusVersion();
  }
  if (status.status === 'update-available') {
    versionStatus.textContent = t('updateAvailable',
      { latest: status.latestVersion, current: status.currentVersion }) +
      (status.asset ? '' : ' ' + updateStatusMessage(status));
    $('btn-settings-install').hidden = !status.asset;
    $('btn-settings-install').disabled = false;
  } else if (status.status === 'up-to-date') {
    versionStatus.textContent = t('latestVersion', { version: status.currentVersion });
    $('btn-settings-install').hidden = true;
  } else if (status.manual || status.status === 'error') {
    versionStatus.textContent = updateStatusMessage(status);
  }
  if (status.status === 'update-available') {
    updateAvailable = true;
    updateVersion = status.latestVersion;
    renderStatusVersion();
    showUpdateBanner(
      t('updateAvailable', { latest: status.latestVersion, current: status.currentVersion }) +
      (status.asset ? '' : ' ' + updateStatusMessage(status)),
      !!status.asset);
  } else if (status.manual) {
    if (status.status === 'up-to-date') {
      setStatus(escapeHtml(t('latestVersion', { version: status.currentVersion })));
    } else {
      setStatus(`<span class="err">${escapeHtml(updateStatusMessage(status))}</span>`);
    }
  }
});
window.api.onUpdateProgress((percent) => {
  $('update-text').textContent = t('downloadingUpdatePct', { percent });
  $('settings-update-status').textContent = t('downloadingUpdatePct', { percent });
});
async function checkUpdate() {
  setStatus(escapeHtml(t('checkingUpdates')));
  await window.api.checkUpdate();
}
$('btn-dismiss-update').addEventListener('click', () => { $('update-banner').hidden = true; });
$('btn-install-update').addEventListener('click', async () => {
  $('btn-install-update').disabled = true;
  $('update-text').textContent = t('downloadingUpdate');
  try {
    const result = await window.api.installUpdate();
    $('update-text').textContent = result.message;
    $('btn-install-update').style.display = 'none';
  } catch (e) {
    $('btn-install-update').disabled = false;
    $('btn-settings-install').disabled = false;
    $('update-text').textContent = t('updateFailed', { error: e.message });
    $('settings-update-status').textContent = t('updateFailed', { error: e.message });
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
    lsSet('editorWidth', String(pane.offsetWidth));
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
  lsSet('layoutMode', mode);
  if (mode !== 'diagram') { renderGutter(); updateHighlight(); }
  if (mode !== 'editor') {
    requestAnimationFrame(() => {
      if (pendingZoomFit) zoomFit(); else applyZoom();
    });
  }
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
  $('status-cursor').textContent = t('cursorPos', { line: orig, column });
}
for (const event of ['keyup', 'click', 'select']) {
  editor.addEventListener(event, () => { updateCursorStatus(); scheduleHighlight(); });
}

// ------------------------------------------------- problems panel wiring
$('problems-toggle').addEventListener('click', () => {
  const panel = $('problems');
  panel.classList.toggle('collapsed');
  $('problems-arrow').textContent =
    panel.classList.contains('collapsed') ? '▸' : '▾';
  if (!panel.classList.contains('collapsed')) renderProblems();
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
  renderProblems();
});
$('problems-export-csv').addEventListener('click', exportProblemsCsv);
$('problems-list').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('[data-problem-index]');
  if (!row) return;
  const item = problemsItems[Number(row.dataset.problemIndex)];
  if (!item) return;
  e.preventDefault();
  const items = [
    { label: t('copyProblem'), action: () => copyProblem(item) },
  ];
  if (item.line) {
    items.push({ label: t('goToLine', { line: item.line }),
      action: () => goToLine(item.line) });
  }
  items.push({ separator: true },
    { label: t('exportProblemsCsvTitle'), action: exportProblemsCsv });
  showContextMenu(e.clientX, e.clientY, items);
});
$('status-version').addEventListener('click', () => openSettings('version'));
function renderStatusVersion() {
  const btn = $('status-version');
  btn.textContent = updateVersion
    ? `v${appVersion} → ${updateVersion} ⬆` : `v${appVersion}`;
  btn.classList.toggle('update', !!updateVersion);
  btn.title = updateVersion
    ? t('updateAvailableTitle', { version: updateVersion })
    : t('versionAndUpdates');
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
    setStatus(`<span class="err">${escapeHtml(t('dropPathFailed'))}</span>`);
    return;
  }
  try {
    const dropped = await window.api.openDropped(filePath);
    if (!dropped) return;
    if (dropped.kind === 'folder') {
      applyFolder(dropped.data);
    } else {
      if (!confirmDiscard()) return;
      await adoptFile(dropped.filePath, dropped.content);
    }
  } catch (err) {
    setStatus(`<span class="err">${escapeHtml(err.message)}</span>`);
  }
});

// ------------------------------------------------- go to definition
function collectDefinitions(source) {
  // Track brace nesting so duplicate short ids under different parents
  // resolve to the correct occurrence of a hierarchical id (sys.app).
  const types = 'person|softwareSystem|container|component|customElement|element|' +
    'deploymentNode|infrastructureNode|containerInstance|softwareSystemInstance|' +
    'deploymentEnvironment|group';
  const defRe = new RegExp(`([A-Za-z_][\\w-]*)\\s*=\\s*(${types})\\b\\s*(?:"([^"]*)")?`, 'gi');
  const anonRe = new RegExp(`(^|[\\s{;])(${types})\\s+"([^"]+)"`, 'gi');
  const blockRe = /\b(views|archetypes|styles|configuration|branding|terminology|properties|perspectives)\s*\{/gi;
  const slug = (name) => String(name || 'element').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'element';
  const definitions = [];
  const stack = []; // qualified id | 'skip' | null
  let pendingId = null;
  let pendingSkip = false;
  let inBlockComment = false;
  const parentQualified = () => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i] && stack[i] !== 'skip') return stack[i];
    }
    return null;
  };
  source.split('\n').forEach((rawLine, lineIndex) => {
    let line = rawLine;
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end < 0) return;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    const blockStart = line.indexOf('/*');
    if (blockStart >= 0 && line.indexOf('*/', blockStart) < 0) {
      line = line.slice(0, blockStart);
      inBlockComment = true;
    }
    line = line.replace(/\/\/.*$/, '').replace(/^\s*#.*$/, '');
    const events = [];
    const noStrings = line.replace(/"[^"]*"/g, (m) => ' '.repeat(m.length));
    for (let i = 0; i < noStrings.length; i++) {
      if (noStrings[i] === '{' || noStrings[i] === '}') events.push({ index: i, kind: noStrings[i] });
    }
    for (const m of line.matchAll(blockRe)) events.push({ index: m.index, kind: 'block' });
    for (const m of line.matchAll(defRe)) {
      events.push({ index: m.index, kind: 'def', short: m[1], name: m[3] });
    }
    for (const m of line.matchAll(anonRe)) {
      if (/=\s*$/.test(line.slice(0, m.index + m[1].length))) continue;
      events.push({ index: m.index + m[1].length, kind: 'def', short: slug(m[3]), name: m[3], anon: true });
    }
    events.sort((a, b) => a.index - b.index);
    for (const ev of events) {
      if (ev.kind === 'block') { pendingSkip = true; pendingId = null; }
      else if (ev.kind === 'def') {
        if (stack.includes('skip') || pendingSkip) continue;
        const parent = parentQualified();
        const qualified = parent && !ev.anon ? `${parent}.${ev.short}` : ev.short;
        definitions.push({
          qualified,
          candidates: new Set([qualified, ev.short,
            parent ? `${parent}.${ev.short}` : ev.short,
            ...(ev.name ? [slug(ev.name)] : [])]),
          line: lineIndex + 1,
        });
        pendingId = qualified;
      } else if (ev.kind === '{') {
        stack.push(pendingSkip ? 'skip' : (pendingId || null));
        pendingSkip = false;
        pendingId = null;
      } else if (ev.kind === '}') {
        stack.pop();
        pendingId = null;
      }
    }
  });
  return definitions;
}
function findDefinitionLine(id) {
  const definitions = collectDefinitions(getEditorSource());
  const exact = definitions.find(d => d.qualified === id);
  if (exact) return exact.line;
  const candidate = definitions.filter(d => d.candidates.has(id));
  if (candidate.length) return candidate[0].line;
  const short = String(id).split('.').pop();
  const byShort = definitions.filter(d => d.candidates.has(short));
  return byShort.length ? byShort[0].line : null;
}
function goToDefinition(id) {
  const line = findDefinitionLine(id);
  if (!line) {
    setStatus(escapeHtml(t('definitionNotFound', { id })));
    return false;
  }
  if ($('main').dataset.layout === 'diagram') setLayoutMode('split');
  goToLine(line);
  setStatus(escapeHtml(t('definitionAtLine', { id, line })));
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
    setStatus(escapeHtml(t('elementNotInModel', { id: word })));
    return;
  }
  selectedElementId = element.id;
  selectedRelationshipId = null;
  panelSelection = { kind: 'element', id: element.id };
  applySelection();
  renderModelPanel();
  const node = findRepresentativeNode(element.id);
  if (node) {
    node.scrollIntoView({ block: 'center', inline: 'center' });
    setStatus(escapeHtml(t('elementHighlighted', { id: element.id })));
  } else {
    const view = currentViews.find(v => viewContainsElement(v, element.id));
    setStatus(escapeHtml(view
      ? t('elementNotInCurrentView', { id: element.id, title: view.title })
      : t('elementNotInAnyView', { id: element.id })));
  }
});

// ------------------------------------------------- context menu
function showContextMenu(x, y, items) {
  const menu = $('context-menu');
  menu.innerHTML = items.map((item, i) => item.separator
    ? '<div class="menu-sep"></div>'
    : `<button role="menuitem" data-ctx="${i}">${escapeHtml(item.label)}</button>`).join('');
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
      { label: t('copyId', { id }), action: async () => {
          try { await navigator.clipboard.writeText(id); setStatus(escapeHtml(t('idCopied', { id }))); }
          catch { setStatus(escapeHtml(t('elementIdIs', { id }))); }
        } },
      { label: t('goToDefinition'), action: () => goToDefinition(id) },
      { label: t('highlightRelations'), action: () => {
          selectedElementId = id;
          selectedRelationshipId = null;
          panelSelection = { kind: 'element', id };
          applySelection(); renderModelPanel();
        } },
    ]);
  } else {
    showContextMenu(e.clientX, e.clientY, [
      { label: t('fitWindow'), action: zoomFit },
      { label: t('resetLayoutShort'), action: resetLayout },
      { separator: true },
      { label: t('cmdExport', { label: 'SVG' }), action: () => doExport('svg') },
      { label: t('cmdExport', { label: 'PNG' }), action: () => doExport('png') },
    ]);
  }
});

// ------------------------------------------------- view history
let viewHistory = [];
let viewHistoryIndex = -1;
let historyNavigating = false;
function recordViewHistory() {
  if (!currentViewKey || historyNavigating) return;
  const entry = { file: currentFile, example: currentExampleName, key: currentViewKey };
  const current = viewHistory[viewHistoryIndex];
  if (current && current.key === entry.key && current.file === entry.file &&
      current.example === entry.example) return;
  viewHistory = viewHistory.slice(0, viewHistoryIndex + 1);
  viewHistory.push(entry);
  viewHistoryIndex = viewHistory.length - 1;
  updateHistoryButtons();
}
function updateHistoryButtons() {
  $('btn-view-back').disabled = viewHistoryIndex <= 0;
  $('btn-view-forward').disabled = viewHistoryIndex >= viewHistory.length - 1;
}
async function navigateHistory(delta) {
  const targetIndex = viewHistoryIndex + delta;
  const target = viewHistory[targetIndex];
  if (!target) return;
  historyNavigating = true;
  let arrived = false;
  try {
    if (target.file && target.file !== currentFile) {
      const inFolder = folderData &&
        folderData.files.some(f => f.filePath === target.file);
      if (inFolder) {
        arrived = await openFolderFile(target.file, target.key);
      } else if (confirmDiscard()) {
        // Opened via dialog/recent/association, not the folder tree:
        // read it through the known-paths route instead.
        try {
          const file = await window.api.readFilePath(target.file);
          await adoptFile(file.filePath, file.content, target.key);
          arrived = currentFile === target.file;
        } catch (err) {
          setStatus(`<span class="err">${escapeHtml(err.message)}</span>`);
        }
      }
    } else if (target.example && target.example !== currentExampleName) {
      await loadExample(target.example, target.key); // prompts itself
      arrived = currentExampleName === target.example;
    } else if (!target.file && !target.example && (currentFile || currentExampleName)) {
      arrived = false; // draft document no longer exists to go back to
    } else {
      currentViewKey = target.key;
      await showView();
      zoomFit();
      renderFileTree();
      renderModelPanel();
      arrived = currentViewKey === target.key;
    }
  } finally {
    historyNavigating = false;
    // A cancelled transition (discard prompt, failed open) must not
    // advance the history position.
    if (arrived) viewHistoryIndex = targetIndex;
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
let lastMinimapSvg = null;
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
  // Duplicating the whole SVG on every showView is expensive on large
  // diagrams; only re-clone when the SVG actually changed.
  const svgText = currentViews.find(v => v.key === currentViewKey)?.svg || svg.outerHTML;
  if (svgText !== lastMinimapSvg) {
    lastMinimapSvg = svgText;
    content.innerHTML = svgText;
  }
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
  lsSet('minimapVisible', minimapVisible() ? '0' : '1');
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
  '<input id="find-input" type="text">' +
  '<span id="find-count"></span>' +
  '<button id="find-prev">↑</button>' +
  '<button id="find-next">↓</button>' +
  '<input id="replace-input" type="text">' +
  '<button id="replace-one"></button>' +
  '<button id="replace-all"></button>' +
  '<button id="find-close">✕</button>';
function localizeFindBar() {
  $('find-input').placeholder = t('findPlaceholder');
  $('replace-input').placeholder = t('replacePlaceholder');
  $('find-prev').title = t('prevMatch');
  $('find-prev').setAttribute('aria-label', t('prevMatch'));
  $('find-next').title = t('nextMatch');
  $('find-next').setAttribute('aria-label', t('nextMatch'));
  $('find-input').setAttribute('aria-label', t('findPlaceholder'));
  $('replace-input').setAttribute('aria-label', t('replacePlaceholder'));
  $('replace-one').textContent = t('replace');
  $('replace-all').textContent = t('replaceAll');
  $('find-close').title = t('closeEsc');
  $('find-close').setAttribute('aria-label', t('closeEsc'));
}
localizeFindBar();
function computeFindMatches() {
  findVersion += 1;
  const query = $('find-input').value;
  findMatches = [];
  if (query) {
    const haystack = editor.value.toLowerCase();
    const needle = query.toLowerCase();
    let index = haystack.indexOf(needle);
    while (index >= 0 && findMatches.length < 10000) {
      findMatches.push({ start: index, end: index + needle.length });
      index = haystack.indexOf(needle, index + Math.max(1, needle.length));
    }
  }
  if (findCurrent >= findMatches.length) findCurrent = findMatches.length - 1;
  $('find-count').textContent = query
    ? (findMatches.length ? `${findCurrent + 1} / ${findMatches.length}` : t('noMatches'))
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
  if (foldedStarts.size) { unfoldAll(); findCurrent = 0; computeFindMatches(); }
  if (findCurrent < 0 || !findMatches[findCurrent]) return;
  const match = findMatches[findCurrent];
  editor.setRangeText($('replace-input').value, match.start, match.end, 'end');
  scheduleParse();
  computeFindMatches();
  if (findMatches.length) gotoFindMatch(0);
});
$('replace-all').addEventListener('click', () => {
  if (foldedStarts.size) { unfoldAll(); findCurrent = 0; computeFindMatches(); }
  if (!findMatches.length) return;
  const replacement = $('replace-input').value;
  const parts = [];
  let last = 0;
  for (const match of findMatches) {
    parts.push(editor.value.slice(last, match.start), replacement);
    last = match.end;
  }
  parts.push(editor.value.slice(last));
  const text = parts.join('');
  const count = findMatches.length;
  editor.value = text;
  scheduleParse();
  findCurrent = 0;
  computeFindMatches();
  setStatus(escapeHtml(t('replacedCount', { count })));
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
  while (start > 0 && /[A-Za-z0-9_.]/.test(editor.value[start - 1])) start--;
  while (editor.value[start] === '.') start++;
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
  const elementCandidates = [];
  for (const e of currentModel.elements) {
    const kind = e.type || t('elementKind');
    elementCandidates.push({ text: e.id, kind });
    // Hierarchical ids: typing "ap" or "sys.ap" should offer sys.app,
    // and typing "sys." its child segments as full ids.
    const segments = e.id.split('.');
    for (let i = 1; i < segments.length; i++) {
      elementCandidates.push({ text: segments.slice(0, i + 1).join('.'), kind });
    }
  }
  const candidates = [
    ...DSL_KEYWORD_COMPLETIONS.map(text => ({ text, kind: t('keywordKind') })),
    ...elementCandidates,
  ].filter(c => c.text !== word && (
    c.text.toLowerCase().startsWith(lower) ||
    (!word.includes('.') &&
      c.text.split('.').pop().toLowerCase().startsWith(lower))));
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
    { label: t('cmdOpenFile'), hint: 'Ctrl+O', action: open },
    { label: t('cmdOpenFolder'), hint: 'Ctrl+Shift+O', action: openFolder },
    { label: t('save'), hint: 'Ctrl+S', action: () => save(false) },
    { label: t('cmdSaveAs'), hint: 'Ctrl+Shift+S', action: () => save(true) },
    { label: t('cmdFind'), hint: 'Ctrl+F', action: () => openFind(false) },
    { label: t('cmdFindReplace'), hint: 'Ctrl+H', action: () => openFind(true) },
    { label: t('cmdSidebar'), hint: 'Ctrl+B', action: toggleSidebar },
    { label: t('editorOnly'), hint: 'Ctrl+1', action: () => setLayoutMode('editor') },
    { label: t('split'), hint: 'Ctrl+2', action: () => setLayoutMode('split') },
    { label: t('diagramOnly'), hint: 'Ctrl+3', action: () => setLayoutMode('diagram') },
    { label: t('cmdFitDiagram'), hint: 'Ctrl+0', action: zoomFit },
    { label: t('cmdResetLayout'), action: resetLayout },
    { label: t('cmdMinimapToggle'), action: () => $('btn-minimap').click() },
    { label: t('cmdDocs'), action: openDocs },
    { label: t('cmdSettings'), hint: 'Ctrl+,', action: () => openSettings('general') },
    { label: t('cmdCheckUpdates'), action: checkUpdate },
    { label: t('cmdExample', { name: 'Getting Started' }), action: () => loadExample('getting-started') },
    { label: t('cmdExample', { name: 'Big Bank plc' }), action: () => loadExample('big-bank') },
  ];
  for (const [format, label] of EXPORT_FORMATS) {
    commands.push({ label: t('cmdExport', { label: label || t('themeJson') }),
      action: () => doExport(format) });
  }
  for (const view of currentViews) {
    commands.push({ label: t('cmdView', { title: view.title }), hint: view.type,
      action: () => switchViewInMemory(view.key) });
  }
  for (const file of recentFiles()) {
    commands.push({ label: t('cmdRecent', { name: file.split(/[\\/]/).pop() }), hint: file,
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
    '</button>').join('') || `<div class="menu-empty">${t('noCommand')}</div>`;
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
  lsSet('editorFontSize', String(clamped));
  renderGutter();
  updateHighlight();
}
$('settings-font-size').addEventListener('input', (e) =>
  applyEditorFontSize(e.target.value));

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, ch => HTML_ESCAPES[ch]);
}

(async () => {
  pruneLocalStorage();
  await loadRecents(); // before anything can add a recent / open a file
  try {
    appVersion = await window.api.appVersion();
    $('version-badge').textContent = 'v' + appVersion;
    $('settings-current-version').textContent = appVersion;
    renderStatusVersion();
  } catch {}
  if (window.api.setLanguage) window.api.setLanguage(currentLang);
  $('folder-name').textContent = t('folderDefault');
  $('settings-update-status').textContent = t('updateAutoNote');
  applyEditorFontSize(localStorage.getItem('editorFontSize') || 13);
  setLayoutMode(localStorage.getItem('layoutMode') || 'split');
  const savedWidth = Number(localStorage.getItem('editorWidth'));
  if (savedWidth >= 280) $('editor-pane').style.width = `${savedWidth}px`;
  if (localStorage.getItem('sidebarVisible') === '1') setSidebarVisible(true);
  // Restore the draft with its file identity: Ctrl+S after a restart
  // saves the original file. Legacy drafts are plain source text.
  let draft = null;
  try {
    const raw = localStorage.getItem('draft');
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        draft = parsed && parsed.v === 2 && typeof parsed.content === 'string'
          ? parsed : { content: raw, filePath: null, dirty: true };
      } catch { draft = { content: raw, filePath: null, dirty: true }; }
    }
  } catch {}
  if (draft && draft.content) {
    currentFile = draft.filePath || null;
    currentExampleName = draft.exampleName || null;
    if (currentExampleName && !currentFile) {
      try { currentExamplePath = (await window.api.loadExample(currentExampleName)).filePath; } catch {}
    }
    resetPanelSelection();
    setEditorSource(draft.content);
    $('file-name').textContent = currentFile ||
      (currentExampleName ? t('exampleLabel', { name: currentExampleName }) : t('draftLabel'));
    baseContentHash = draft.baseHash || null;
    setDirty(!!draft.dirty);
    let diskChanged = false;
    if (currentFile) {
      window.api.watchFile(currentFile);
      try {
        const onDisk = await window.api.readFilePath(currentFile);
        lastSavedContent = onDisk.content;
        if (!draft.dirty && onDisk.content !== draft.content) {
          // clean draft but the file moved on while we were closed
          setEditorSource(onDisk.content);
          baseContentHash = hashContent(onDisk.content);
        } else if (draft.dirty && draft.baseHash &&
            hashContent(onDisk.content) !== draft.baseHash) {
          diskChanged = true; // keep the unsaved draft, warn below
        }
      } catch { /* file gone: draft content is all we have */ }
    }
    await parse();
    zoomFit();
    if (diskChanged) setStatus(escapeHtml(t('diskChangedDraftKept')));
  } else {
    $('welcome').hidden = false;
    renderRecent();
    setStatus(escapeHtml(t('readyStatus')));
  }
  updateCursorStatus();
})();
