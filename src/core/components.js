'use strict';
/** Component finder for TypeScript/JavaScript codebases (phase 9).
 *  Scans .ts/.tsx/.js/.jsx/.mjs files, treats each module with an exported
 *  class/function (or the file itself) as a component and relative imports
 *  between scanned files as relationships. */
const fs = require('node:fs');
const path = require('node:path');

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
// TypeScript convention: source imports name the emitted .js file
// (import … from './b.js') while the scanned source is b.ts.
const EXTENSION_FALLBACKS = {
  '.js': ['.ts', '.tsx', '.mts'],
  '.jsx': ['.tsx', '.ts'],
  '.mjs': ['.mts', '.ts'],
  '.cjs': ['.cts', '.ts'],
};

function scanFiles(dir, depth = 0, out = []) {
  if (depth > 12) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIP.has(entry.name)) scanFiles(full, depth + 1, out); }
    else if (EXTENSIONS.includes(path.extname(entry.name)) && !/\.(test|spec)\./.test(entry.name)) out.push(full);
  }
  return out;
}

/** Remove // and block comments, keeping string/template contents intact
 *  (so a "//" inside a string does not start a comment, and imports or
 *  exports mentioned only in comments are ignored). */
function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      out += ' ';
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch; i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') { out += source[i] + (source[i + 1] || ''); i += 2; }
        else { out += source[i]; i++; }
      }
      if (i < source.length) { out += source[i]; i++; }
    } else {
      out += ch; i++;
    }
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

function resolveImport(base, byPath) {
  const ext = path.extname(base);
  const candidates = [base];
  if (EXTENSION_FALLBACKS[ext]) {
    const stem = base.slice(0, -ext.length);
    candidates.push(...EXTENSION_FALLBACKS[ext].map(e => stem + e));
  }
  candidates.push(...EXTENSIONS.map(e => base + e));
  candidates.push(...EXTENSIONS.map(e => path.join(base, 'index' + e)));
  return candidates.find(candidate => byPath.has(candidate)) || null;
}

function findComponents(dir) {
  const files = scanFiles(dir);
  const byPath = new Map();
  const usedIds = new Set();
  const components = files.map(file => {
    const source = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(dir, file).split(path.sep).join('/');
    // Ids must be unique: a/b.ts vs a-b.ts, or a.ts vs a.js, sanitize to
    // the same base id, so suffix later collisions deterministically.
    const baseId = rel.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]+/g, '_') || 'component';
    let id = baseId;
    let n = 2;
    while (usedIds.has(id)) id = `${baseId}_${n++}`;
    usedIds.add(id);
    const component = {
      id,
      name: componentName(file, source),
      technology: /\.(ts|tsx|mts|cts)$/.test(file) ? 'TypeScript' : 'JavaScript',
      file: rel, source,
    };
    byPath.set(path.resolve(file), component);
    return component;
  });
  const relationships = [];
  const seen = new Set();
  for (const component of components) {
    const imports = component.source.matchAll(
      /(?:from\s+|require\(\s*|import\(\s*|import\s+)['"](\.[^'"]+)['"]/g);
    for (const [, spec] of imports) {
      const base = path.resolve(dir, path.dirname(component.file), spec);
      const targetFile = resolveImport(base, byPath);
      if (!targetFile) continue;
      const target = byPath.get(targetFile);
      if (target === component) continue;
      const key = `${component.id}->${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relationships.push({ source: component.id, destination: target.id, description: 'Uses' });
    }
    delete component.source;
  }
  return { components, relationships };
}
module.exports = { findComponents, stripComments };
