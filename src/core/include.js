'use strict';
/**
 * Filesystem !include resolver, matching the Java reference:
 * !include <file|directory> — a directory includes every file in it
 * recursively, in alphabetical order, skipping hidden files.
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
      .filter(e => !e.name.startsWith('.'))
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
