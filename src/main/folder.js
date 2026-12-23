'use strict';
/**
 * Folder browsing, like Structurizr local: point the app at a directory
 * and it finds every .dsl workspace in it (recursively), so the user can
 * browse files and their views. `workspace.dsl` files sort first in
 * their directory, matching the Structurizr convention.
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseDsl } = require('../core/parser');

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
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.dsl')) {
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
 */
function scanFolder(root) {
  const files = findDslFiles(root).map((filePath) => {
    const relativePath = path.relative(root, filePath);
    const entry = {
      filePath,
      relativePath,
      directory: path.dirname(relativePath) === '.' ? '' : path.dirname(relativePath),
      name: path.basename(filePath),
      workspaceName: '',
      views: [],
      error: null,
    };
    try {
      const source = fs.readFileSync(filePath, 'utf8');
      const baseDir = path.dirname(filePath);
      const workspace = parseDsl(source, {
        includeResolver: (p) => fs.readFileSync(path.resolve(baseDir, p), 'utf8'),
      });
      entry.workspaceName = workspace.name;
      entry.views = workspace.views.map(v => ({ key: v.key, title: v.title, type: v.type }));
      entry.elements = workspace.model.elements.length;
    } catch (e) {
      entry.error = e.message;
    }
    return entry;
  });
  return { root, files };
}

function isInsideFolder(root, filePath) {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

module.exports = { findDslFiles, scanFolder, isInsideFolder };
