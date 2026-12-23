'use strict';
/** Component finder for TypeScript/JavaScript codebases (phase 9).
 *  Scans .ts/.tsx/.js/.jsx/.mjs files, treats each module with an exported
 *  class/function (or the file itself) as a component and relative imports
 *  between scanned files as relationships. */
const fs = require('node:fs');
const path = require('node:path');

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

function scanFiles(dir, depth = 0, out = []) {
  if (depth > 12) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIP.has(entry.name)) scanFiles(full, depth + 1, out); }
    else if (EXTENSIONS.includes(path.extname(entry.name)) && !/\.(test|spec)\./.test(entry.name)) out.push(full);
  }
  return out;
}

function componentName(file, source) {
  const exported = source.match(/export\s+(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/)
    || source.match(/export\s+(?:async\s+)?function\s+(\w+)/)
    || source.match(/export\s+const\s+(\w+)\s*=/);
  if (exported) return exported[1];
  return path.basename(file).replace(/\.[^.]+$/, '').replace(/[-_](\w)/g, (_, c) => c.toUpperCase());
}

function findComponents(dir) {
  const files = scanFiles(dir);
  const byPath = new Map();
  const components = files.map(file => {
    const source = fs.readFileSync(file, 'utf8');
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const component = {
      id: rel.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]+/g, '_'),
      name: componentName(file, source),
      technology: file.endsWith('.ts') || file.endsWith('.tsx') ? 'TypeScript' : 'JavaScript',
      file: rel, source,
    };
    byPath.set(path.resolve(file), component);
    return component;
  });
  const relationships = [];
  const seen = new Set();
  for (const component of components) {
    const imports = component.source.matchAll(/(?:from\s+|require\(\s*|import\(\s*)['"](\.[^'"]+)['"]/g);
    for (const [, spec] of imports) {
      const base = path.resolve(dir, path.dirname(component.file), spec);
      const targetFile = [base, ...EXTENSIONS.map(e => base + e),
        ...EXTENSIONS.map(e => path.join(base, 'index' + e))]
        .find(candidate => byPath.has(candidate));
      if (!targetFile) continue;
      const target = byPath.get(targetFile);
      if (target.id === component.id) continue;
      const key = `${component.id}->${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relationships.push({ source: component.id, destination: target.id, description: 'Uses' });
    }
    delete component.source;
  }
  return { components, relationships };
}
module.exports = { findComponents };
