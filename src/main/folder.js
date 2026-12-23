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

/**
 * Write a file atomically: unique temp file in the same directory,
 * fsync, then rename over the target. A crash or concurrent reader
 * never sees a half-written file, and the temp name is unpredictable
 * (no symlink pre-planting). Existing file mode is preserved.
 */
function atomicWriteFileSync(target, data) {
  const dir = path.dirname(path.resolve(target));
  const tmp = path.join(dir,
    `.dslviewer-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
  let mode = 0o666;
  try { mode = fs.statSync(target).mode & 0o777; } catch {}
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  return target;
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

/**
 * Parse a workspace like core/load's parseWorkspaceSource, but record
 * every file read through !include / extends / !docs / !decisions /
 * !components so callers can invalidate caches when a dependency
 * changes. With `root` set, every dependency must stay inside that
 * folder tree (folder scan must not follow includes outside the
 * opened folder, absolute or ../ alike, symlinks included).
 * Returns { workspace, deps } — deps are recorded even on failure
 * paths the caller catches via error.deps when parsing throws.
 */
function parseWorkspaceTracked(source, filePath, root) {
  const deps = new Set();
  const guard = (target) => {
    deps.add(path.resolve(target));
    if (root && !isPathInsideRoot(root, target)) {
      throw new Error(`!include mimo otevřenou složku není při skenu povolen: ${target}`);
    }
    return target;
  };
  const readInclude = (target, seen, depth) => {
    guard(target);
    if (depth > 32) throw new Error(`!include: příliš hluboké vnoření u ${target}`);
    let real = target;
    try { real = fs.realpathSync(target); } catch {}
    if (seen.has(real)) throw new Error(`!include: cyklický include ${target}`);
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      const fragments = [];
      const entries = fs.readdirSync(target, { withFileTypes: true })
        .filter(e => !e.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        fragments.push(...readInclude(
          path.join(target, entry.name), new Set([...seen, real]), depth + 1));
      }
      return fragments;
    }
    return [{ content: fs.readFileSync(target, 'utf8'),
      baseDir: path.dirname(target), filePath: target }];
  };
  try {
    let text = String(source ?? '');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const baseDir = filePath ? path.dirname(path.resolve(filePath)) : process.cwd();
    const looksJson = (filePath && filePath.toLowerCase().endsWith('.json')) ||
      text.trimStart().startsWith('{');
    if (looksJson && isStructurizrJson(text)) {
      return { workspace: fromStructurizrJson(JSON.parse(text)), deps: [...deps] };
    }
    const workspace = parseDsl(text, {
      includeResolver: (src, includeBaseDir) => {
        if (/^https?:\/\//i.test(src)) {
          throw new Error('!include z URL není podporováno, použij lokální soubor nebo adresář');
        }
        return readInclude(
          path.resolve(includeBaseDir || baseDir, src), new Set(), 0);
      },
      docsResolver: (kind, src, type, includeBaseDir, excludes) => {
        const target = guard(path.resolve(includeBaseDir || baseDir, src));
        // Record the markdown files too, so edits invalidate caches.
        const walkDocs = (dir) => {
          let entries = [];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory() || entry.isSymbolicLink()) {
              let isDir = entry.isDirectory();
              try { isDir = fs.statSync(full).isDirectory(); } catch {}
              if (isDir) { guard(full); walkDocs(full); }
              else if (/\.md$/i.test(entry.name)) guard(full);
            } else if (/\.md$/i.test(entry.name)) guard(full);
          }
        };
        let targetIsDir = false;
        try { targetIsDir = fs.statSync(target).isDirectory(); } catch {}
        if (targetIsDir) walkDocs(target);
        return kind === 'docs'
          ? importDocumentation(target, excludes, type)
          : importDecisions(target, type, excludes);
      },
      componentsResolver: (src, includeBaseDir) =>
        findComponents(guard(path.resolve(includeBaseDir || baseDir, src))),
      extendsResolver: (src, includeBaseDir) => {
        if (/^https?:\/\//i.test(src)) {
          throw new Error('extends z URL není podporováno, použij lokální soubor');
        }
        const target = guard(path.resolve(includeBaseDir || baseDir, src));
        const parent = parseWorkspaceTracked(
          fs.readFileSync(target, 'utf8'), target, root);
        for (const dep of parent.deps) deps.add(dep);
        return parent.workspace;
      },
    });
    return { workspace, deps: [...deps] };
  } catch (e) {
    e.deps = [...deps];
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
 */
const scanCache = new Map();
const MAX_CACHE_ENTRIES = 1000;

async function scanFolder(root) {
  const { files: paths, truncated, limit } = findDslFilesInternal(root);
  const files = [];
  for (let i = 0; i < paths.length; i++) {
    const filePath = paths[i];
    let stat = null;
    try { stat = fs.statSync(filePath); } catch {}
    // Key includes the root: relativePath/directory in the cached entry
    // are root-relative, so the same file under another root differs.
    // A cached entry is only reused when the file itself AND every
    // file it includes (transitively) are unchanged.
    const cacheKey = `${root}\0${filePath}`;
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
        source: '',
      };
      entry.fileSig = fileSig;
      entry.deps = [];
      try {
        entry.source = fs.readFileSync(filePath, 'utf8');
        // Restricted to the opened folder: a scan must not follow
        // !include (absolute or ../) outside the tree the user opened.
        const { workspace, deps } = parseWorkspaceTracked(entry.source, filePath, root);
        entry.deps = deps;
        // The parser downgrades include failures to warnings; a blocked
        // outside-folder include should still be visible in the tree.
        const blocked = (workspace.warnings || [])
          .find(w => /mimo otevřenou složku/.test(w.message || ''));
        if (blocked) entry.error = blocked.message;
        entry.workspaceName = workspace.name;
        entry.views = workspace.views.map(v => ({ key: v.key, title: v.title, type: v.type }));
        entry.elements = workspace.model.elements.length;
      } catch (e) {
        entry.error = e.message;
        entry.deps = e.deps || [];
      }
      entry.depsSig = dependencySignature(entry.deps);
      scanCache.set(cacheKey, entry);
      while (scanCache.size > MAX_CACHE_ENTRIES) {
        scanCache.delete(scanCache.keys().next().value);
      }
    }
    files.push({ ...entry, includedBy: [] });
    if (i % 20 === 19) await new Promise(r => setImmediate(r));
  }
  // Mark files that another file in the folder includes, so the tree can
  // label model fragments instead of presenting them as standalone workspaces.
  const byPath = new Map(files.map(f => [path.resolve(f.filePath), f]));
  for (const file of files) {
    for (const match of file.source.matchAll(/^\s*!include\s+(?:"([^"]+)"|(\S+))/gim)) {
      const target = path.resolve(path.dirname(file.filePath), match[1] || match[2]);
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
    delete file.source;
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
};
