'use strict';
/**
 * Filesystem !include resolver:
 * !include <file|directory> — a directory includes every .dsl file in it
 * recursively, in alphabetical order (other files such as README.md are
 * ignored; a hidden .hidden.dsl is included). An explicitly named file
 * is included whatever its extension.
 * Returns fragments with their own base directory so nested !include
 * paths resolve relative to the file that contains them.
 *
 * A total budget (files + bytes across all branches) bounds diamond
 * include graphs: the same directory reachable through many paths must
 * not multiply the work exponentially. The parser enforces its own
 * fragment budget on top of this.
 */
const fs = require('node:fs');
const path = require('node:path');
const { messagesFor } = require('./messages');

const MAX_INCLUDE_FILES = 1000;
const MAX_INCLUDE_BYTES = 20000000;

function readInclude(target, seen = new Set(), depth = 0, budget, lang) {
  const state = budget || { files: 0, bytes: 0 };
  const real = (() => { try { return fs.realpathSync(target); } catch { return target; } })();
  if (depth > 32) throw new Error(`!include: příliš hluboké vnoření u ${target}`);
  if (seen.has(real)) throw new Error(`!include: cyklický include ${target}`);
  const stat = fs.statSync(target); // throws with a clear message if missing
  if (stat.isDirectory()) {
    const fragments = [];
    const entries = fs.readdirSync(target, { withFileTypes: true })
      .filter(e => e.isDirectory()
        ? e.name !== '.git'
        : /\.dsl$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      fragments.push(...readInclude(path.join(target, entry.name),
        new Set([...seen, real]), depth + 1, state, lang));
    }
    return fragments;
  }
  if (state.files >= MAX_INCLUDE_FILES ||
      state.bytes + stat.size > MAX_INCLUDE_BYTES) {
    throw new Error(messagesFor(lang || 'cs').includeBudget(
      `${MAX_INCLUDE_FILES} files / ${MAX_INCLUDE_BYTES} bytes`));
  }
  state.files++;
  state.bytes += stat.size;
  return [{ content: fs.readFileSync(target, 'utf8'),
    baseDir: path.dirname(target), filePath: target }];
}

/** Create a parser includeResolver rooted at defaultBaseDir. */
function createIncludeResolver(defaultBaseDir, lang) {
  return (source, baseDir) => {
    if (/^https?:\/\//i.test(source)) {
      throw new Error('!include z URL není podporováno, použij lokální soubor nebo adresář');
    }
    const target = path.resolve(baseDir || defaultBaseDir || process.cwd(), source);
    return readInclude(target, new Set(), 0, undefined, lang);
  };
}

module.exports = { createIncludeResolver, readInclude };
