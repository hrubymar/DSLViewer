'use strict';
/**
 * Regression tests for the third audit, Electron main/renderer/updater
 * layer (V1, V2, K3 app part, S20-S24 and the low-severity list).
 * Pure logic is tested directly; GUI-only behaviour is covered by
 * source assertions, as there is no GUI harness in this repo.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  parseWorkspaceTracked, scanFolder, atomicWriteFileSync,
  validateDroppedPath, sanitizeRecentsList, sourceTooLarge,
  isSystemOrSensitivePath,
  readTextFileLimited,
} = require('../src/main/folder');
const {
  compareVersions, pickAsset, checkForUpdate, downloadAsset,
} = require('../src/main/updater');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit3-'));
const readSrc = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')
  .replace(/\r\n/g, '\n'); // Windows checkout may use CRLF
const warningsText = (ws) => (ws.warnings || []).map(w => w.message).join('\n');

// ------------------------------------------------------------- V1
test('V1: !docs/!include/extends/!components outside confinement are refused', () => {
  const base = tmp();
  const proj = path.join(base, 'proj');
  const secret = path.join(base, 'secret');
  fs.mkdirSync(proj);
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(secret, 's.md'), '# SECRET DOC');
  fs.writeFileSync(path.join(secret, 'frag.txt'), 'leaked = person "Leaked"');
  fs.writeFileSync(path.join(secret, 'parent.dsl'),
    'workspace "P" { model { leaked = person "Leaked" } }');
  fs.mkdirSync(path.join(secret, 'src'));
  fs.writeFileSync(path.join(secret, 'src', 'a.ts'),
    'export class SecretThing {}');
  const file = path.join(proj, 'workspace.dsl');
  const parse = (src, lang) => parseWorkspaceTracked(src, file, { lang: lang || 'en' });

  let r = parse(`workspace "W" { !docs ${secret} model { a = person "A" } }`);
  assert.ok(!JSON.stringify(r.workspace.documentation || {}).includes('SECRET'));
  assert.match(warningsText(r.workspace), /outside the opened folder/);
  assert.strictEqual(r.blocked.length, 1);

  r = parse(`workspace "W" { model { !include ${path.join(secret, 'frag.txt')} } }`);
  assert.strictEqual(r.workspace.model.elements.length, 0);
  assert.match(warningsText(r.workspace), /outside the opened folder/);

  r = parse(`workspace extends ${path.join(secret, 'parent.dsl')} { model { a = person "A" } }`);
  assert.deepStrictEqual(r.workspace.model.elements.map(e => e.id), ['a']);
  assert.match(warningsText(r.workspace), /outside the opened folder/);

  r = parse(`workspace "W" { model { s = softwareSystem "S" {
    c = container "C" { !components ${path.join(secret, 'src')} } } } }`);
  assert.ok(!r.workspace.model.elements.some(e => /SecretThing/.test(e.name)));
  assert.match(warningsText(r.workspace), /outside the opened folder/);

  // Localized refusal (cs/hr), not always Czech.
  r = parse(`workspace "W" { !docs ${secret} model { a = person "A" } }`, 'cs');
  assert.match(warningsText(r.workspace), /mimo otevřenou složku/);
  r = parse(`workspace "W" { !docs ${secret} model { a = person "A" } }`, 'hr');
  assert.match(warningsText(r.workspace), /izvan otvorene mape/);

  // Relative ../ escape is refused too, subdirectory include works.
  fs.writeFileSync(path.join(secret, 'rel.dsl'), 'x = person "X"');
  r = parse('workspace "W" { model { !include ../secret/rel.dsl } }');
  assert.strictEqual(r.workspace.model.elements.length, 0);
  fs.mkdirSync(path.join(proj, 'model'));
  fs.writeFileSync(path.join(proj, 'model', 'frag.dsl'), 'b = person "B"');
  r = parse('workspace "W" { model { !include model/frag.dsl } }');
  assert.deepStrictEqual(r.workspace.model.elements.map(e => e.id), ['b']);

  // An exact known file outside the roots is allowed (knownPaths).
  r = parseWorkspaceTracked(
    `workspace "W" { model { !include ${path.join(secret, 'rel.dsl')} } }`,
    file, { allowedFiles: [path.join(secret, 'rel.dsl')] });
  assert.deepStrictEqual(r.workspace.model.elements.map(e => e.id), ['x']);

  // No opened file (draft): no file access at all.
  r = parseWorkspaceTracked(
    `workspace "W" { model { !include ${path.join(proj, 'model', 'frag.dsl')} } }`,
    null, { roots: [], lang: 'en' });
  assert.strictEqual(r.workspace.model.elements.length, 0);

  // Secret files inside the folder are still refused.
  fs.writeFileSync(path.join(proj, '.env'), 'TOKEN=abc');
  r = parse('workspace "W" { model { !include .env } }');
  assert.match(warningsText(r.workspace), /credential\/secret/);
});

test('V1: big-bank example !docs/!decisions relative to examples still works', () => {
  const file = path.join(__dirname, '..', 'examples', 'big-bank.dsl');
  const r = parseWorkspaceTracked(fs.readFileSync(file, 'utf8'), file);
  assert.strictEqual(r.workspace.documentation.sections.length, 2);
  assert.strictEqual(r.workspace.documentation.decisions.length, 2);
  assert.deepStrictEqual(r.blocked, []);
});

// ------------------------------------------------------------- V2
test('V2: drop validation rejects roots/system/hidden/.txt, accepts workspace', () => {
  const home = tmp();
  const proj = path.join(home, 'proj');
  fs.mkdirSync(proj);
  const dsl = path.join(proj, 'workspace.dsl');
  fs.writeFileSync(dsl, 'workspace "W" {}');
  const txt = path.join(proj, 'notes.txt');
  fs.writeFileSync(txt, 'hi');
  const hidden = path.join(proj, '.hidden.json');
  fs.writeFileSync(hidden, '{}');
  fs.mkdirSync(path.join(home, '.config'));
  const config = path.join(home, '.config', 'app.json');
  fs.writeFileSync(config, '{}');

  assert.strictEqual(validateDroppedPath(path.parse(home).root,
    { homeDir: home }).ok, false);
  assert.strictEqual(validateDroppedPath(home, { homeDir: home }).ok, false);
  assert.strictEqual(validateDroppedPath(path.dirname(home), { homeDir: home }).ok, false);
  if (process.platform !== 'win32') {
    assert.strictEqual(validateDroppedPath('/etc', { homeDir: home }).ok, false);
  }
  assert.strictEqual(validateDroppedPath(txt, { homeDir: home }).ok, false);
  assert.strictEqual(validateDroppedPath(hidden, { homeDir: home }).ok, false);
  assert.strictEqual(validateDroppedPath(config, { homeDir: home }).ok, false);
  assert.strictEqual(validateDroppedPath(path.join(proj, 'missing.dsl'),
    { homeDir: home }).ok, false);
  assert.deepStrictEqual(validateDroppedPath(dsl, { homeDir: home }),
    { ok: true, kind: 'file' });
  assert.deepStrictEqual(validateDroppedPath(proj, { homeDir: home }),
    { ok: true, kind: 'folder' });

  // Home itself under AppData (Windows %TEMP% layout): files below
  // home are fine, ~/AppData/... below home stays blocked.
  const appDataHome = path.join(home, 'AppData', 'Local', 'Temp', 'fakehome');
  fs.mkdirSync(path.join(appDataHome, 'proj'), { recursive: true });
  const appDataDsl = path.join(appDataHome, 'proj', 'workspace.dsl');
  fs.writeFileSync(appDataDsl, 'workspace "W" {}');
  assert.deepStrictEqual(
    validateDroppedPath(appDataDsl, { homeDir: appDataHome }),
    { ok: true, kind: 'file' });
  fs.mkdirSync(path.join(appDataHome, 'AppData'), { recursive: true });
  const inAppData = path.join(appDataHome, 'AppData', 'workspace.dsl');
  fs.writeFileSync(inAppData, 'workspace "W" {}');
  assert.strictEqual(
    validateDroppedPath(inAppData, { homeDir: appDataHome }).ok, false);

  // Home given through a symlink (macOS /var -> /private/var):
  // the real file below the real home must not be tainted by the
  // AppData component above home.
  const realHome = path.join(home, 'AppData', 'realhome');
  fs.mkdirSync(path.join(realHome, 'proj'), { recursive: true });
  const realDsl = path.join(realHome, 'proj', 'workspace.dsl');
  fs.writeFileSync(realDsl, 'workspace "W" {}');
  const linkHome = path.join(home, 'linkhome');
  try {
    fs.symlinkSync(realHome, linkHome, 'junction');
    assert.deepStrictEqual(
      validateDroppedPath(realDsl, { homeDir: linkHome }),
      { ok: true, kind: 'file' });
  } catch (e) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) throw e;
  }

  const recents = sanitizeRecentsList(
    [dsl, txt, hidden, config, '/', dsl, 42, null], { homeDir: home });
  assert.deepStrictEqual(recents, [path.resolve(dsl)]);
  // main wiring: drop uses the validator, writes need exact known path
  const main = readSrc('src/main/main.js');
  assert.match(main, /validateDroppedPath\(filePath/);
  assert.match(main, /isWritablePath\(target\)/);
  assert.match(main, /sanitizeRecentsList\(list/);
});

// ------------------------------------------------------------- K3
test('K3: diamond !include is budget-capped (was ~21-31 s / 16384 elements)', () => {
  const root = tmp();
  for (let i = 14; i >= 0; i--) {
    fs.writeFileSync(path.join(root, `f${i}.dsl`), i === 14
      ? 'x14 = person "X"'
      : `!include f${i + 1}.dsl\n!include f${i + 1}.dsl\n`);
  }
  const started = Date.now();
  const r = parseWorkspaceTracked(
    'workspace "W" { model { !include f0.dsl } views { systemLandscape "L" { include * } } }',
    path.join(root, 'workspace.dsl'), root);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `diamond took ${elapsed} ms`);
  assert.ok(r.workspace.model.elements.length < 1000,
    `elements ${r.workspace.model.elements.length}`);
  assert.match(warningsText(r.workspace), /budget exceeded/);
});

test('K3: directory !include reads only .dsl, skips node_modules/.git/dist/.txt', () => {
  const root = tmp();
  const model = path.join(root, 'model');
  fs.mkdirSync(path.join(model, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(model, '.git'), { recursive: true });
  fs.mkdirSync(path.join(model, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(model, 'a.dsl'), 'a = person "A"');
  fs.writeFileSync(path.join(model, 'notes.txt'), 'b = person "B"');
  fs.writeFileSync(path.join(model, 'node_modules', 'c.dsl'), 'c = person "C"');
  fs.writeFileSync(path.join(model, '.git', 'd.dsl'), 'd = person "D"');
  fs.writeFileSync(path.join(model, 'dist', 'e.dsl'), 'e = person "E"');
  const r = parseWorkspaceTracked(
    'workspace "W" { model { !include model } }',
    path.join(root, 'workspace.dsl'), root);
  assert.deepStrictEqual(r.workspace.model.elements.map(e => e.id), ['a']);
});

// ------------------------------------------------------------- S20
test('S20: truncated download rejected; uppercase SHA256 digest verified', async () => {
  const dir = tmp();
  const payload = Buffer.alloc(2 * 1024 * 1024, 7);
  const url = 'https://github.com/hrubymar/DSLViewer/releases/download/v1/x.AppImage';
  const fetchBody = (body, declared) => async () => ({
    ok: true, status: 200,
    headers: { get: (name) => name === 'content-length' ? String(declared) : null },
    body: (async function* () { yield body; })(),
  });
  const asset = { name: 'x.AppImage', url, size: 5 * 1024 * 1024, digest: null };
  // 5 MB declared (asset + content-length), 2 MB delivered, no digest.
  await assert.rejects(
    downloadAsset(asset, dir, null, fetchBody(payload, 5 * 1024 * 1024)),
    (e) => e.messageKey === 'updateTruncated');
  // Content-length alone mismatching is enough.
  await assert.rejects(
    downloadAsset({ ...asset, size: null }, dir, null,
      fetchBody(payload, 5 * 1024 * 1024)),
    (e) => e.messageKey === 'updateTruncated');

  const hex = crypto.createHash('sha256').update(payload).digest('hex');
  const okAsset = { name: 'x.AppImage', url, size: payload.length,
    digest: `SHA256:${hex.toUpperCase()}` };
  const file = await downloadAsset(okAsset, dir, null,
    fetchBody(payload, payload.length));
  assert.strictEqual(fs.statSync(file).size, payload.length);
  await assert.rejects(
    downloadAsset({ ...okAsset, digest: 'SHA256:not-hex' }, dir, null,
      fetchBody(payload, payload.length)),
    (e) => e.messageKey === 'updateChecksumMismatch');
});

// ------------------------------------------------------------- S21
function extractRenderer() {
  const src = readSrc('src/renderer/renderer.js');
  const extract = (name) => {
    const i = src.indexOf(`function ${name}(`);
    let depth = 0;
    const j = src.indexOf('{', i);
    for (let k = j; k < src.length; k++) {
      if (src[k] === '{') depth++;
      else if (src[k] === '}') { depth--; if (!depth) return src.slice(i, k + 1); }
    }
    return '';
  };
  let code = src.slice(src.indexOf('const DSL_KEYWORDS'),
    src.indexOf('function syncHighlightScroll'));
  const escapesAt = src.indexOf('const HTML_ESCAPES');
  code += src.slice(escapesAt, src.indexOf('\n', escapesAt)) + '\n';
  code += extract('escapeHtml') + extract('decorationsForMatches');
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${code}\n;this.highlightDsl = highlightDsl;` +
    'this.decorationsForMatches = decorationsForMatches;', context);
  return context;
}

test('S21: highlight line cache + linear decorations on 835 elements', () => {
  const { highlightDsl, decorationsForMatches } = extractRenderer();
  const lines = ['workspace "Big" {', ' model {'];
  for (let i = 0; i < 835; i++) {
    lines.push(`  sys${i} = softwareSystem "System ${i}" "D ${i}" { app${i} = container "App ${i}" "D" "Node" }`);
  }
  for (let i = 0; i < 834; i++) lines.push(`  sys${i} -> sys${i + 1} "uses"`);
  lines.push(' }', '}');
  const text = lines.join('\n');
  const matches = [];
  let index = 0;
  const lower = text.toLowerCase();
  while ((index = lower.indexOf('system', index)) >= 0) {
    matches.push({ start: index, end: index + 6 });
    index += 6;
  }
  assert.ok(matches.length > 1600);
  highlightDsl(text, new Map()); // warm the line cache
  let started = Date.now();
  for (let i = 0; i < 10; i++) {
    highlightDsl(text.replace('System 400', `System 40${i}`), new Map());
  }
  const highlightMs = (Date.now() - started) / 10;
  assert.ok(highlightMs < 30, `1-line-edit highlight ${highlightMs} ms`);
  started = Date.now();
  for (let i = 0; i < 10; i++) decorationsForMatches(text, matches, 0);
  const decoMs = (Date.now() - started) / 10;
  assert.ok(decoMs < 30, `decorations ${decoMs} ms`);
  // correctness: decorations land on the right lines/columns
  const decos = decorationsForMatches('ab\ncde\nfg',
    [{ start: 4, end: 6 }, { start: 7, end: 8 }], 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify([...decos.entries()])), [
    [1, [{ start: 1, end: 3, cls: 'find-match' }]],
    [2, [{ start: 0, end: 1, cls: 'find-current' }]],
  ]);
  const renderer = readSrc('src/renderer/renderer.js');
  assert.match(renderer, /scheduleHighlight\(\);\n  persistDraftSoon/);
  assert.match(renderer, /\$\('gutter'\)\.addEventListener\('click'/);
  assert.match(renderer, /lastMinimapSvg/);
  assert.match(renderer, /parts\.join\(''\)/); // replace-all linear
});

// ------------------------------------------------------------- S22
test('S22: scanFolder size/binary limits; cache keeps no source', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'ok.dsl'),
    'workspace "OK" { model { a = person "A" } views { systemLandscape "L" { include * } } }');
  fs.writeFileSync(path.join(root, 'big.dsl'),
    `workspace "Big" { // ${'x'.repeat(11 * 1024 * 1024)}\n}`);
  fs.writeFileSync(path.join(root, 'bin.dsl'),
    Buffer.from([0x77, 0x00, 0x01, 0x02]));
  const { files } = await scanFolder(root, 'en');
  const byName = Object.fromEntries(files.map(f => [f.name, f]));
  assert.ok(!byName['ok.dsl'].error);
  assert.match(byName['big.dsl'].error, /too large/);
  assert.match(byName['bin.dsl'].error, /Binary/);
  for (const file of files) {
    assert.ok(!('source' in file) && !('includes' in file));
  }
  assert.throws(() => readTextFileLimited(path.join(root, 'big.dsl')),
    (e) => e.code === 'too-large');
  // watcher reads through the same limiter, never raw IPC of the file
  const main = readSrc('src/main/main.js');
  assert.match(main, /readTextFileLimited\(filePath, MAX_FILE_BYTES\)/);
  assert.ok(!main.includes("fs.readFileSync(filePath, 'utf8')"));
});

// ------------------------------------------------------------- S23
test('S23: cyclic extends in folder path is an error, not duplicates', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.dsl'),
    'workspace extends b.dsl { model { a = person "A" } }');
  fs.writeFileSync(path.join(root, 'b.dsl'),
    'workspace extends a.dsl { model { b = person "B" } }');
  const started = Date.now();
  const r = parseWorkspaceTracked(
    fs.readFileSync(path.join(root, 'a.dsl'), 'utf8'),
    path.join(root, 'a.dsl'), { lang: 'en' });
  assert.ok(Date.now() - started < 2000);
  assert.deepStrictEqual(
    r.workspace.model.elements.map(e => e.id).sort(), ['a', 'b']);
  assert.match(warningsText(r.workspace), /cyclic extends/);
});

// ------------------------------------------------------------- S24 + low
test('S24/low: wiring for history, conflict, AppImage lock, CSP, formats', async () => {
  const main = readSrc('src/main/main.js');
  const renderer = readSrc('src/renderer/renderer.js');
  const html = readSrc('src/renderer/index.html');
  // history back to a dialog-opened file goes via readFilePath
  assert.match(renderer, /window\.api\.readFilePath\(target\.file\)/);
  // dirty external change -> conflict prompt on save, clean preserve view
  assert.match(renderer, /externalChangePending = \{ filePath, content \}/);
  assert.match(renderer, /fileChangedConflictConfirm/);
  assert.match(renderer, /setEditorSource\(content, \{ preserveView: true \}\)/);
  // AppImage update vs single-instance lock
  assert.match(main, /releaseSingleInstanceLock\(\)/);
  assert.match(main, /DSLVIEWER_UPDATE_RELAUNCH/);
  // checkForUpdate survives non-array assets
  const result = await checkForUpdate('0.1.0', 'linux', 'x64', async () => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => ({ tag_name: 'v0.2.0', assets: 'nope' }),
  }));
  assert.strictEqual(result.status, 'update-available');
  assert.strictEqual(result.asset, null);
  // parse cache race: signature taken before summarize
  assert.match(main, /depsSigBefore = dependencySignature\(deps\)/);
  assert.match(main, /generation < watchDepsGeneration/);
  // CSP + permission handler
  assert.match(html, /form-action 'none'; base-uri 'none'/);
  assert.match(main, /setPermissionRequestHandler/);
  // FORMATS prototype lookup
  assert.match(main, /hasOwnProperty\.call\(FORMATS, formatName\)/);
  // concurrent update checks coalesce
  assert.match(main, /updateCheckInFlight/);
  // open/export in-flight guards
  assert.match(renderer, /openInFlight/);
  assert.match(renderer, /exportInFlight/);
  assert.match(main, /exportInProgress/);
  // accessibility basics
  assert.match(renderer, /trapTab\(e, 'docs-overlay'\)/);
  assert.match(renderer, /aria-expanded/);
  assert.match(renderer, /diagramNode/);
  assert.match(readSrc('src/renderer/styles.css'), /editor-wrap:focus-within/);
  // autocomplete hierarchical segments
  assert.match(renderer, /segments\.slice\(0, i \+ 1\)/);
  // localStorage prune
  assert.match(renderer, /pruneLocalStorage\(\)/);
});

test('S24: atomic write goes through a symlink instead of replacing it', (t) => {
  const dir = tmp();
  const real = path.join(dir, 'real.dsl');
  const link = path.join(dir, 'link.dsl');
  fs.writeFileSync(real, 'old');
  try { fs.symlinkSync(real, link); } catch (e) {
    if (['EPERM','EACCES','ENOSYS'].includes(e.code)) return t.skip('symlink not permitted'); throw e;
  }
  atomicWriteFileSync(link, 'new');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(real, 'utf8'), 'new');
  // followSymlink:false replaces the link (app-owned files)
  atomicWriteFileSync(link, 'replaced', { followSymlink: false });
  assert.ok(!fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(real, 'utf8'), 'new');
});

test('low: compareVersions prerelease, pickAsset setup/portable/deb, byte size', () => {
  assert.strictEqual(compareVersions('0.29.0-beta', '0.28.0'), 1);
  assert.strictEqual(compareVersions('0.29.0-beta', '0.29.0'), -1);
  assert.strictEqual(compareVersions('0.29.0', '0.29.0-beta'), 1);
  assert.strictEqual(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
  assert.strictEqual(compareVersions('1.0.0+build', '1.0.0'), 0);
  const win = [
    { name: 'DSLViewer-portable.exe', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v1/p.exe' },
    { name: 'DSLViewer Setup 1.0.exe', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v1/s.exe' },
  ];
  assert.match(pickAsset(win, 'win32', 'x64').name, /Setup/);
  const linux = [
    { name: 'DSLViewer-1.0.AppImage', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v1/a.AppImage' },
    { name: 'dslviewer_1.0_amd64.deb', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v1/a.deb' },
  ];
  assert.match(pickAsset(linux, 'linux', 'x64', { isAppImage: true }).name, /AppImage/);
  assert.match(pickAsset(linux, 'linux', 'x64', { isAppImage: false }).name, /\.deb$/);
  assert.strictEqual(pickAsset('nope', 'linux', 'x64'), null);
  // byte length, not char count: 6M two-byte chars = 12 MB > 10 MB
  assert.strictEqual(sourceTooLarge('č'.repeat(6 * 1024 * 1024)), true);
  assert.strictEqual(sourceTooLarge('a'.repeat(1024)), false);
});

test('low: i18n parity renderer/main and no dead keys', () => {
  const ctx = {
    localStorage: { getItem: () => 'en' },
    navigator: { language: 'en' },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  vm.runInContext(`${readSrc('src/renderer/i18n.js')}\n;this.I = I18N;`, ctx);
  const rendererKeys = Object.keys(ctx.I.en).sort();
  for (const lang of ['cs', 'hr']) {
    assert.deepStrictEqual(Object.keys(ctx.I[lang]).sort(), rendererKeys);
  }
  for (const dead of ['elements', 'rels', 'viewCount', 'autoComponentsTitle']) {
    assert.ok(!(dead in ctx.I.en), `${dead} should be removed`);
  }
  const main = readSrc('src/main/main.js');
  const start = main.indexOf('const MAIN_I18N = ') + 'const MAIN_I18N = '.length;
  let depth = 0;
  let end = start;
  for (let i = start; i < main.length; i++) {
    if (main[i] === '{') depth++;
    else if (main[i] === '}') { depth--; if (!depth) { end = i + 1; break; } }
  }
  const MAIN = vm.runInNewContext(`(${main.slice(start, end)})`);
  const mainKeys = Object.keys(MAIN.en).sort();
  for (const lang of ['cs', 'hr']) {
    assert.deepStrictEqual(Object.keys(MAIN[lang]).sort(), mainKeys);
  }
  assert.ok(!('downloadFailed' in MAIN.en));
  assert.ok('updateTruncated' in MAIN.en && 'updateTruncated' in ctx.I.en);
});

test('Windows absolute paths in !include/!docs tokenize as one path', () => {
  const { parseDsl } = require('../src/core/parser');
  const seen = [];
  const includeResolver = (p) => { seen.push(p); return [{ content: 'x = person "X"' }]; };
  let ws = parseDsl(
    'workspace "W" { model { !include C:\\secret\\frag.dsl } }',
    { includeResolver });
  assert.deepStrictEqual(seen, ['C:\\secret\\frag.dsl']);
  assert.deepStrictEqual(ws.model.elements.map(e => e.id), ['x']);

  seen.length = 0;
  ws = parseDsl(
    'workspace "W" { model { !include "C:\\secret\\frag.dsl" } }',
    { includeResolver });
  assert.deepStrictEqual(seen, ['C:\\secret\\frag.dsl']);

  seen.length = 0;
  ws = parseDsl(
    'workspace "W" { model { !include C:/secret/frag.dsl } }',
    { includeResolver });
  assert.deepStrictEqual(seen, ['C:/secret/frag.dsl']);

  const docsSeen = [];
  parseDsl('workspace "W" { !docs C:\\secret\\docs model { a = person "A" } }', {
    docsResolver: (kind, p) => { docsSeen.push(p); return { sections: [] }; },
  });
  assert.deepStrictEqual(docsSeen, ['C:\\secret\\docs']);
});

test('system-path check: home under /private/var (macOS temp) does not taint files', () => {
  if (process.platform === 'win32') return; // posix roots only
  const home = '/private/var/folders/ab/T/fakehome';
  assert.strictEqual(
    isSystemOrSensitivePath(home + '/proj/workspace.dsl', home), false);
  assert.strictEqual(
    isSystemOrSensitivePath(home + '/Library/workspace.dsl', home), true);
  assert.strictEqual(
    isSystemOrSensitivePath('/private/var/folders/ab/T/other.dsl', home), true);
  assert.strictEqual(isSystemOrSensitivePath('/etc/passwd', home), true);
});
