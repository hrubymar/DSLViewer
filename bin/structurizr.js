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
 *
 * Argument parsing is strict: unknown flags, missing flag values and
 * unexpected positional arguments are errors (nonzero exit), `--`
 * separates flags from positional arguments, and an output path that
 * resolves to the input file (including via symlink) is refused.
 */
const fs = require('node:fs');
const path = require('node:path');
const { inspectWorkspace } = require('../src/core/workspace');
const { FORMATS, exportStructurizrJson } = require('../src/core/exporters');
const { loadWorkspaceFile } = require('../src/core/load');
const { exportStaticSite } = require('../src/core/staticsite');
const { findComponents } = require('../src/core/components');
const { WorkspaceApi, mergeLayoutInformation } = require('../src/core/api');
const { stripControls } = require('../src/core/text');

function load(file) {
  return loadWorkspaceFile(file);
}

/** Terminal-safe single-line text: no ESC/control sequences, no tabs or
 *  newlines that would break TSV output or spoof extra rows. */
function term(value) {
  return stripControls(value ?? '').replace(/[\t\r\n]+/g, ' ');
}

class UsageError extends Error {}

const API_VALUE_FLAGS = ['id', 'key', 'secret', 'url', 'branch', 'user', 'agent'];
const COMMAND_SPECS = {
  validate: { positional: ['file'], valueFlags: [], boolFlags: [] },
  inspect: { positional: ['file'], valueFlags: [], boolFlags: [] },
  list: { positional: ['file'], valueFlags: [], boolFlags: [] },
  components: { positional: ['directory'], valueFlags: [], boolFlags: [] },
  export: {
    positional: ['file'], valueFlags: ['format', 'output'],
    boolFlags: ['force'],
  },
  merge: {
    positional: ['file', 'other'], valueFlags: ['output'],
    boolFlags: ['force'],
  },
  push: {
    positional: ['file'], valueFlags: API_VALUE_FLAGS,
    boolFlags: ['no-merge'],
  },
  pull: {
    positional: ['output?'],
    valueFlags: [...API_VALUE_FLAGS, 'output'], boolFlags: ['force'],
  },
  lock: { positional: [], valueFlags: API_VALUE_FLAGS, boolFlags: [] },
  unlock: { positional: [], valueFlags: API_VALUE_FLAGS, boolFlags: [] },
};

/**
 * Parse argv after the command. Flags: -name value, --name value,
 * -name=value, --name=value; boolean flags take no value. `--` ends
 * flag parsing. Anything unknown/missing/extra is a UsageError.
 */
function parseArgs(command, args) {
  const spec = COMMAND_SPECS[command];
  const values = {};
  const bools = new Set();
  const positional = [];
  let flagsDone = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!flagsDone && arg === '--') { flagsDone = true; continue; }
    if (!flagsDone && arg.startsWith('-') && arg !== '-') {
      const match = arg.match(/^--?([A-Za-z][A-Za-z0-9-]*)(?:=(.*))?$/s);
      if (!match) throw new UsageError(`Neplatný přepínač: ${arg}`);
      const [, name, inlineValue] = match;
      if (spec.boolFlags.includes(name)) {
        if (inlineValue !== undefined) {
          throw new UsageError(`Přepínač -${name} nebere hodnotu`);
        }
        bools.add(name);
      } else if (spec.valueFlags.includes(name)) {
        let value = inlineValue;
        if (value === undefined) {
          const next = args[i + 1];
          if (next === undefined || (next.startsWith('-') && next !== '-')) {
            throw new UsageError(
              `Přepínač -${name} vyžaduje hodnotu (použijte -${name} <hodnota> ` +
              `nebo -${name}=<hodnota>)`);
          }
          value = next;
          i++;
        }
        if (value === '') {
          throw new UsageError(`Přepínač -${name} vyžaduje neprázdnou hodnotu`);
        }
        values[name] = value;
      } else {
        throw new UsageError(
          `Neznámý přepínač -${name} pro příkaz ${command}`);
      }
    } else {
      positional.push(arg);
    }
  }
  const required = spec.positional.filter(p => !p.endsWith('?')).length;
  if (positional.length < required) {
    throw new UsageError(
      `${command}: chybí argument <${spec.positional[positional.length]}>`);
  }
  if (positional.length > spec.positional.length) {
    throw new UsageError(
      `${command}: neočekávaný argument '${positional[spec.positional.length]}'`);
  }
  return { values, bools, positional };
}

function makeApi(parsed) {
  const v = parsed.values;
  if (v.secret || process.env.STRUCTURIZR_API_SECRET) {
    console.error('Poznámka: -secret / STRUCTURIZR_API_SECRET se nepoužívá, API se ověřuje pouze klíčem (-key).');
  }
  return new WorkspaceApi({
    url: v.url || process.env.STRUCTURIZR_API_URL || undefined,
    workspaceId: v.id || process.env.STRUCTURIZR_WORKSPACE_ID,
    apiKey: v.key || process.env.STRUCTURIZR_API_KEY,
    branch: v.branch || null,
    user: v.user || process.env.STRUCTURIZR_API_USER || null,
    agent: v.agent || undefined,
    mergeFromRemote: !parsed.bools.has('no-merge'),
  });
}

/** Canonical path for identity comparison, resolving symlinks of the
 *  file itself or of its parent directory. */
function canonicalPath(file) {
  const resolved = path.resolve(file);
  try { return fs.realpathSync(resolved); } catch { /* not existing yet */ }
  try {
    return path.join(fs.realpathSync(path.dirname(resolved)),
      path.basename(resolved));
  } catch {
    return resolved;
  }
}

function sameFile(a, b) {
  if (!a || !b) return false;
  if (canonicalPath(a) === canonicalPath(b)) return true;
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function refuseOverwriteInput(output, inputs, what) {
  for (const input of inputs) {
    if (input && sameFile(output, input)) {
      throw new UsageError(
        `${what}: výstup ${output} je stejný soubor jako vstup ${input}; ` +
        'odmítnuto, vstup by se přepsal');
    }
  }
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** pull/merge outputs: overwriting an existing Structurizr JSON is
 *  fine, overwriting a DSL file or unrelated content needs -force. */
function refuseClobber(output, force, what) {
  if (force || !fs.existsSync(output)) return;
  if (fs.statSync(output).isDirectory()) {
    throw new UsageError(`${what}: výstup ${output} je adresář`);
  }
  let isWorkspaceJson = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(output, 'utf8'));
    isWorkspaceJson = isPlainObject(parsed) && isPlainObject(parsed.model) &&
      isPlainObject(parsed.views);
  } catch { /* not JSON */ }
  if (!isWorkspaceJson) {
    throw new UsageError(
      `${what}: výstup ${output} už existuje a není to Structurizr JSON ` +
      'workspace; odmítnuto (přepsání vynutíte přepínačem -force)');
  }
}

async function apiCommand(command, api, parsed) {
  if (command === 'pull') {
    const positionalOutput = parsed.positional[0] || null;
    const flagOutput = parsed.values.output || null;
    if (positionalOutput && flagOutput &&
        canonicalPath(positionalOutput) !== canonicalPath(flagOutput)) {
      throw new UsageError(
        'pull: výstup je zadán pozičně i přepínačem -output s různými cestami');
    }
    const output = flagOutput || positionalOutput || 'workspace.json';
    refuseClobber(output, parsed.bools.has('force'), 'pull');
    const remote = await api.getWorkspace();
    if (!isPlainObject(remote.model) || !isPlainObject(remote.views)) {
      throw new Error('pull: odpověď API není Structurizr workspace ' +
        '(chybí model/views); nic se nezapsalo');
    }
    const dir = path.dirname(path.resolve(output));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(output, JSON.stringify(remote, null, 2) + '\n');
    console.log(`Workspace stažen do ${output}.`);
  } else if (command === 'lock') {
    await api.lock();
    console.log('Workspace uzamčen.');
  } else {
    await api.unlock();
    console.log('Workspace odemčen.');
  }
  return 0;
}

const HELP = [
  'Použití:',
  '  structurizr <validate|inspect|list> <soubor.dsl|soubor.json>',
  '  structurizr export <soubor.dsl|soubor.json> [-format mermaid|plantuml|dot|svg|websequencediagrams|wsd|ilograph|theme|json|dsl|staticsite] [-output adresář] [-force]',
  '  structurizr merge <soubor.dsl> <jiný.json> [-output soubor.json] [-force]',
  '  structurizr components <adresář>',
  '  structurizr push <soubor.dsl> -id N -key K [-url URL] [-branch B] [-user U] [-no-merge]',
  '  structurizr pull [výstup.json] -id N -key K [-url URL] [-branch B] [-output soubor.json] [-force]',
  '  structurizr lock|unlock -id N -key K [-url URL] [-user U] [-agent A]',
  'Přepínače lze psát -format x, --format x i --format=x; -- oddělí přepínače od pozičních argumentů.',
].join('\n');

function printWarnings(ws, alreadyPrinted = 0) {
  for (const w of ws.warnings.slice(alreadyPrinted)) {
    console.error(`VAROVÁNÍ (řádek ${w.line}): ${term(w.message)}`);
  }
  return ws.warnings.length;
}

/** Truncate a file name to a byte budget (UTF-8), keeping the extension
 *  and never splitting a code point. */
function truncateFileName(name, maxBytes = 200) {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const budget = Math.max(1, maxBytes - Buffer.byteLength(ext, 'utf8'));
  let out = '';
  for (const ch of stem) {
    if (Buffer.byteLength(out + ch, 'utf8') > budget) break;
    out += ch;
  }
  return (out || 'export') + ext;
}

async function main(argv) {
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return command ? 0 : 1;
  }
  if (!COMMAND_SPECS[command]) {
    console.error(`Neznámý příkaz: ${term(command)}`);
    console.error(HELP);
    return 1;
  }
  let parsed;
  try {
    parsed = parseArgs(command, argv.slice(1));
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`CHYBA: ${term(e.message)}`);
      console.error(HELP);
      return 1;
    }
    throw e;
  }
  const file = parsed.positional[0] || null;

  try {
    if (command === 'components') {
      const found = findComponents(file);
      for (const warning of found.warnings || []) {
        console.error(`VAROVÁNÍ: ${term(warning)}`);
      }
      for (const c of found.components) {
        console.log(`${term(c.id)}\t${term(c.name)}\t${term(c.technology)}\t${term(c.file)}`);
      }
      for (const r of found.relationships) {
        console.log(`${term(r.source)} -> ${term(r.destination)}`);
      }
      return 0;
    }
    if (['pull', 'lock', 'unlock'].includes(command)) {
      return await apiCommand(command, makeApi(parsed), parsed);
    }
    const ws = load(file);
    let printedWarnings = printWarnings(ws);

    if (command === 'push') {
      await makeApi(parsed).putWorkspace(exportStructurizrJson(ws));
      printWarnings(ws, printedWarnings);
      console.log('Workspace nahrán.');
      return 0;
    }
    if (command === 'validate') {
      const errors = inspectWorkspace(ws).filter(v => v.severity === 'error');
      console.log(`Workspace "${term(ws.name)}": ${ws.model.elements.length} prvků, ` +
        `${ws.model.relationships.length} vztahů, ${ws.views.length} pohledů.`);
      if (errors.length) {
        errors.forEach(e => console.error(`CHYBA: ${term(e.message)}`));
        return 1;
      }
      console.log('OK');
      return 0;
    }
    if (command === 'inspect') {
      const violations = inspectWorkspace(ws);
      if (!violations.length) console.log('Žádné nálezy.');
      for (const v of violations) console.log(`[${term(v.severity)}] ${term(v.message)}`);
      return violations.length ? 1 : 0;
    }
    if (command === 'list') {
      for (const e of ws.model.elements) {
        console.log(`${term(e.id)}\t${term(e.type)}\t${term(e.name)}`);
      }
      console.log('-- pohledy --');
      for (const v of ws.views) {
        console.log(`${term(v.key)}\t${term(v.type)}\t${term(v.title)}`);
      }
      return 0;
    }
    if (command === 'merge') {
      const otherFile = parsed.positional[1];
      const output = parsed.values.output || 'workspace-merged.json';
      refuseOverwriteInput(output, [file, otherFile], 'merge');
      refuseClobber(output, parsed.bools.has('force'), 'merge');
      let other;
      try {
        other = JSON.parse(fs.readFileSync(otherFile, 'utf8'));
      } catch (e) {
        throw new UsageError(`merge: ${otherFile} není platný JSON: ${e.message}`);
      }
      if (!isPlainObject(other) || !isPlainObject(other.model) ||
          !isPlainObject(other.views)) {
        throw new UsageError(
          `merge: ${otherFile} není Structurizr JSON workspace (chybí model/views)`);
      }
      const json = exportStructurizrJson(ws);
      const stats = mergeLayoutInformation(json, other);
      for (const warning of stats.warnings || []) {
        console.error(`VAROVÁNÍ: ${term(warning)}`);
      }
      fs.writeFileSync(output, JSON.stringify(json, null, 2) + '\n');
      console.log(`${output}: sloučeno ${stats.elements} pozic, ${stats.relationships} vztahů, ` +
        `${stats.animations} kroků animace (${stats.views} pohledů)`);
      return 0;
    }
    if (command === 'export') {
      const formatName = (parsed.values.format || 'mermaid').toLowerCase();
      if (formatName === 'staticsite' || formatName === 'static-site') {
        const outputDir = parsed.values.output || 'static-site';
        if (fs.existsSync(outputDir) && !fs.statSync(outputDir).isDirectory()) {
          throw new UsageError(`export: výstup ${outputDir} existuje a není to adresář`);
        }
        // the input file must not be one of the generated pages
        for (const name of ['index.html',
          ...ws.views.map(v => `${String(v.key).replace(/[^A-Za-z0-9._-]/g, '_')}.html`)]) {
          refuseOverwriteInput(path.join(outputDir, name), [file], 'export');
        }
        const written = await exportStaticSite(ws, outputDir,
          { force: parsed.bools.has('force') });
        for (const f of written) console.log(path.join(outputDir, f));
        return 0;
      }
      const format = FORMATS[formatName];
      if (!format) {
        console.error(`Neznámý formát: ${term(formatName)} ` +
          `(dostupné: ${Object.keys(FORMATS).join(', ')}, staticsite)`);
        return 1;
      }
      if (format.perView && !ws.views.length) {
        console.error(`export: workspace nemá žádné pohledy, formát ` +
          `${formatName} je per-view; nic se neexportovalo`);
        return 1;
      }
      const outputDir = parsed.values.output || null;
      if (outputDir && fs.existsSync(outputDir) &&
          !fs.statSync(outputDir).isDirectory()) {
        throw new UsageError(`export: výstup ${outputDir} existuje a není to adresář`);
      }
      const base = path.basename(file).replace(/\.(dsl|json)$/i, '');
      const outputs = [];
      const usedNames = new Set();
      const uniqueName = (name) => {
        // distinct view keys can sanitize to the same filename (a/b vs
        // a_b, case-only differences, truncation); never overwrite, and
        // keep the name within filesystem byte limits even for long
        // unicode base names
        let candidate = truncateFileName(name);
        if (!usedNames.has(candidate.toLowerCase())) {
          usedNames.add(candidate.toLowerCase());
          return candidate;
        }
        const dot = candidate.lastIndexOf('.');
        const stem = dot === -1 ? candidate : candidate.slice(0, dot);
        const ext = dot === -1 ? '' : candidate.slice(dot);
        let n = 2;
        while (usedNames.has(
          truncateFileName(`${stem}-${n}${ext}`).toLowerCase())) n++;
        candidate = truncateFileName(`${stem}-${n}${ext}`);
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
      printedWarnings = printWarnings(ws, printedWarnings);
      if (outputDir) {
        // refuse before writing anything if a target is the input file
        for (const out of outputs) {
          refuseOverwriteInput(path.join(outputDir, out.name), [file], 'export');
        }
        fs.mkdirSync(outputDir, { recursive: true });
      }
      for (const out of outputs) {
        if (outputDir) {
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
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`CHYBA: ${term(e.message)}`);
      return 1;
    }
    throw e;
  }
  return 1;
}

if (require.main === module) {
  Promise.resolve(main(process.argv.slice(2)))
    .then(code => process.exit(code))
    .catch(e => { console.error(`CHYBA: ${term(e.message)}`); process.exit(1); });
}
module.exports = { main, load, parseArgs };
