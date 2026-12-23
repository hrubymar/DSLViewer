'use strict';
/** Component finder for TypeScript/JavaScript codebases (phase 9).
 *  Scans .ts/.tsx/.js/.jsx/.mjs files, treats each module with an exported
 *  class/function (or the file itself) as a component and relative imports
 *  between scanned files as relationships.
 *
 *  Scanning rules (documented behaviour): hidden directories/files and
 *  node_modules/.git/dist/build/coverage are skipped, symlinked
 *  directories are followed (cycle-safe), and anything skipped because
 *  of the depth limit (12) or a symlink cycle is reported in the
 *  returned `warnings` instead of vanishing silently. */
const fs = require('node:fs');
const path = require('node:path');

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const MAX_DEPTH = 12;
// TypeScript convention: source imports name the emitted .js file
// (import … from './b.js') while the scanned source is b.ts.
const EXTENSION_FALLBACKS = {
  '.js': ['.ts', '.tsx', '.mts'],
  '.jsx': ['.tsx', '.ts'],
  '.mjs': ['.mts', '.ts'],
  '.cjs': ['.cts', '.ts'],
};

function scanFiles(dir, warnings) {
  const out = [];
  const visitedDirs = new Set();
  const walk = (current, depth) => {
    let real;
    try { real = fs.realpathSync(current); } catch { real = path.resolve(current); }
    if (visitedDirs.has(real)) {
      warnings.push(`Přeskočen adresář ${current}: cyklus symlinků (${real} už byl prohledán)`);
      return;
    }
    visitedDirs.add(real);
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        if (entry.name !== '.git') {
          warnings.push(`Přeskočen skrytý ${entry.isDirectory() ? 'adresář' : 'soubor'}: ` +
            path.join(current, entry.name));
        }
        continue;
      }
      const full = path.join(current, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(full); // follows the link
          isDirectory = stat.isDirectory();
          isFile = stat.isFile();
        } catch {
          warnings.push(`Přeskočen neplatný symlink: ${full}`);
          continue;
        }
      }
      if (isDirectory) {
        if (SKIP.has(entry.name)) continue;
        if (depth >= MAX_DEPTH) {
          warnings.push(`Přeskočen adresář ${full}: překročena maximální hloubka ${MAX_DEPTH}`);
          continue;
        }
        walk(full, depth + 1);
      } else if (isFile && EXTENSIONS.includes(path.extname(entry.name)) &&
                 !/\.(test|spec)\./.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir, 0);
  return out;
}

/**
 * Mask a JS/TS source for import/export detection: comments, string
 * contents, template-literal raw parts and regex literals are removed
 * so an `import … from "./x"` or `export class Y` that only appears
 * inside a string/template/regex/comment is not treated as real code.
 * String literals are replaced by a placeholder `"\u0001<n>\u0001"` and
 * their (unescaped) values returned in `strings`, so genuine import
 * specifiers can still be read. Code inside template `${ … }`
 * substitutions is kept (it is real code).
 */
function maskSource(source) {
  const strings = [];
  let out = '';
  let i = 0;
  // last significant token kind, for regex-vs-division disambiguation
  let prev = 'start'; // start | value | operator
  const readString = (quote) => {
    let value = '';
    i++; // opening quote
    while (i < source.length && source[i] !== quote && source[i] !== '\n') {
      if (source[i] === '\\') {
        const esc = source[i + 1] || '';
        value += { n: '\n', t: '\t', r: '\r' }[esc] ?? esc;
        i += 2;
      } else {
        value += source[i];
        i++;
      }
    }
    if (source[i] === quote) i++;
    strings.push(value);
    return `"\u0001${strings.length - 1}\u0001"`;
  };
  const scanCode = (stopAtBrace) => {
    let braceDepth = 0;
    while (i < source.length) {
      const ch = source[i];
      const next = source[i + 1] || '';
      if (stopAtBrace && ch === '}' && braceDepth === 0) return;
      if (ch === '/' && next === '/') {
        while (i < source.length && source[i] !== '\n') i++;
        out += ' ';
      } else if (ch === '/' && next === '*') {
        i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') out += '\n';
          i++;
        }
        i += 2;
        out += ' ';
      } else if (ch === "'" || ch === '"') {
        out += readString(ch);
        prev = 'value';
      } else if (ch === '`') {
        i++;
        out += '`';
        while (i < source.length && source[i] !== '`') {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '$' && source[i + 1] === '{') {
            i += 2;
            out += '${';
            prev = 'operator';
            scanCode(true);
            if (source[i] === '}') { i++; out += '}'; }
            continue;
          }
          if (source[i] === '\n') out += '\n';
          i++;
        }
        if (source[i] === '`') i++;
        out += '`';
        prev = 'value';
      } else if (ch === '/' && prev !== 'value') {
        // regex literal: consume up to the closing /, honouring [classes]
        i++;
        let inClass = false;
        while (i < source.length && source[i] !== '\n') {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '[') inClass = true;
          else if (source[i] === ']') inClass = false;
          else if (source[i] === '/' && !inClass) break;
          i++;
        }
        if (source[i] === '/') i++;
        while (i < source.length && /[a-z]/i.test(source[i])) i++; // flags
        out += '0';
        prev = 'value';
      } else {
        out += ch;
        i++;
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
        if (/[\w$]/.test(ch)) {
          // identifier/number: value, unless a keyword that precedes a regex
          let word = ch;
          while (i < source.length && /[\w$]/.test(source[i])) {
            word += source[i];
            out += source[i];
            i++;
          }
          prev = /^(return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await)$/
            .test(word) ? 'operator' : 'value';
        } else if (ch === ')' || ch === ']') {
          prev = 'value';
        } else if (!/\s/.test(ch)) {
          prev = 'operator';
        }
      }
    }
  };
  scanCode(false);
  return { code: out, strings };
}

/** Remove // and block comments, keeping string/template contents intact
 *  (so a "//" inside a string does not start a comment, and imports or
 *  exports mentioned only in comments are ignored). Kept for API
 *  compatibility; findComponents uses maskSource. */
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

const IDENT = '[\\p{L}_$][\\p{L}\\p{N}_$]*';
function componentName(file, code) {
  const exported = code.match(new RegExp(`export\\s+(?:default\\s+)?(?:abstract\\s+)?class\\s+(${IDENT})`, 'u'))
    || code.match(new RegExp(`export\\s+(?:async\\s+)?function\\s+(${IDENT})`, 'u'))
    || code.match(new RegExp(`export\\s+const\\s+(${IDENT})\\s*=`, 'u'));
  if (exported) return exported[1];
  return path.basename(file).replace(/\.[^.]+$/, '')
    .replace(/[-_]([\p{L}\p{N}])/gu, (_, c) => c.toUpperCase());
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
  const warnings = [];
  const files = scanFiles(dir, warnings);
  const byPath = new Map();
  const usedIds = new Set();
  const components = files.map(file => {
    const { code, strings } = maskSource(fs.readFileSync(file, 'utf8'));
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
      name: componentName(file, code),
      technology: /\.(ts|tsx|mts|cts)$/.test(file) ? 'TypeScript' : 'JavaScript',
      file: rel, code, strings,
    };
    byPath.set(path.resolve(file), component);
    // a symlinked file is also reachable under its real path
    try { byPath.set(fs.realpathSync(file), component); } catch { /* ignore */ }
    return component;
  });
  const relationships = [];
  const seen = new Set();
  for (const component of components) {
    const imports = component.code.matchAll(
      /(?:from\s+|require\(\s*|import\(\s*|import\s+)"\u0001(\d+)\u0001"/g);
    for (const [, index] of imports) {
      const spec = component.strings[Number(index)];
      if (!spec || !spec.startsWith('.')) continue;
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
    delete component.code;
    delete component.strings;
  }
  return { components, relationships, warnings };
}
module.exports = { findComponents, stripComments, maskSource };
