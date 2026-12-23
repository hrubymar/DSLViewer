#!/usr/bin/env node
'use strict';
/**
 * CLI compatible in spirit with the Java Structurizr CLI commands:
 *   structurizr validate <file.dsl>
 *   structurizr inspect  <file.dsl>
 *   structurizr export   <file.dsl> -format mermaid|plantuml|dot|svg|json|dsl [-output dir]
 *   structurizr list     <file.dsl>
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseDsl } = require('../src/core/parser');
const { inspectWorkspace } = require('../src/core/workspace');
const { FORMATS } = require('../src/core/exporters');
const { createIncludeResolver } = require('../src/core/include');

function load(file) {
  const source = fs.readFileSync(file, 'utf8');
  const baseDir = path.dirname(path.resolve(file));
  return parseDsl(source, { includeResolver: createIncludeResolver(baseDir) });
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : null;
}

function main(argv) {
  const [command, file, ...rest] = argv;
  if (!command || !file || command === 'help' || command === '--help') {
    console.log('Použití: structurizr <validate|inspect|export|list> <soubor.dsl> [-format mermaid|plantuml|dot|svg|json|dsl] [-output adresář]');
    return command ? 0 : 1;
  }
  const ws = load(file);
  for (const w of ws.warnings) console.error(`VAROVÁNÍ (řádek ${w.line}): ${w.message}`);

  if (command === 'validate') {
    const errors = inspectWorkspace(ws).filter(v => v.severity === 'error');
    console.log(`Workspace "${ws.name}": ${ws.model.elements.length} prvků, ` +
      `${ws.model.relationships.length} vztahů, ${ws.views.length} pohledů.`);
    if (errors.length) {
      errors.forEach(e => console.error(`CHYBA: ${e.message}`));
      return 1;
    }
    console.log('OK');
    return 0;
  }
  if (command === 'inspect') {
    const violations = inspectWorkspace(ws);
    if (!violations.length) console.log('Žádné nálezy.');
    for (const v of violations) console.log(`[${v.severity}] ${v.message}`);
    return violations.some(v => v.severity === 'error') ? 1 : 0;
  }
  if (command === 'list') {
    for (const e of ws.model.elements) console.log(`${e.id}\t${e.type}\t${e.name}`);
    console.log('-- pohledy --');
    for (const v of ws.views) console.log(`${v.key}\t${v.type}\t${v.title}`);
    return 0;
  }
  if (command === 'export') {
    const formatName = (argValue(rest, '-format') || argValue(rest, '--format') || 'mermaid').toLowerCase();
    const format = FORMATS[formatName];
    if (!format) { console.error(`Neznámý formát: ${formatName}`); return 1; }
    const outputDir = argValue(rest, '-output') || argValue(rest, '--output');
    const base = path.basename(file).replace(/\.dsl$/i, '');
    const outputs = format.perView
      ? ws.views.map(v => ({ name: `${base}-${v.key}.${format.ext}`, content: format.fn(ws, v) }))
      : [{ name: `${base}.${format.ext}`, content: format.fn(ws) }];
    for (const out of outputs) {
      if (outputDir) {
        fs.mkdirSync(outputDir, { recursive: true });
        const target = path.join(outputDir, out.name);
        fs.writeFileSync(target, out.content);
        console.log(target);
      } else {
        console.log(`--- ${out.name} ---`);
        console.log(out.content);
      }
    }
    return 0;
  }
  console.error(`Neznámý příkaz: ${command}`);
  return 1;
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))); }
  catch (e) { console.error(`CHYBA: ${e.message}`); process.exit(1); }
}
module.exports = { main, load };
