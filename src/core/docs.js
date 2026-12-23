'use strict';
/**
 * Documentation and ADR import (phase 4), matching the Java
 * DefaultDocumentationImporter / AdrToolsDecisionImporter behaviour:
 * a directory of Markdown files becomes ordered documentation sections,
 * numbered ADR files become decisions with status.
 */
const fs = require('node:fs');
const path = require('node:path');

function markdownFiles(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return [target];
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.md$/i.test(entry.name)) files.push(full);
    }
  };
  walk(target);
  return files;
}

function titleOf(content, filePath) {
  const heading = content.match(/^#\s+(.+)$/m);
  if (heading) return heading[1].trim();
  return path.basename(filePath).replace(/\.md$/i, '').replace(/^\d+[-_ ]*/, '').replace(/[-_]/g, ' ');
}

function orderOf(filePath, fallback) {
  const match = path.basename(filePath).match(/^(\d+)/);
  return match ? Number(match[1]) : fallback;
}

/** !docs <path>: sections from Markdown files. */
function excluded(filePath, excludes) {
  const name = path.basename(filePath);
  return (excludes || []).some(pattern => {
    const regex = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
    return regex.test(name);
  });
}

function importDocumentation(target, excludes) {
  const sections = markdownFiles(target).filter(f => !excluded(f, excludes)).map((filePath, index) => {
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      order: orderOf(filePath, index + 1),
      title: titleOf(content, filePath),
      format: 'Markdown',
      content,
    };
  });
  sections.sort((a, b) => a.order - b.order);
  return { sections, images: [] };
}

/** !decisions <path> [adrtools|madr|log4brains]: ADR Markdown files. */
function importDecisions(target, type, excludes) {
  const decisions = markdownFiles(target).filter(f => !excluded(f, excludes))
    .filter(f => /^\d+/.test(path.basename(f)) || /adr/i.test(path.basename(f)))
    .map((filePath, index) => {
      const content = fs.readFileSync(filePath, 'utf8');
      const statusMatch = content.match(/^#{1,3}\s*Status\s*\n+\s*([A-Za-z][\w ]*)/im) ||
        content.match(/\*\*Status\*\*[: ]+([A-Za-z][\w ]*)/i) ||
        content.match(/^status:\s*"?([\w ]+)"?/im);
      const dateMatch = content.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      return {
        id: String(orderOf(filePath, index + 1)),
        order: orderOf(filePath, index + 1),
        title: titleOf(content, filePath).replace(/^\d+[.)]\s*/, ''),
        status: statusMatch ? statusMatch[1].trim() : 'Proposed',
        date: dateMatch ? dateMatch[1] : null,
        format: 'Markdown',
        content,
      };
    });
  decisions.sort((a, b) => a.order - b.order);
  return decisions;
}

module.exports = { importDocumentation, importDecisions, markdownFiles };
