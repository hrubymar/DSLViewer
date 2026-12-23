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

function titleOf(content, filePath) {
  const heading = isAsciiDoc(filePath)
    ? content.match(/^=\s+(.+)$/m)
    : content.match(/^#\s+(.+)$/m);
  if (heading) return heading[1].trim();
  return path.basename(filePath)
    .replace(DOC_EXTENSIONS, '').replace(/^\d+[-_ ]*/, '').replace(/[-_]/g, ' ');
}

function orderOf(filePath, fallback) {
  const match = path.basename(filePath).match(/^(\d+)/);
  return match ? Number(match[1]) : fallback;
}

/**
 * Exclude patterns: exact file name, a regex that fully matches the
 * file name (upstream), or a simple glob as a fallback.
 */
function excluded(filePath, excludes) {
  const name = path.basename(filePath);
  return (excludes || []).some(pattern => {
    if (pattern === name) return true;
    try {
      if (new RegExp(`^(?:${pattern})$`).test(name)) return true;
    } catch { /* not a valid regex: fall through to glob */ }
    const glob = new RegExp('^' + pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
    return glob.test(name);
  });
}

/** !docs <path> [type]: sections from Markdown/AsciiDoc files. */
function importDocumentation(target, excludes, type) {
  const recursive = /recursive/i.test(String(type || ''));
  const sections = documentationFiles(target, recursive)
    .filter(f => !excluded(f, excludes))
    .map((filePath, index) => {
      const content = fs.readFileSync(filePath, 'utf8');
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

/** !decisions <path> [adrtools|madr|log4brains]: ADR files. */
function importDecisions(target, type, excludes) {
  const decisions = documentationFiles(target, true)
    .filter(f => !excluded(f, excludes))
    .filter(f => /^\d+/.test(path.basename(f)) || /adr/i.test(path.basename(f)))
    .map((filePath, index) => {
      const content = fs.readFileSync(filePath, 'utf8');
      // keep the whole status line, e.g. "Superseded by ADR-0002"
      const statusMatch = content.match(/^#{1,3}\s*Status\s*\n+\s*([^\n\r]+)/im) ||
        content.match(/^={1,3}\s*Status\s*\n+\s*([^\n\r]+)/im) ||
        content.match(/\*\*Status\*\*[: ]+([^\n\r]+)/i) ||
        content.match(/^status:\s*"?([^"\n\r]+)"?/im);
      const dateMatch = content.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      return {
        id: String(orderOf(filePath, index + 1)),
        order: orderOf(filePath, index + 1),
        title: titleOf(content, filePath).replace(/^\d+[.)]\s*/, ''),
        status: statusMatch ? statusMatch[1].trim() : 'Proposed',
        date: dateMatch ? dateMatch[1] : null,
        format: isAsciiDoc(filePath) ? 'AsciiDoc' : 'Markdown',
        content,
      };
    });
  decisions.sort((a, b) => a.order - b.order);
  return decisions;
}

module.exports = { importDocumentation, importDecisions, markdownFiles, documentationFiles };
