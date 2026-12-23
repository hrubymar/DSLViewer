'use strict';
/**
 * Filesystem !include resolver:
 * !include <file|directory> — a directory includes every .dsl file in it
 * recursively, in alphabetical order (other files such as README.md are
 * ignored; a hidden .hidden.dsl is included). An explicitly named file
 * is included whatever its extension.
 * Returns fragments with their own base directory so nested !include
 * paths resolve relative to the file that contains them.
 */
const fs = require('node:fs');
const path = require('node:path');

function readInclude(target, seen = new Set(), depth = 0) {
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
      fragments.push(...readInclude(path.join(target, entry.name), new Set([...seen, real]), depth + 1));
    }
    return fragments;
  }
  return [{ content: fs.readFileSync(target, 'utf8'), baseDir: path.dirname(target), filePath: target }];
}

/** Create a parser includeResolver rooted at defaultBaseDir. */
function createIncludeResolver(defaultBaseDir) {
  return (source, baseDir) => {
    if (/^https?:\/\//i.test(source)) {
      throw new Error('!include z URL není podporováno, použij lokální soubor nebo adresář');
    }
    const target = path.resolve(baseDir || defaultBaseDir || process.cwd(), source);
    return readInclude(target);
  };
}

module.exports = { createIncludeResolver, readInclude };
