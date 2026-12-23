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
const { inspectWorkspace } = require('../src/core/workspace');
const { FORMATS } = require('../src/core/exporters');
const { loadWorkspaceFile } = require('../src/core/load');
const { exportStaticSite } = require('../src/core/staticsite');
const { findComponents } = require('../src/core/components');
const { WorkspaceApi } = require('../src/core/api');
const { toStructurizrJson } = require('../src/core/workspace');

function load(file) {
  return loadWorkspaceFile(file);
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : null;
}

async function apiCommand(command, api, file, ws) {
  if (command === 'push') { await api.putWorkspace(toStructurizrJson(ws)); console.log('Workspace nahrán.'); }
  else if (command === 'pull') {
    const remote = await api.getWorkspace();
    const output = file.endsWith('.json') ? file : 'workspace.json';
    fs.writeFileSync(output, JSON.stringify(remote, null, 2) + '\n');
    console.log(`Workspace stažen do ${output}.`);
  }
  else if (command === 'lock') { await api.lock(); console.log('Workspace uzamčen.'); }
  else { await api.unlock(); console.log('Workspace odemčen.'); }
  return 0;
}

async function main(argv) {
  const [command, file, ...rest] = argv;
  if (!command || !file || command === 'help' || command === '--help') {
    console.log('Použití: structurizr <validate|inspect|export|list|merge|push|pull|lock|unlock|components> <soubor.dsl|adresář> [-format …|staticsite] [-output adresář] [-id N -key K -secret S -url URL -branch B]');
    return command ? 0 : 1;
  }
  if (command === 'components') {
    const found = findComponents(file);
    for (const c of found.components) console.log(`${c.id}\t${c.name}\t${c.technology}\t${c.file}`);
    for (const r of found.relationships) console.log(`${r.source} -> ${r.destination}`);
    return 0;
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
  if (['push', 'pull', 'lock', 'unlock'].includes(command)) {
    const api = new WorkspaceApi({
      url: argValue(rest, '-url') || process.env.STRUCTURIZR_API_URL || undefined,
      workspaceId: argValue(rest, '-id') || process.env.STRUCTURIZR_WORKSPACE_ID,
      apiKey: argValue(rest, '-key') || process.env.STRUCTURIZR_API_KEY,
      apiSecret: argValue(rest, '-secret') || process.env.STRUCTURIZR_API_SECRET,
      branch: argValue(rest, '-branch') || null,
    });
    return apiCommand(command, api, file, ws);
  }
  if (command === 'merge') {
    // Merge layout (x/y) from a Structurizr JSON into this workspace export.
    const other = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
    const json = toStructurizrJson(ws);
    const positions = new Map();
    for (const section of Object.values(other.views || {})) {
      if (!Array.isArray(section)) continue;
      for (const view of section) for (const el of view.elements || []) {
        if (el.x !== undefined) positions.set(`${view.key}:${el.id}`, { x: el.x, y: el.y });
      }
    }
    let merged = 0;
    for (const section of Object.values(json.views || {})) {
      if (!Array.isArray(section)) continue;
      for (const view of section) for (const el of view.elements || []) {
        const pos = positions.get(`${view.key}:${el.id}`);
        if (pos) { el.x = pos.x; el.y = pos.y; merged++; }
      }
    }
    const output = argValue(rest, '-output') || 'workspace-merged.json';
    fs.writeFileSync(output, JSON.stringify(json, null, 2) + '\n');
    console.log(`${output}: sloučeno ${merged} pozic`);
    return 0;
  }
  if (command === 'export') {
    const formatName = (argValue(rest, '-format') || argValue(rest, '--format') || 'mermaid').toLowerCase();
    if (formatName === 'staticsite' || formatName === 'static-site') {
      const outputDir = argValue(rest, '-output') || argValue(rest, '--output') || 'static-site';
      for (const f of await exportStaticSite(ws, outputDir)) console.log(path.join(outputDir, f));
      return 0;
    }
    const format = FORMATS[formatName];
    if (!format) { console.error(`Neznámý formát: ${formatName}`); return 1; }
    const outputDir = argValue(rest, '-output') || argValue(rest, '--output');
    const base = path.basename(file).replace(/\.dsl$/i, '');
    const outputs = [];
    if (format.perView) {
      for (const v of ws.views) {
        outputs.push({ name: `${base}-${v.key}.${format.ext}`, content: await format.fn(ws, v) });
      }
    } else {
      outputs.push({ name: `${base}.${format.ext}`, content: await format.fn(ws) });
    }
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
  Promise.resolve(main(process.argv.slice(2)))
    .then(code => process.exit(code))
    .catch(e => { console.error(`CHYBA: ${e.message}`); process.exit(1); });
}
module.exports = { main, load };
