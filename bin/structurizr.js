#!/usr/bin/env node
'use strict';
/**
 * CLI compatible in spirit with the Java Structurizr CLI commands:
 *   structurizr validate <file.dsl>
 *   structurizr inspect  <file.dsl>
 *   structurizr export   <file.dsl|file.json> -format mermaid|plantuml|dot|svg|json|dsl [-output dir]
 *   structurizr list     <file.dsl>
 *   structurizr merge    <file.dsl> <other.json> [-output file.json]
 *   structurizr push     <file.dsl> -id N -key K [-url URL] [-branch B] [-no-merge]
 *   structurizr pull     [output.json] -id N -key K [-url URL] [-branch B] [-output file.json]
 *   structurizr lock|unlock -id N -key K [-url URL] [-user U] [-agent A]
 * pull/lock/unlock do not need a local workspace file. The API uses the key
 * alone (upstream WorkspaceApiClient); a legacy -secret is accepted and ignored.
 */
const fs = require('node:fs');
const path = require('node:path');
const { inspectWorkspace } = require('../src/core/workspace');
const { FORMATS, exportStructurizrJson } = require('../src/core/exporters');
const { loadWorkspaceFile } = require('../src/core/load');
const { exportStaticSite } = require('../src/core/staticsite');
const { findComponents } = require('../src/core/components');
const { WorkspaceApi, mergeLayoutInformation } = require('../src/core/api');

function load(file) {
  return loadWorkspaceFile(file);
}

function argValue(args, ...names) {
  for (const name of names) {
    const i = args.indexOf(name);
    if (i !== -1 && args[i + 1] !== undefined) return args[i + 1];
    const prefix = `${name}=`;
    const withValue = args.find(a => a.startsWith(prefix));
    if (withValue !== undefined) return withValue.slice(prefix.length);
  }
  return null;
}

function makeApi(args) {
  if (argValue(args, '-secret', '--secret') || process.env.STRUCTURIZR_API_SECRET) {
    console.error('Poznámka: -secret / STRUCTURIZR_API_SECRET se nepoužívá, API se ověřuje pouze klíčem (-key).');
  }
  return new WorkspaceApi({
    url: argValue(args, '-url', '--url') || process.env.STRUCTURIZR_API_URL || undefined,
    workspaceId: argValue(args, '-id', '--id') || process.env.STRUCTURIZR_WORKSPACE_ID,
    apiKey: argValue(args, '-key', '--key') || process.env.STRUCTURIZR_API_KEY,
    branch: argValue(args, '-branch', '--branch') || null,
    user: argValue(args, '-user', '--user') || process.env.STRUCTURIZR_API_USER || null,
    agent: argValue(args, '-agent', '--agent') || undefined,
    mergeFromRemote: !(args.includes('-no-merge') || args.includes('--no-merge')),
  });
}

async function apiCommand(command, api, file, ws, args) {
  if (command === 'push') { await api.putWorkspace(exportStructurizrJson(ws)); console.log('Workspace nahrán.'); }
  else if (command === 'pull') {
    const remote = await api.getWorkspace();
    const output = argValue(args, '-output', '--output')
      || (file && file.toLowerCase().endsWith('.json') ? file : 'workspace.json');
    const dir = path.dirname(path.resolve(output));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(output, JSON.stringify(remote, null, 2) + '\n');
    console.log(`Workspace stažen do ${output}.`);
  }
  else if (command === 'lock') { await api.lock(); console.log('Workspace uzamčen.'); }
  else { await api.unlock(); console.log('Workspace odemčen.'); }
  return 0;
}

const HELP = [
  'Použití:',
  '  structurizr <validate|inspect|list> <soubor.dsl|soubor.json>',
  '  structurizr export <soubor.dsl|soubor.json> [-format mermaid|plantuml|dot|svg|json|dsl|staticsite] [-output adresář]',
  '  structurizr merge <soubor.dsl> <jiný.json> [-output soubor.json]',
  '  structurizr components <adresář>',
  '  structurizr push <soubor.dsl> -id N -key K [-url URL] [-branch B] [-user U] [-no-merge]',
  '  structurizr pull [výstup.json] -id N -key K [-url URL] [-branch B] [-output soubor.json]',
  '  structurizr lock|unlock -id N -key K [-url URL] [-user U] [-agent A]',
].join('\n');

async function main(argv) {
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return command ? 0 : 1;
  }
  // pull/lock/unlock act on the remote workspace only: the positional
  // argument (output file for pull) is optional and flags may come first.
  const remoteOnly = ['pull', 'lock', 'unlock'].includes(command);
  let file = null;
  let rest;
  if (argv[1] && !argv[1].startsWith('-')) {
    file = argv[1];
    rest = argv.slice(2);
  } else {
    rest = argv.slice(1);
  }
  if (!file && !remoteOnly) {
    console.error(HELP);
    return 1;
  }
  if (command === 'components') {
    const found = findComponents(file);
    for (const c of found.components) console.log(`${c.id}\t${c.name}\t${c.technology}\t${c.file}`);
    for (const r of found.relationships) console.log(`${r.source} -> ${r.destination}`);
    return 0;
  }
  if (remoteOnly) {
    return apiCommand(command, makeApi(rest), file, null, rest);
  }
  if (command === 'push') {
    const ws = load(file);
    for (const w of ws.warnings) console.error(`VAROVÁNÍ (řádek ${w.line}): ${w.message}`);
    return apiCommand(command, makeApi(rest), file, ws, rest);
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
    return violations.length ? 1 : 0;
  }
  if (command === 'list') {
    for (const e of ws.model.elements) console.log(`${e.id}\t${e.type}\t${e.name}`);
    console.log('-- pohledy --');
    for (const v of ws.views) console.log(`${v.key}\t${v.type}\t${v.title}`);
    return 0;
  }
  if (command === 'merge') {
    // Merge layout (x/y, relationship routing, view settings, animations)
    // from a Structurizr JSON into this workspace export.
    let otherFile = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '-output' || rest[i] === '--output') { i++; continue; }
      if (/^--?output=/.test(rest[i])) continue;
      if (!rest[i].startsWith('-')) { otherFile = rest[i]; break; }
    }
    if (!otherFile) { console.error('merge: chybí soubor JSON, ze kterého se má layout převzít'); return 1; }
    const other = JSON.parse(fs.readFileSync(otherFile, 'utf8'));
    const json = exportStructurizrJson(ws);
    const stats = mergeLayoutInformation(json, other);
    const output = argValue(rest, '-output', '--output') || 'workspace-merged.json';
    fs.writeFileSync(output, JSON.stringify(json, null, 2) + '\n');
    console.log(`${output}: sloučeno ${stats.elements} pozic, ${stats.relationships} vztahů, ` +
      `${stats.animations} kroků animace (${stats.views} pohledů)`);
    return 0;
  }
  if (command === 'export') {
    const formatName = (argValue(rest, '-format', '--format') || 'mermaid').toLowerCase();
    if (formatName === 'staticsite' || formatName === 'static-site') {
      const outputDir = argValue(rest, '-output', '--output') || 'static-site';
      for (const f of await exportStaticSite(ws, outputDir)) console.log(path.join(outputDir, f));
      return 0;
    }
    const format = FORMATS[formatName];
    if (!format) { console.error(`Neznámý formát: ${formatName}`); return 1; }
    const outputDir = argValue(rest, '-output', '--output');
    const base = path.basename(file).replace(/\.(dsl|json)$/i, '');
    const outputs = [];
    const usedNames = new Set();
    const uniqueName = (name) => {
      // distinct view keys can sanitize to the same filename (a/b vs
      // a_b, case-only differences, truncation); never overwrite
      let candidate = name;
      if (candidate.length > 180) {
        const dot = candidate.lastIndexOf('.');
        candidate = candidate.slice(0, 180 - (candidate.length - dot)) +
          candidate.slice(dot);
      }
      if (!usedNames.has(candidate.toLowerCase())) {
        usedNames.add(candidate.toLowerCase());
        return candidate;
      }
      const dot = candidate.lastIndexOf('.');
      const stem = dot === -1 ? candidate : candidate.slice(0, dot);
      const ext = dot === -1 ? '' : candidate.slice(dot);
      let n = 2;
      while (usedNames.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
      candidate = `${stem}-${n}${ext}`;
      usedNames.add(candidate.toLowerCase());
      return candidate;
    };
    if (format.perView) {
      for (const v of ws.views) {
        const viewPart = String(v.key).replace(/[^A-Za-z0-9._-]/g, '_');
        outputs.push({ name: uniqueName(`${base}-${viewPart}.${format.ext}`),
          content: await format.fn(ws, v) });
      }
    } else {
      outputs.push({ name: uniqueName(`${base}.${format.ext}`),
        content: await format.fn(ws) });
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
