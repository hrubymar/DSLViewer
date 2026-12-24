'use strict';
/**
 * Folder browsing, like Structurizr local: point the app at a directory
 * and it finds every .dsl workspace in it (recursively), so the user can
 * browse files and their views. `workspace.dsl` files sort first in
 * their directory, matching the Structurizr convention.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseDsl } = require('../core/parser');
const { fromStructurizrJson, isStructurizrJson } = require('../core/json');
const { importDocumentation, importDecisions } = require('../core/docs');
const { findComponents } = require('../core/components');

// ------------------------------------------------- main-process utilities
// Pure helpers shared by main.js and the folder scan live here (rather
// than in main.js, which requires Electron) so they stay unit-testable.

/**
 * Escape a value for use inside a double-quoted CSS attribute selector
 * in an inline <style> block. Anything outside a conservative safe set
 * becomes a CSS hex escape, so an element id containing `</style>`,
 * quotes or backslashes can neither break out of the style element
 * nor inject extra rules. The selector still matches the raw attribute
 * value because CSS unescapes it before comparing.
 */
function escapeCssAttrValue(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g,
    ch => `\\${ch.codePointAt(0).toString(16)} `);
}

/** True when `target` (realpath-resolved when possible) is inside root. */
function realpathLoose(p) {
  // Resolve symlinks for the existing prefix (macOS /tmp ->
  // /private/tmp) even when the final component does not exist yet.
  let current = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...rest); } catch {}
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(p);
    rest.unshift(path.basename(current));
    current = parent;
  }
}
function isPathInsideRoot(root, target) {
  if (!root || !target) return false;
  const realRoot = realpathLoose(root);
  const realTarget = realpathLoose(target);
  const relative = path.relative(realRoot, realTarget);
  return relative === '' || (relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

/** Resolve a symlink target (including a dangling link) so an atomic
 *  write goes through the link instead of replacing the link itself. */
function resolveSymlinkTarget(target) {
  let current = path.resolve(target);
  for (let hops = 0; hops < 40; hops++) {
    let stat;
    try { stat = fs.lstatSync(current); } catch { return current; }
    if (!stat.isSymbolicLink()) return current;
    let link;
    try { link = fs.readlinkSync(current); } catch { return current; }
    current = path.resolve(path.dirname(current), link);
  }
  return current;
}

/**
 * Write a file atomically: unique temp file in the same directory,
 * fsync, then rename over the target. A crash or concurrent reader
 * never sees a half-written file, and the temp name is unpredictable
 * (no symlink pre-planting). Existing file mode is preserved. A
 * symlinked target is written through (the link survives), unless
 * `followSymlink: false` (app-owned files such as recents, where a
 * planted link must not redirect the write).
 */
function atomicWriteFileSync(target, data, options) {
  const follow = !options || options.followSymlink !== false;
  const effective = follow ? resolveSymlinkTarget(target) : path.resolve(target);
  const dir = path.dirname(effective);
  const tmp = path.join(dir,
    `.dslviewer-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
  let mode = 0o666;
  try { mode = fs.statSync(effective).mode & 0o777; } catch {}
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    // Renaming over a symlink itself is not reliable on Windows;
    // when the link must not be followed, remove it first.
    if (!follow) {
      try {
        if (fs.lstatSync(effective).isSymbolicLink()) fs.unlinkSync(effective);
      } catch {}
    }
    fs.renameSync(tmp, effective);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  return target;
}

const MAX_WORKSPACE_BYTES = 10 * 1024 * 1024;

/** True when the UTF-8 byte length (not char count) exceeds the limit. */
function sourceTooLarge(source, limit = MAX_WORKSPACE_BYTES) {
  if (typeof source !== 'string') return true;
  if (source.length > limit) return true; // bytes >= code units
  return Buffer.byteLength(source, 'utf8') > limit;
}
function isBinaryContent(content) {
  return typeof content === 'string' && content.includes('\0');
}
/**
 * Read a text file with a size cap and binary detection. Throws an
 * Error with `.code` ('too-large' | 'binary' | 'not-file') so callers
 * can localize; the message is English fallback text.
 */
function readTextFileLimited(filePath, limit = MAX_WORKSPACE_BYTES) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    const e = new Error(`Not a file: ${filePath}`); e.code = 'not-file'; throw e;
  }
  if (stat.size > limit) {
    const e = new Error(`File is too large (limit ${Math.round(limit / 1024 / 1024)} MB): ${filePath}`);
    e.code = 'too-large'; e.limit = limit; throw e;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  if (isBinaryContent(content)) {
    const e = new Error(`Binary file cannot be opened as text: ${filePath}`);
    e.code = 'binary'; throw e;
  }
  return content;
}

// ------------------------------------------------- drop / recent validation
// A renderer-supplied path (drop, legacy recents import) must never
// register filesystem roots, system directories, the home directory
// itself or hidden credential/config locations as readable/writable.
const SENSITIVE_COMPONENTS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config',
  'appdata', 'library',
]);
const SYSTEM_ROOTS_POSIX = ['/etc', '/usr', '/var', '/bin', '/sbin', '/lib',
  '/lib64', '/proc', '/sys', '/dev', '/boot', '/system', '/private/etc',
  '/private/var'];
function pathComponents(p) {
  return path.resolve(p).split(/[\\/]+/).filter(Boolean);
}
function isSystemOrSensitivePath(p, homeDir) {
  const resolved = path.resolve(p);
  const lower = resolved.toLowerCase();
  if (resolved === path.parse(resolved).root) return true;
  let insideHome = false;
  if (homeDir) {
    const home = path.resolve(homeDir);
    // Home itself and any ancestor of home (/, /home, C:\Users, ...)
    if (resolved === home || isPathInsideRoot(resolved, home)) return true;
    insideHome = isPathInsideRoot(home, resolved);
  }
  // A path inside home is judged by its home-relative components,
  // not by where home itself lives: macOS temp homes sit under
  // /private/var and Windows temp homes under AppData, and neither
  // must taint everything below them.
  if (insideHome) {
    // Relative to the realpath of home: on macOS home may be given
    // as /var/... while the file resolves to /private/var/..., and
    // a naive relative path would climb out and re-enter through
    // sensitive components (AppData) that are not below home.
    const rel = path.relative(realpathLoose(homeDir), realpathLoose(resolved))
      .split(/[\\/]+/).filter(Boolean).map(c => c.toLowerCase());
    return rel.some(c => SENSITIVE_COMPONENTS.has(c));
  }
  for (const root of SYSTEM_ROOTS_POSIX) {
    if (lower === root || lower.startsWith(root + '/')) return true;
  }
  // Windows system locations, matched on components (drive-agnostic).
  const comps = pathComponents(resolved).map(c => c.toLowerCase());
  if (comps.includes('windows') && /^[a-z]:$/i.test(path.parse(resolved).root.replace(/[\\/]$/, ''))) return true;
  if (comps.some(c => c === 'program files' || c === 'program files (x86)' ||
      c === 'programdata' || c === 'system volume information')) return true;
  // Sensitive components are judged relative to home when the path is
  // inside it: a home (or a test's temp home) may itself live under
  // AppData/Library, and that must not taint everything below it,
  // while ~/AppData/... and ~/.ssh/... stay blocked.
  let judged = comps;
  if (homeDir) {
    const home = path.resolve(homeDir);
    if (isPathInsideRoot(home, resolved) && resolved !== home) {
      judged = path.relative(home, resolved).split(/[\\/]+/)
        .filter(Boolean).map(c => c.toLowerCase());
    }
  }
  if (judged.some(c => SENSITIVE_COMPONENTS.has(c))) return true;
  return false;
}
/**
 * Validate a dropped path: an existing .dsl/.json file (not .txt, not
 * hidden, not in a system/sensitive location, size-capped) or an
 * existing non-system folder. Symlinks are judged by their real target
 * as well. Returns {ok, kind:'file'|'folder'} or {ok:false, reason}.
 */
function validateDroppedPath(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string' || filePath.length > 4096 ||
      !path.isAbsolute(filePath)) return { ok: false, reason: 'not-absolute' };
  const homeDir = options.homeDir || null;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return { ok: false, reason: 'missing' }; }
  let real = filePath;
  try { real = fs.realpathSync(filePath); } catch {}
  if (isSystemOrSensitivePath(filePath, homeDir) ||
      isSystemOrSensitivePath(real, homeDir)) {
    return { ok: false, reason: 'system-path' };
  }
  if (stat.isDirectory()) {
    if (path.basename(path.resolve(filePath)).startsWith('.')) {
      return { ok: false, reason: 'hidden' };
    }
    return { ok: true, kind: 'folder' };
  }
  if (!stat.isFile()) return { ok: false, reason: 'not-file' };
  if (!/\.(dsl|json)$/i.test(filePath)) return { ok: false, reason: 'extension' };
  if (path.basename(filePath).startsWith('.')) return { ok: false, reason: 'hidden' };
  if (stat.size > MAX_WORKSPACE_BYTES) return { ok: false, reason: 'too-large' };
  return { ok: true, kind: 'file' };
}
/** One legacy-recents entry: existing .dsl/.json, not hidden/system. */
function validateRecentPath(filePath, options = {}) {
  const result = validateDroppedPath(filePath, options);
  return result.ok && result.kind === 'file';
}
/** Filter/dedupe/cap a legacy recents list from the renderer. */
function sanitizeRecentsList(list, options = {}) {
  const out = [];
  const seen = new Set();
  for (const entry of (Array.isArray(list) ? list : []).slice(0, 50)) {
    if (!validateRecentPath(entry, options)) continue;
    const resolved = path.resolve(entry);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
    if (out.length >= 10) break;
  }
  return out;
}

/** Signature of a set of dependency paths: changes when any of them
 *  is created, deleted or modified (mtime+size). */
function dependencySignature(deps) {
  const parts = [];
  for (const dep of [...new Set(deps || [])].sort()) {
    try {
      const stat = fs.statSync(dep);
      parts.push(`${dep}:${stat.mtimeMs}:${stat.size}:${stat.isDirectory() ? 'd' : 'f'}`);
    } catch {
      parts.push(`${dep}:missing`);
    }
  }
  return parts.join('\n');
}

/**
 * Deployment views: an element whose parent is not part of the view
 * (excluded deployment node, fragment) must still be placed, so treat
 * it as a root. Parent cycles (corrupt/hand-written JSON, instance
 * loops) are broken the same way instead of recursing forever in the
 * layout. A childless deployment node is rendered as a regular node
 * instead of an empty box, so it (and edges to it) is visible.
 */
function normalizeDeploymentResolved(resolved) {
  const ids = new Set(resolved.elements.map(e => e.id));
  const parentOf = new Map(resolved.elements.map(e => [e.id, e.parentId]));
  const inCycle = new Set();
  for (const e of resolved.elements) {
    const seen = new Map(); // id -> step
    let cur = e.id;
    while (cur && parentOf.has(cur) && !seen.has(cur)) {
      seen.set(cur, seen.size);
      cur = parentOf.get(cur);
    }
    if (cur && seen.has(cur)) {
      for (const [id, step] of seen) if (step >= seen.get(cur)) inCycle.add(id);
    }
  }
  const hasChild = new Set(resolved.elements
    .filter(e => e.parentId && ids.has(e.parentId) && !inCycle.has(e.id))
    .map(e => e.parentId));
  const elements = resolved.elements.map(e => {
    let out = e;
    if (e.parentId && (!ids.has(e.parentId) || inCycle.has(e.id) || e.parentId === e.id)) {
      out = { ...out, parentId: null };
    }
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

// ------------------------------------------------- parse confinement
// !include / !docs / !decisions / !components / extends may only read
// inside the confinement roots (opened folder, directory of the opened
// file) or an exact file the main process already handed out
// (knownPaths/recents). Anything else is refused with a localized
// warning instead of silently leaking local files into the renderer.
const FOLDER_MESSAGES = {
  en: {
    outside: 'Refused: {path} is outside the opened folder / file directory. Open the folder containing it to allow access.',
    urlInclude: '!include from a URL is not supported; use a local file or directory',
    urlExtends: 'extends from a URL is not supported; use a local file',
    includeDepth: '!include: nesting too deep at {path}',
    includeCycle: '!include: cyclic include {path}',
    includeBudget: '!include: budget exceeded (max {files} files / {mb} MB in total); further includes were skipped',
    includeMissing: '!include: file not found: {path}',
    includeSecret: '!include: refusing to read a credential/secret file: {path}',
    fileTooLarge: 'File is too large (limit {limit} MB): {path}',
    binaryFile: 'Binary file cannot be read as text: {path}',
    docsType: 'Documentation must be a Markdown/AsciiDoc file or a directory: {path}',
    docsBudget: 'Documentation budget exceeded (max {files} files / {mb} MB); import skipped',
    componentsDir: '!components expects a directory: {path}',
    componentsBudget: '!components budget exceeded (max {files} files / {mb} MB); scan skipped',
    extendsCycle: 'workspace extends: cyclic extends ({chain})',
    extendsDepth: 'workspace extends: nesting too deep',
    extendsMissing: 'workspace extends: file not found: {path}',
  },
  cs: {
    outside: 'Odmítnuto: {path} je mimo otevřenou složku / adresář otevřeného souboru. Pro povolení otevři složku, která cestu obsahuje.',
    urlInclude: '!include z URL není podporováno, použij lokální soubor nebo adresář',
    urlExtends: 'extends z URL není podporováno, použij lokální soubor',
    includeDepth: '!include: příliš hluboké vnoření u {path}',
    includeCycle: '!include: cyklický include {path}',
    includeBudget: '!include: překročen rozpočet (max {files} souborů / {mb} MB celkem); další includy přeskočeny',
    includeMissing: '!include: soubor nenalezen: {path}',
    includeSecret: '!include: odmítnuto čtení souboru s tajemstvím: {path}',
    fileTooLarge: 'Soubor je příliš velký (limit {limit} MB): {path}',
    binaryFile: 'Binární soubor nelze číst jako text: {path}',
    docsType: 'Dokumentace musí být Markdown/AsciiDoc soubor nebo adresář: {path}',
    docsBudget: 'Překročen rozpočet dokumentace (max {files} souborů / {mb} MB); import přeskočen',
    componentsDir: '!components očekává adresář: {path}',
    componentsBudget: 'Překročen rozpočet !components (max {files} souborů / {mb} MB); sken přeskočen',
    extendsCycle: 'workspace extends: cyklický extends ({chain})',
    extendsDepth: 'workspace extends: příliš hluboké vnoření extends',
    extendsMissing: 'workspace extends: soubor nenalezen: {path}',
  },
  hr: {
    outside: 'Odbijeno: {path} je izvan otvorene mape / direktorija otvorene datoteke. Za dopuštenje otvori mapu koja sadrži putanju.',
    urlInclude: '!include s URL-a nije podržan; koristi lokalnu datoteku ili direktorij',
    urlExtends: 'extends s URL-a nije podržan; koristi lokalnu datoteku',
    includeDepth: '!include: preduboko ugniježđenje kod {path}',
    includeCycle: '!include: ciklički include {path}',
    includeBudget: '!include: proračun prekoračen (najviše {files} datoteka / {mb} MB ukupno); daljnji includei preskočeni',
    includeMissing: '!include: datoteka nije pronađena: {path}',
    includeSecret: '!include: odbijeno čitanje datoteke s tajnom: {path}',
    fileTooLarge: 'Datoteka je prevelika (ograničenje {limit} MB): {path}',
    binaryFile: 'Binarna datoteka ne može se čitati kao tekst: {path}',
    docsType: 'Dokumentacija mora biti Markdown/AsciiDoc datoteka ili direktorij: {path}',
    docsBudget: 'Proračun dokumentacije prekoračen (najviše {files} datoteka / {mb} MB); uvoz preskočen',
    componentsDir: '!components očekuje direktorij: {path}',
    componentsBudget: 'Proračun !components prekoračen (najviše {files} datoteka / {mb} MB); skeniranje preskočeno',
    extendsCycle: 'workspace extends: ciklički extends ({chain})',
    extendsDepth: 'workspace extends: preduboko ugniježđenje extendsa',
    extendsMissing: 'workspace extends: datoteka nije pronađena: {path}',
  },
};
function folderLang(lang) {
  const primary = String(lang || '').toLowerCase().split(/[-_]/)[0];
  return FOLDER_MESSAGES[primary] ? primary : 'en';
}
function folderMessage(lang, key, params) {
  let text = FOLDER_MESSAGES[folderLang(lang)][key] || FOLDER_MESSAGES.en[key] || key;
  for (const [name, value] of Object.entries(params || {})) {
    text = text.split(`{${name}}`).join(String(value));
  }
  return text;
}

const INCLUDE_BUDGET = { files: 512, bytes: 20 * 1024 * 1024 };
const DOCS_BUDGET = { files: 500, bytes: 20 * 1024 * 1024 };
const COMPONENTS_BUDGET = { files: 2000, bytes: 20 * 1024 * 1024 };
const SECRET_BASENAME = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\..*)?|.*\.(pem|key|p12|pfx))$/i;

/**
 * Parse a workspace like core/load's parseWorkspaceSource, but record
 * every file read through !include / extends / !docs / !decisions /
 * !components so callers can invalidate caches when a dependency
 * changes, and confine every read (see above).
 *
 * `rootOrOptions`: a root path string (folder scan), or
 * { roots, allowedFiles, lang }. With neither, the only root is the
 * opened file's directory (no file at all -> no file access).
 * Returns { workspace, deps, blocked } — deps/blocked are also
 * attached to a thrown error. A shared budget caps the total number
 * and size of included files across the whole parse (diamond includes
 * included), and extends cycles are detected on a shared stack.
 */
function parseWorkspaceTracked(source, filePath, rootOrOptions) {
  const options = typeof rootOrOptions === 'string'
    ? { roots: [rootOrOptions] }
    : (rootOrOptions || {});
  const lang = folderLang(options.lang);
  const msg = (key, params) => folderMessage(lang, key, params);
  const state = options._state || {
    deps: new Set(),
    blocked: [],
    extraWarnings: [],
    roots: new Set(),
    allowedFiles: new Set(),
    includeFiles: 0, includeBytes: 0, budgetWarned: false,
    docsFiles: 0, docsBytes: 0,
    componentFiles: 0, componentBytes: 0,
    extendsStack: [],
  };
  if (!options._state) {
    const roots = options.roots && options.roots.length
      ? options.roots
      : (filePath ? [path.dirname(path.resolve(filePath))] : []);
    for (const root of roots) if (root) state.roots.add(path.resolve(root));
    for (const allowed of options.allowedFiles || []) {
      if (allowed) state.allowedFiles.add(path.resolve(allowed));
    }
    if (filePath) {
      let real = path.resolve(filePath);
      try { real = fs.realpathSync(filePath); } catch {}
      state.extendsStack.push(real);
    }
  }
  const deps = state.deps;
  const isAllowed = (target) => {
    const resolved = path.resolve(target);
    if (state.allowedFiles.has(resolved)) return true;
    let real = null;
    try { real = fs.realpathSync(resolved); } catch {}
    if (real && state.allowedFiles.has(real)) return true;
    for (const root of state.roots) {
      if (isPathInsideRoot(root, resolved)) return true;
    }
    return false;
  };
  const guard = (target) => {
    deps.add(path.resolve(target));
    if (!isAllowed(target)) {
      const message = msg('outside', { path: target });
      if (!state.blocked.includes(message)) {
        state.blocked.push(message);
        // Also queue as a warning: a blocked read inside an extended
        // parent workspace would otherwise vanish in the merge.
        state.extraWarnings.push({ line: null, message });
      }
      const error = new Error(message);
      error.code = 'outside-confinement';
      throw error;
    }
    return target;
  };
  const chargeInclude = (bytes) => {
    state.includeFiles += 1;
    state.includeBytes += bytes;
    if (state.includeFiles > INCLUDE_BUDGET.files ||
        state.includeBytes > INCLUDE_BUDGET.bytes) {
      const error = new Error(msg('includeBudget', {
        files: INCLUDE_BUDGET.files,
        mb: Math.round(INCLUDE_BUDGET.bytes / 1024 / 1024),
      }));
      error.code = 'include-budget';
      throw error;
    }
  };
  const readLimited = (target, missingKey) => {
    let content;
    try {
      content = readTextFileLimited(target);
    } catch (e) {
      if (e.code === 'too-large') {
        throw new Error(msg('fileTooLarge',
          { limit: MAX_WORKSPACE_BYTES / 1024 / 1024, path: target }));
      }
      if (e.code === 'binary') throw new Error(msg('binaryFile', { path: target }));
      if (e.code === 'ENOENT' && missingKey) {
        throw new Error(msg(missingKey, { path: target }));
      }
      throw e;
    }
    return content;
  };
  const readInclude = (target, seen, depth) => {
    guard(target);
    if (depth > 32) throw new Error(msg('includeDepth', { path: target }));
    let real = target;
    try { real = fs.realpathSync(target); } catch {}
    if (seen.has(real)) throw new Error(msg('includeCycle', { path: target }));
    let stat;
    try { stat = fs.statSync(target); } catch {
      throw new Error(msg('includeMissing', { path: target }));
    }
    if (stat.isDirectory()) {
      // Directory include: .dsl files only (recursively), skipping
      // hidden/VCS/dependency/build directories. Partial results are
      // returned when the budget runs out mid-directory.
      const fragments = [];
      const entries = fs.readdirSync(target, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(target, entry.name);
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          try {
            const followed = fs.statSync(full);
            isDir = followed.isDirectory();
            isFile = followed.isFile();
          } catch { continue; }
        }
        if (isDir) {
          if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        } else if (!isFile || !/\.dsl$/i.test(entry.name)) {
          continue;
        }
        try {
          fragments.push(...readInclude(full, new Set([...seen, real]), depth + 1));
        } catch (e) {
          if (e.code === 'outside-confinement') continue; // symlinked escape: skip, warning recorded
          if (e.code === 'include-budget') {
            if (!state.budgetWarned) {
              state.budgetWarned = true;
              state.extraWarnings.push({ line: null, message: e.message });
            }
            break;
          }
          throw e;
        }
      }
      return fragments;
    }
    if (SECRET_BASENAME.test(path.basename(target))) {
      throw new Error(msg('includeSecret', { path: target }));
    }
    chargeInclude(stat.size);
    // An explicitly allowed file outside the roots (knownPaths) may
    // include siblings relative to itself.
    if (![...state.roots].some(root => isPathInsideRoot(root, target))) {
      state.roots.add(path.dirname(path.resolve(target)));
    }
    return [{ content: readLimited(target, 'includeMissing'),
      baseDir: path.dirname(target), filePath: target }];
  };
  try {
    let text = String(source ?? '');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    if (sourceTooLarge(text)) {
      throw new Error(msg('fileTooLarge',
        { limit: MAX_WORKSPACE_BYTES / 1024 / 1024, path: filePath || '' }));
    }
    const baseDir = filePath ? path.dirname(path.resolve(filePath)) : process.cwd();
    const looksJson = (filePath && filePath.toLowerCase().endsWith('.json')) ||
      text.trimStart().startsWith('{');
    if (looksJson && isStructurizrJson(text)) {
      return { workspace: fromStructurizrJson(JSON.parse(text)),
        deps: [...deps], blocked: [...state.blocked] };
    }
    const workspace = parseDsl(text, {
      lang,
      includeResolver: (src, includeBaseDir) => {
        if (/^https?:\/\//i.test(src)) throw new Error(msg('urlInclude'));
        return readInclude(
          path.resolve(includeBaseDir || baseDir, src), new Set(), 0);
      },
      docsResolver: (kind, src, type, includeBaseDir, excludes) => {
        const target = guard(path.resolve(includeBaseDir || baseDir, src));
        // Pre-walk exactly what the importer will read: confinement,
        // count/size budget and dependency recording per file.
        const recursive = kind === 'decisions' || /recursive/i.test(String(type || ''));
        const docExt = /\.(md|markdown|adoc|asciidoc)$/i;
        let targetStat = null;
        try { targetStat = fs.statSync(target); } catch {
          throw new Error(msg('includeMissing', { path: target }));
        }
        const files = [];
        if (!targetStat.isDirectory()) {
          if (!docExt.test(target)) throw new Error(msg('docsType', { path: target }));
          files.push(target);
        } else {
          const walk = (dir, depth) => {
            if (depth > 12) return;
            let entries = [];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
            for (const entry of entries) {
              if (entry.name.startsWith('.')) continue;
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                if (recursive && !SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
              } else if (entry.isFile() && docExt.test(entry.name)) {
                files.push(full);
              }
              // Symlinks are ignored, matching the core importer.
            }
          };
          walk(target, 0);
        }
        for (const file of files) {
          guard(file);
          let size = 0;
          try { size = fs.statSync(file).size; } catch {}
          if (size > MAX_WORKSPACE_BYTES) {
            throw new Error(msg('fileTooLarge',
              { limit: MAX_WORKSPACE_BYTES / 1024 / 1024, path: file }));
          }
          state.docsFiles += 1;
          state.docsBytes += size;
          if (state.docsFiles > DOCS_BUDGET.files ||
              state.docsBytes > DOCS_BUDGET.bytes) {
            throw new Error(msg('docsBudget', {
              files: DOCS_BUDGET.files,
              mb: Math.round(DOCS_BUDGET.bytes / 1024 / 1024),
            }));
          }
        }
        return kind === 'docs'
          ? importDocumentation(target, excludes, type)
          : importDecisions(target, type, excludes);
      },
      componentsResolver: (src, includeBaseDir) => {
        const target = guard(path.resolve(includeBaseDir || baseDir, src));
        let stat = null;
        try { stat = fs.statSync(target); } catch {
          throw new Error(msg('includeMissing', { path: target }));
        }
        if (!stat.isDirectory()) throw new Error(msg('componentsDir', { path: target }));
        // Pre-walk with the same rules as the core finder (skip
        // hidden/node_modules/.git/dist/...), enforcing confinement
        // and a count/size budget before it reads anything.
        const sourceExt = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
        const walk = (dir, depth) => {
          if (depth > 12) return;
          let entries = [];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              if (!SKIP_DIRS.has(entry.name) && entry.name !== 'build' &&
                  entry.name !== 'coverage') walk(full, depth + 1);
            } else if (entry.isFile() && sourceExt.test(entry.name) &&
                !/\.(test|spec)\./.test(entry.name)) {
              guard(full);
              let size = 0;
              try { size = fs.statSync(full).size; } catch {}
              state.componentFiles += 1;
              state.componentBytes += size;
              if (state.componentFiles > COMPONENTS_BUDGET.files ||
                  state.componentBytes > COMPONENTS_BUDGET.bytes) {
                throw new Error(msg('componentsBudget', {
                  files: COMPONENTS_BUDGET.files,
                  mb: Math.round(COMPONENTS_BUDGET.bytes / 1024 / 1024),
                }));
              }
            }
          }
        };
        walk(target, 0);
        return findComponents(target);
      },
      extendsResolver: (src, includeBaseDir) => {
        if (/^https?:\/\//i.test(src)) throw new Error(msg('urlExtends'));
        const target = guard(path.resolve(includeBaseDir || baseDir, src));
        let real = path.resolve(target);
        try { real = fs.realpathSync(target); } catch {}
        if (state.extendsStack.includes(real)) {
          const message = msg('extendsCycle',
            { chain: [...state.extendsStack, real].join(' -> ') });
          state.extraWarnings.push({ line: null, message });
          throw new Error(message);
        }
        if (state.extendsStack.length >= 32) {
          throw new Error(msg('extendsDepth'));
        }
        let stat = null;
        try { stat = fs.statSync(target); } catch {
          throw new Error(msg('extendsMissing', { path: target }));
        }
        chargeInclude(stat.size);
        if (![...state.roots].some(root => isPathInsideRoot(root, target))) {
          state.roots.add(path.dirname(path.resolve(target)));
        }
        const parentSource = readLimited(target, 'extendsMissing');
        state.extendsStack.push(real);
        try {
          const parent = parseWorkspaceTracked(parentSource, target,
            { lang, _state: state });
          return parent.workspace;
        } finally {
          state.extendsStack.pop();
        }
      },
    });
    if (state.extendsStack.length <= 1) {
      // Collapse the repeated budget warnings a diamond include
      // produces into the first one.
      let budgetSeen = false;
      workspace.warnings = (workspace.warnings || []).filter(w => {
        if (/budget exceeded|překročen rozpočet|proračun prekoračen/.test(w.message || '')) {
          if (budgetSeen) return false;
          budgetSeen = true;
        }
        return true;
      });
      const existing = (workspace.warnings || []).map(w => w.message || '');
      for (const warning of state.extraWarnings) {
        if (!existing.some(m => m.includes(warning.message))) {
          workspace.warnings.push(warning);
        }
      }
      state.extraWarnings = [];
    }
    return { workspace, deps: [...deps], blocked: [...state.blocked] };
  } catch (e) {
    e.deps = [...deps];
    e.blocked = [...state.blocked];
    throw e;
  }
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.github', 'target', '__pycache__']);
const MAX_DEPTH = 6;
const MAX_FILES = 500;

function findDslFilesInternal(root) {
  const found = [];
  let truncated = false;
  // Symlinks are followed only when their real target stays inside the
  // opened root, and each real directory is visited once (no cycles).
  let realRoot = null;
  try { realRoot = fs.realpathSync(root); } catch {}
  const insideRoot = (real) => !!realRoot && (real === realRoot ||
    real.startsWith(realRoot + path.sep));
  const visitedDirs = new Set(realRoot ? [realRoot] : []);
  const isDslName = (name) => name.toLowerCase().endsWith('.dsl') ||
    name.toLowerCase() === 'workspace.json';
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    if (visitedDirs.size > 5000) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    // real directories before symlinked ones, so a directory reachable
    // both ways is listed under its real path
    entries.sort((a, b) => (a.isSymbolicLink() ? 1 : 0) - (b.isSymbolicLink() ? 1 : 0) ||
      a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        let real = null, stat = null;
        try { real = fs.realpathSync(full); stat = fs.statSync(full); } catch { continue; }
        if (!insideRoot(real)) continue; // never escape the opened folder
        isDir = stat.isDirectory();
        isFile = stat.isFile();
        if (isDir) {
          if (visitedDirs.has(real)) continue;
          visitedDirs.add(real);
        }
      } else if (isDir) {
        let real = null;
        try { real = fs.realpathSync(full); } catch {}
        if (real) {
          if (visitedDirs.has(real)) continue;
          visitedDirs.add(real);
        }
      }
      if (isDir) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full, depth + 1);
      } else if (isFile && isDslName(entry.name)) {
        if (found.length >= MAX_FILES) { truncated = true; return; }
        found.push(full);
      }
    }
  };
  walk(root, 0);
  // workspace.dsl first within each directory, then alphabetical
  found.sort((a, b) => {
    const dirA = path.dirname(a), dirB = path.dirname(b);
    if (dirA !== dirB) return dirA.localeCompare(dirB);
    const aWs = path.basename(a).toLowerCase() === 'workspace.dsl' ? 0 : 1;
    const bWs = path.basename(b).toLowerCase() === 'workspace.dsl' ? 0 : 1;
    return aWs - bWs || a.localeCompare(b);
  });
  return { files: found, truncated, limit: MAX_FILES };
}

function findDslFiles(root) {
  return findDslFilesInternal(root).files;
}

/**
 * Scan a folder: every .dsl file with its workspace name and views,
 * so the UI can show a browsable tree without opening each file.
 * Async with periodic yields so the main process stays responsive,
 * and per-file results cached by mtime+size so rescans are cheap.
 * Files over the workspace size limit or binary files are reported,
 * not read/parsed. The cache keeps no source text (only the include
 * targets needed for fragment marking) and only the current root.
 */
const scanCache = new Map();
const MAX_CACHE_ENTRIES = 500;
let scanCacheRoot = null;

function extractIncludeTargets(source, filePath) {
  const targets = [];
  for (const match of String(source || '')
    .matchAll(/^\s*!include\s+(?:"([^"]+)"|(\S+))/gim)) {
    targets.push(path.resolve(path.dirname(filePath), match[1] || match[2]));
  }
  return targets;
}

async function scanFolder(root, langOrOptions) {
  const lang = folderLang(
    typeof langOrOptions === 'string' ? langOrOptions
      : (langOrOptions && langOrOptions.lang));
  if (scanCacheRoot !== root) {
    scanCache.clear(); // do not retain other folders' entries
    scanCacheRoot = root;
  }
  const { files: paths, truncated, limit } = findDslFilesInternal(root);
  const files = [];
  let lastYield = Date.now();
  for (let i = 0; i < paths.length; i++) {
    const filePath = paths[i];
    let stat = null;
    try { stat = fs.statSync(filePath); } catch {}
    // Key includes root+language: relativePath/directory are
    // root-relative and error messages are localized.
    const cacheKey = `${root}\0${lang}\0${filePath}`;
    const fileSig = stat ? `${stat.mtimeMs}:${stat.size}` : null;
    let entry = scanCache.get(cacheKey) || null;
    if (entry && (entry.fileSig !== fileSig ||
        entry.depsSig !== dependencySignature(entry.deps))) {
      entry = null;
    }
    if (entry) { // LRU touch
      scanCache.delete(cacheKey);
      scanCache.set(cacheKey, entry);
    }
    if (!entry) {
      const relativePath = path.relative(root, filePath);
      entry = {
        filePath,
        relativePath,
        directory: path.dirname(relativePath) === '.' ? '' : path.dirname(relativePath),
        name: path.basename(filePath),
        workspaceName: '',
        views: [],
        error: null,
        includes: [],
      };
      entry.fileSig = fileSig;
      entry.deps = [];
      try {
        if (stat && stat.size > MAX_WORKSPACE_BYTES) {
          throw new Error(folderMessage(lang, 'fileTooLarge',
            { limit: MAX_WORKSPACE_BYTES / 1024 / 1024, path: filePath }));
        }
        let source;
        try {
          source = readTextFileLimited(filePath);
        } catch (e) {
          if (e.code === 'binary') {
            throw new Error(folderMessage(lang, 'binaryFile', { path: filePath }));
          }
          throw e;
        }
        entry.includes = extractIncludeTargets(source, filePath);
        // Restricted to the opened folder: a scan must not follow
        // !include (absolute or ../) outside the tree the user opened.
        const { workspace, deps, blocked } = parseWorkspaceTracked(
          source, filePath, { roots: [root], lang });
        entry.deps = deps;
        // The parser downgrades include failures to warnings; a blocked
        // outside-folder include should still be visible in the tree.
        if (blocked && blocked.length) entry.error = blocked[0];
        entry.workspaceName = workspace.name;
        entry.views = workspace.views.map(v => ({ key: v.key, title: v.title, type: v.type }));
        entry.elements = workspace.model.elements.length;
      } catch (e) {
        entry.error = e.message;
        entry.deps = e.deps || [];
        if (e.blocked && e.blocked.length) entry.error = e.blocked[0];
      }
      entry.depsSig = dependencySignature(entry.deps);
      scanCache.set(cacheKey, entry);
      while (scanCache.size > MAX_CACHE_ENTRIES) {
        scanCache.delete(scanCache.keys().next().value);
      }
    }
    files.push({ ...entry, includedBy: [] });
    if (Date.now() - lastYield > 16) {
      lastYield = Date.now();
      await new Promise(r => setImmediate(r));
    }
  }
  // Mark files that another file in the folder includes, so the tree can
  // label model fragments instead of presenting them as standalone workspaces.
  const byPath = new Map(files.map(f => [path.resolve(f.filePath), f]));
  for (const file of files) {
    for (const target of file.includes || []) {
      const direct = byPath.get(target);
      if (direct && direct !== file) {
        if (!direct.includedBy.includes(file.relativePath)) direct.includedBy.push(file.relativePath);
        continue;
      }
      // directory include: prefix match on resolved paths (no realpath per pair)
      const prefix = target + path.sep;
      for (const candidate of files) {
        if (candidate !== file && path.resolve(candidate.filePath).startsWith(prefix) &&
            !candidate.includedBy.includes(file.relativePath)) {
          candidate.includedBy.push(file.relativePath);
        }
      }
    }
    delete file.includes;
    delete file.fileSig;
    delete file.deps;
    delete file.depsSig;
    file.isFragment = file.includedBy.length > 0 && file.views.length === 0;
  }
  return { root, files, truncated, limit };
}

function isInsideFolder(root, filePath) {
  let realRoot, realFile;
  try { realRoot = fs.realpathSync(root); realFile = fs.realpathSync(filePath); }
  catch { return false; }
  const relative = path.relative(realRoot, realFile);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

module.exports = {
  findDslFiles, scanFolder, isInsideFolder, MAX_FILES,
  escapeCssAttrValue, isPathInsideRoot, atomicWriteFileSync,
  dependencySignature, normalizeDeploymentResolved, parseWorkspaceTracked,
  MAX_WORKSPACE_BYTES, sourceTooLarge, isBinaryContent, readTextFileLimited,
  validateDroppedPath, validateRecentPath, sanitizeRecentsList,
  isSystemOrSensitivePath, resolveSymlinkTarget, folderMessage,
  INCLUDE_BUDGET, DOCS_BUDGET, COMPONENTS_BUDGET,
};
