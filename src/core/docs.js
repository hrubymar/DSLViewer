'use strict';
/**
 * Documentation and ADR import, matching the Java
 * DefaultDocumentationImporter behaviour: non-recursive by default
 * (RecursiveDefaultDocumentationImporter recurses), Markdown and
 * AsciiDoc files become ordered documentation sections, numbered ADR
 * files become decisions with status.
 */
const fs = require('node:fs');
const path = require('node:path');

const DOC_EXTENSIONS = /\.(md|markdown|adoc|asciidoc)$/i;

function isAsciiDoc(filePath) {
  return /\.(adoc|asciidoc)$/i.test(filePath);
}

function documentationFiles(target, recursive) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return [target];
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) walk(full);
      } else if (DOC_EXTENSIONS.test(entry.name)) files.push(full);
    }
  };
  walk(target);
  return files;
}

function markdownFiles(target) {
  return documentationFiles(target, true).filter(f => !isAsciiDoc(f));
}

function stripBom(content) {
  return String(content).replace(/^\uFEFF/, '');
}

/** Content lines outside fenced code blocks (``` / ~~~ / AsciiDoc ----),
 *  so a "# comment" inside a code sample is not taken as the title. */
function linesOutsideCode(content) {
  const out = [];
  let fence = null;
  for (const line of stripBom(content).split(/\r?\n/)) {
    const m = line.match(/^\s*(```+|~~~+|----\s*$)/);
    if (m) {
      const marker = m[1].slice(0, 3);
      if (!fence) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out;
}

function titleOf(content, filePath) {
  const pattern = isAsciiDoc(filePath) ? /^=\s+(.+)$/ : /^#\s+(.+)$/;
  for (const line of linesOutsideCode(content)) {
    const heading = line.match(pattern);
    if (heading) return heading[1].trim();
  }
  return path.basename(filePath)
    .replace(DOC_EXTENSIONS, '').replace(/^\d+[-_ ]*/, '').replace(/[-_]/g, ' ');
}

function orderOf(filePath, fallback) {
  const match = path.basename(filePath).match(/^(\d+)/);
  return match ? Number(match[1]) : fallback;
}

/**
 * Exclude patterns: exact file name, a simple glob (* and ?), or a
 * regex that fully matches the file name (upstream). Regexes are
 * screened for catastrophic-backtracking shapes (nested quantifiers,
 * quantified alternations, backreferences, lookarounds, adjacent
 * ".*" wildcards): a dangerous pattern is rejected with a clear error
 * instead of hanging the import (ReDoS via e.g. "(a+)+$").
 */
function assertSafeRegex(pattern) {
  const fail = () => {
    throw new Error(
      `Nebezpečný exclude vzor '${pattern}': hrozí katastrofické ` +
      'backtracking (ReDoS); použijte přesný název souboru nebo glob (*, ?)');
  };
  if (pattern.length > 200) fail();
  if (/\\[1-9]|\(\?[=!<]/.test(pattern)) fail(); // backreference / lookaround
  if (/(\.\*|\.\+)(\.\*|\.\+)/.test(pattern)) fail(); // .*.* style
  // quantified group whose body itself contains a quantifier or an
  // alternation: (a+)+, (a|aa)*, (.*)+ ...
  const groupRe = /\((?:\?:)?([^()]*(?:\([^()]*\)[^()]*)*)\)\s*(?:[+*]|\{\d+,?\d*\})/g;
  let m;
  while ((m = groupRe.exec(pattern)) !== null) {
    if (/[+*]|\{\d+,?\d*\}|\|/.test(m[1])) fail();
  }
  // quantifier applied to a quantified atom: a++, a+*, a{2,}+
  if (/[+*]\s*(?:[+*]|\{\d+,?\d*\})/.test(pattern.replace(/\+\?|\*\?|\?\?/g, ''))) fail();
}

function globMatches(pattern, name) {
  // iterative glob match (* = any run, ? = one char), case-insensitive;
  // no regex, so no backtracking blow-up
  const p = pattern.toLowerCase();
  const n = name.toLowerCase();
  let pi = 0; let ni = 0; let star = -1; let retry = 0;
  while (ni < n.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === n[ni])) { pi++; ni++; }
    else if (pi < p.length && p[pi] === '*') { star = pi++; retry = ni; }
    else if (star !== -1) { pi = star + 1; ni = ++retry; }
    else return false;
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

function excluded(filePath, excludes) {
  const name = path.basename(filePath);
  return (excludes || []).some(rawPattern => {
    const pattern = String(rawPattern);
    if (pattern === name) return true;
    if (globMatches(pattern, name)) return true;
    // upstream regex semantics for patterns that use regex syntax
    if (/[()\[\]{}+^$|\\]/.test(pattern)) {
      assertSafeRegex(pattern);
      try {
        return new RegExp(`^(?:${pattern})$`).test(name);
      } catch { return false; }
    }
    return false;
  });
}

/** !docs <path> [type]: sections from Markdown/AsciiDoc files. */
function importDocumentation(target, excludes, type) {
  const recursive = /recursive/i.test(String(type || ''));
  const sections = documentationFiles(target, recursive)
    .filter(f => !excluded(f, excludes))
    .map((filePath, index) => {
      const content = stripBom(fs.readFileSync(filePath, 'utf8'));
      return {
        order: orderOf(filePath, index + 1),
        title: titleOf(content, filePath),
        format: isAsciiDoc(filePath) ? 'AsciiDoc' : 'Markdown',
        content,
      };
    });
  sections.sort((a, b) => a.order - b.order);
  return { sections, images: [] };
}

/** Decision date: explicit Date field/section wins over the first ISO
 *  date mentioned in prose; impossible dates are ignored. */
function decisionDate(content) {
  const text = linesOutsideCode(content).join('\n');
  const valid = (value) => {
    const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 &&
      d.getUTCDate() === +m[3] ? value : null;
  };
  const explicit =
    text.match(/^date:\s*"?([0-9]{4}-[0-9]{2}-[0-9]{2})"?/im) ||
    text.match(/\*\*Date\*\*[: ]+([0-9]{4}-[0-9]{2}-[0-9]{2})/i) ||
    text.match(/^#{1,3}\s*Date\s*\n+\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/im) ||
    text.match(/^={1,3}\s*Date\s*\n+\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/im);
  if (explicit && valid(explicit[1])) return explicit[1];
  for (const m of text.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)) {
    if (valid(m[1])) return m[1];
  }
  return null;
}

/** !decisions <path> [adrtools|madr|log4brains]: ADR files. */
function importDecisions(target, type, excludes) {
  const decisions = documentationFiles(target, true)
    .filter(f => !excluded(f, excludes))
    .filter(f => /^\d+/.test(path.basename(f)) || /adr/i.test(path.basename(f)))
    .map((filePath, index) => {
      const content = stripBom(fs.readFileSync(filePath, 'utf8'));
      // keep the whole status line, e.g. "Superseded by ADR-0002"
      const statusMatch = content.match(/^#{1,3}\s*Status\s*\n+\s*([^\n\r]+)/im) ||
        content.match(/^={1,3}\s*Status\s*\n+\s*([^\n\r]+)/im) ||
        content.match(/\*\*Status\*\*[: ]+([^\n\r]+)/i) ||
        content.match(/^status:\s*"?([^"\n\r]+)"?/im);
      const date = decisionDate(content);
      return {
        id: String(orderOf(filePath, index + 1)),
        order: orderOf(filePath, index + 1),
        title: titleOf(content, filePath).replace(/^\d+[.)]\s*/, ''),
        status: statusMatch ? statusMatch[1].trim() : 'Proposed',
        date,
        format: isAsciiDoc(filePath) ? 'AsciiDoc' : 'Markdown',
        content,
      };
    });
  decisions.sort((a, b) => a.order - b.order);
  return decisions;
}

module.exports = { importDocumentation, importDecisions, markdownFiles, documentationFiles };
