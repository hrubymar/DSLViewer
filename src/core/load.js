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

// Files currently being loaded, to bound cyclic workspace extends
// (a extends b, b extends a) instead of recursing until stack overflow.
const loadingStack = [];

function parseWorkspaceSource(source, filePath, options = {}) {
  if (typeof source !== 'string') {
    throw new Error('Workspace zdroj musí být text');
  }
  if (source.charCodeAt(0) === 0xFEFF) source = source.slice(1);
  if (!source.trim()) {
    throw new Error(`Prázdný soubor${filePath ? ` ${filePath}` : ''}: ` +
      'očekává se Structurizr DSL nebo JSON workspace');
  }
  const baseDir = filePath ? path.dirname(path.resolve(filePath)) : process.cwd();
  const isDslFile = filePath && filePath.toLowerCase().endsWith('.dsl');
  if (isDslFile && source.trimStart().startsWith('{')) {
    throw new Error(`Soubor ${filePath} má příponu .dsl, ale obsahuje JSON; ` +
      'přejmenujte ho na .json, nebo vložte DSL');
  }
  const looksJson = (filePath && filePath.toLowerCase().endsWith('.json')) ||
    source.trimStart().startsWith('{');
  if (looksJson) {
    // A .json file (or JSON-looking source) must never fall through to
    // the DSL parser: report invalid / non-Structurizr JSON clearly.
    let json;
    try {
      json = JSON.parse(source);
    } catch (e) {
      throw new Error(`Neplatný JSON${filePath ? ` v ${filePath}` : ''}: ${e.message}`);
    }
    if (!isStructurizrJson(source)) {
      throw new Error(`JSON${filePath ? ` v ${filePath}` : ''} není Structurizr workspace (chybí model/views)`);
    }
    return fromStructurizrJson(json);
  }
  return parseDsl(source, {
    lang: options.lang,
    filePath: filePath ? path.resolve(filePath) : undefined,
    includeResolver: createIncludeResolver(baseDir, options.lang),
    docsResolver: (kind, src, type, includeBaseDir, excludes) => {
      const target = path.resolve(includeBaseDir || baseDir, src);
      return kind === 'docs' ? importDocumentation(target, excludes, type) : importDecisions(target, type, excludes);
    },
    componentsResolver: (src, includeBaseDir) => {
      return findComponents(path.resolve(includeBaseDir || baseDir, src));
    },
    extendsResolver: (src, includeBaseDir) => {
      if (/^https?:\/\//i.test(src)) {
        throw new Error('extends z URL není podporováno, použij lokální soubor');
      }
      const target = path.resolve(includeBaseDir || baseDir, src);
      return loadWorkspaceFile(target, options);
    },
  });
}

function loadWorkspaceFile(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch { /* read below reports it */ }
  if (loadingStack.includes(real)) {
    throw new Error(
      `workspace extends: cyklický extends (${[...loadingStack, real].join(' -> ')})`);
  }
  if (loadingStack.length >= 32) {
    throw new Error('workspace extends: příliš hluboké vnoření extends');
  }
  loadingStack.push(real);
  try {
    return parseWorkspaceSource(fs.readFileSync(filePath, 'utf8'), filePath, options);
  } finally {
    loadingStack.pop();
  }
}

module.exports = { parseWorkspaceSource, loadWorkspaceFile };
