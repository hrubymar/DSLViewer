#!/usr/bin/env node
'use strict';
/**
 * Parity audit against the upstream structurizr/structurizr checkout.
 * Usage: node tools/parity.js [path-to-upstream-checkout]
 * Compares, without needing a JVM:
 *  1. every upstream DSL test fixture: parses, elements/relationships/views,
 *     warning categories (unsupported constructs surface as warnings);
 *  2. golden DSL<->JSON pairs from structurizr-export tests: element names,
 *     view keys and counts of our model vs the upstream-produced JSON;
 *  3. upstream JSON workspaces: import + round-trip counts.
 */
const fs = require('node:fs');
const path = require('node:path');
const { loadWorkspaceFile } = require('../src/core/load');
const { fromStructurizrJson } = require('../src/core/json');
const { exportStructurizrJson } = require('../src/core/exporters');

const upstream = process.argv[2] ||
  path.join(__dirname, '..', '..', 'structurizr-analysis', 'structurizr');

// any fixture that throws, a missing upstream checkout, or a JSON
// round-trip mismatch makes the audit fail (nonzero exit)
let failures = 0;
if (!fs.existsSync(upstream)) {
  console.error(`CHYBA: upstream checkout neexistuje: ${upstream}`);
  process.exit(1);
}

function walk(dir, ext, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, ext, out);
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

// 1. DSL fixtures
const dslRoot = path.join(upstream, 'structurizr-dsl/src/test/resources/dsl');
const fixtures = walk(dslRoot, '.dsl');
const warnings = new Map();
let parsed = 0, withElements = 0, withViews = 0, clean = 0;
const emptyFiles = [];
for (const file of fixtures) {
  try {
    const ws = loadWorkspaceFile(file);
    parsed++;
    if (ws.model.elements.length) withElements++;
    if (ws.views.length) withViews++;
    if (!ws.warnings.length) clean++;
    if (!ws.model.elements.length && !ws.views.length) {
      emptyFiles.push(path.relative(dslRoot, file));
    }
    for (const w of ws.warnings) {
      const key = w.message.replace(/'[^']*'/g, "'…'").replace(/:.*$/, '').slice(0, 80);
      warnings.set(key, (warnings.get(key) || 0) + 1);
    }
  } catch (e) {
    failures++;
    console.log(`CHYBA ${path.relative(dslRoot, file)}: ${e.message}`);
  }
}
console.log(`## DSL fixture (${fixtures.length})`);
console.log(`parsováno bez pádu: ${parsed}, s prvky: ${withElements}, s pohledy: ${withViews}, bez varování: ${clean}`);
console.log(`prázdný výsledek (${emptyFiles.length}): ${emptyFiles.join(', ')}`);
console.log('kategorie varování:');
[...warnings.entries()].sort((a, b) => b[1] - a[1])
  .forEach(([k, v]) => console.log(`  ${v}× ${k}`));

// 2. golden DSL<->JSON pairs
console.log('\n## Golden páry DSL/JSON (structurizr-export)');
const exportRoot = path.join(upstream, 'structurizr-export/src/test/resources');
for (const dslFile of walk(exportRoot, '.dsl')) {
  const jsonFile = dslFile.replace(/\.dsl$/, '.json');
  if (!fs.existsSync(jsonFile)) continue;
  try {
  const ours = loadWorkspaceFile(dslFile);
  const golden = fromStructurizrJson(JSON.parse(fs.readFileSync(jsonFile, 'utf8')));
  const ourNames = new Set(ours.model.elements.map(e => e.name));
  const goldenNames = new Set(golden.model.elements.map(e => e.name));
  const missing = [...goldenNames].filter(n => !ourNames.has(n));
  const extra = [...ourNames].filter(n => !goldenNames.has(n));
  const ourViews = new Set(ours.views.map(v => v.key));
  const goldenViews = new Set(golden.views.map(v => v.key));
  console.log(`${path.basename(dslFile)}: prvky my=${ours.model.elements.length} originál=${golden.model.elements.length}` +
    ` vztahy my=${ours.model.relationships.length} originál=${golden.model.relationships.length}` +
    ` pohledy my=${ours.views.length} originál=${golden.views.length}`);
  if (missing.length) console.log(`  chybí prvky: ${missing.join(', ')}`);
  if (extra.length) console.log(`  navíc prvky: ${extra.join(', ')}`);
  const missingViews = [...goldenViews].filter(k => !ourViews.has(k));
  if (missingViews.length) console.log(`  chybí pohledy: ${missingViews.join(', ')}`);
  } catch (e) {
    failures++;
    console.log(`${path.basename(dslFile)}: CHYBA ${e.message}`);
  }
}

// 3. JSON import + round-trip on upstream workspaces
console.log('\n## JSON import + round-trip');
const jsonFiles = [
  ...walk(path.join(upstream, 'structurizr-export/src/test/resources'), '.json'),
  ...walk(path.join(upstream, 'structurizr-client/src/test/resources/backwardsCompatibility'), '.json'),
];
for (const file of jsonFiles) {
  try {
    const ws = fromStructurizrJson(JSON.parse(fs.readFileSync(file, 'utf8')));
    const back = fromStructurizrJson(exportStructurizrJson(ws));
    const same = back.model.elements.length === ws.model.elements.length &&
      back.model.relationships.length === ws.model.relationships.length &&
      back.views.length === ws.views.length;
    if (!same) failures++;
    console.log(`${path.basename(file)}: ${ws.model.elements.length} prvků, ` +
      `${ws.model.relationships.length} vztahů, ${ws.views.length} pohledů, round-trip ${same ? 'OK' : 'ROZDÍL'}`);
  } catch (e) {
    failures++;
    console.log(`${path.basename(file)}: CHYBA ${e.message}`);
  }
}
if (!fixtures.length && !jsonFiles.length) {
  console.error('CHYBA: žádné fixture nenalezeny');
  failures++;
}
console.log(`\n## Výsledek: ${failures ? `${failures} selhání` : 'bez selhání'}`);
process.exitCode = failures ? 1 : 0;
