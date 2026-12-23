'use strict';
/**
 * Shared workspace loading for the app, CLI and folder scan:
 * .dsl via the parser (with !include + local workspace extends),
 * .json via the Structurizr JSON importer.
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseDsl } = require('./parser');
const { createIncludeResolver } = require('./include');
const { fromStructurizrJson, isStructurizrJson } = require('./json');
const { importDocumentation, importDecisions } = require('./docs');
const { findComponents } = require('./components');

function parseWorkspaceSource(source, filePath) {
  if (source.charCodeAt(0) === 0xFEFF) source = source.slice(1);
  const baseDir = filePath ? path.dirname(path.resolve(filePath)) : process.cwd();
  const looksJson = (filePath && filePath.toLowerCase().endsWith('.json')) ||
    source.trimStart().startsWith('{');
  if (looksJson && isStructurizrJson(source)) {
    return fromStructurizrJson(JSON.parse(source));
  }
  return parseDsl(source, {
    includeResolver: createIncludeResolver(baseDir),
    docsResolver: (kind, src, type, includeBaseDir, excludes) => {
      const target = path.resolve(includeBaseDir || baseDir, src);
      return kind === 'docs' ? importDocumentation(target, excludes, type) : importDecisions(target, type, excludes);
    },
    componentsResolver: (src, includeBaseDir) =>
      findComponents(path.resolve(includeBaseDir || baseDir, src)),
    extendsResolver: (src, includeBaseDir) => {
      if (/^https?:\/\//i.test(src)) {
        throw new Error('extends z URL není podporováno, použij lokální soubor');
      }
      const target = path.resolve(includeBaseDir || baseDir, src);
      return loadWorkspaceFile(target);
    },
  });
}

function loadWorkspaceFile(filePath) {
  return parseWorkspaceSource(fs.readFileSync(filePath, 'utf8'), filePath);
}

module.exports = { parseWorkspaceSource, loadWorkspaceFile };
