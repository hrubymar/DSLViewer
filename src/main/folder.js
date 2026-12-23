'use strict';
/**
 * Folder browsing, like Structurizr local: point the app at a directory
 * and it finds every .dsl workspace in it (recursively), so the user can
 * browse files and their views. `workspace.dsl` files sort first in
 * their directory, matching the Structurizr convention.
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseWorkspaceSource } = require('../core/load');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.github', 'target', '__pycache__']);
const MAX_DEPTH = 6;
const MAX_FILES = 500;

function findDslFiles(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH || found.length >= MAX_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full, depth + 1);
      } else if (entry.isFile() && (entry.name.toLowerCase().endsWith('.dsl') || entry.name.toLowerCase() === 'workspace.json')) {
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
  return found;
}

/**
 * Scan a folder: every .dsl file with its workspace name and views,
 * so the UI can show a browsable tree without opening each file.
 * Async with periodic yields so the main process stays responsive,
 * and per-file results cached by mtime+size so rescans are cheap.
 */
const scanCache = new Map();

async function scanFolder(root) {
  const paths = findDslFiles(root);
  const files = [];
  for (let i = 0; i < paths.length; i++) {
    const filePath = paths[i];
    let stat = null;
    try { stat = fs.statSync(filePath); } catch {}
    const cacheKey = stat ? `${filePath}:${stat.mtimeMs}:${stat.size}` : null;
    let entry = cacheKey ? scanCache.get(cacheKey) : null;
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
      try {
        entry.source = fs.readFileSync(filePath, 'utf8');
        const workspace = parseWorkspaceSource(entry.source, filePath);
        entry.workspaceName = workspace.name;
        entry.views = workspace.views.map(v => ({ key: v.key, title: v.title, type: v.type }));
        entry.elements = workspace.model.elements.length;
      } catch (e) {
        entry.error = e.message;
      }
      if (cacheKey) scanCache.set(cacheKey, entry);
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
    file.isFragment = file.includedBy.length > 0 && file.views.length === 0;
  }
  return { root, files };
}

function isInsideFolder(root, filePath) {
  let realRoot, realFile;
  try { realRoot = fs.realpathSync(root); realFile = fs.realpathSync(filePath); }
  catch { return false; }
  const relative = path.relative(realRoot, realFile);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

module.exports = { findDslFiles, scanFolder, isInsideFolder };
