'use strict';
/**
 * Regression tests for the second audit, app layer (v0.28.0).
 * Pure logic is tested directly; Electron/renderer-only behaviour
 * (watcher re-arm, single-instance forwarding, zoom/history guards)
 * is covered by source assertions plus code inspection, since there
 * is no GUI harness in this repo.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  scanFolder, escapeCssAttrValue, atomicWriteFileSync,
  dependencySignature, normalizeDeploymentResolved, parseWorkspaceTracked,
} = require('../src/main/folder');
const { checkForUpdate, downloadAsset } = require('../src/main/updater');
const { resolveView } = require('../src/core/workspace');
const { renderSvg } = require('../src/core/layout');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit2-'));
const readSrc = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')
  .replace(/\r\n/g, '\n'); // Windows checkout may use CRLF

test('escapeCssAttrValue cannot break out of <style> or the selector', () => {
  const evil = 'x</style><script>alert(1)</script>"\'\\]{}';
  const escaped = escapeCssAttrValue(evil);
  assert.ok(!/[<>"'\\\]]/.test(escaped.replace(/\\[0-9a-f]+ /g, '')),
    `unescaped metacharacters in ${escaped}`);
  assert.ok(!escaped.includes('</style>'));
  assert.strictEqual(escapeCssAttrValue('sys.app-1_x'), 'sys\\2e app-1_x');
  // main.js must actually use it for the injected font-size rules
  assert.match(readSrc('src/main/main.js'), /escapeCssAttrValue\(e\.id\)/);
});

test('folder scan does not follow !include outside the opened folder', async () => {
  const base = tmp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(base, 'outside.dsl'),
    'secret = person "Secret" "outside"');
  fs.writeFileSync(path.join(root, 'relative.dsl'), `workspace "R" {
    model { !include ../outside.dsl }
    views { systemLandscape "L" { include * } } }`);
  fs.writeFileSync(path.join(root, 'absolute.dsl'), `workspace "A" {
    model { !include ${path.join(base, 'outside.dsl')} }
    views { systemLandscape "L" { include * } } }`);
  fs.writeFileSync(path.join(root, 'inside.dsl'),
    'insider = person "Insider" "inside"');
  fs.writeFileSync(path.join(root, 'ok.dsl'), `workspace "OK" {
    model { !include inside.dsl }
    views { systemLandscape "L" { include * } } }`);
  const { files } = await scanFolder(root);
  const byName = Object.fromEntries(files.map(f => [f.name, f]));
  assert.ok(byName['relative.dsl'].error, 'relative ../ include must be refused');
  assert.ok(byName['absolute.dsl'].error, 'absolute include must be refused');
  assert.ok(!byName['ok.dsl'].error, byName['ok.dsl'].error);
  assert.strictEqual(byName['ok.dsl'].elements, 1);
});

test('folder scan cache invalidates when an included file changes', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'model.dsl'),
    'a = person "A" "d"');
  fs.writeFileSync(path.join(root, 'workspace.dsl'), `workspace "W" {
    model { !include model.dsl }
    views { systemLandscape "L" { include * } } }`);
  let scan = await scanFolder(root);
  assert.strictEqual(scan.files.find(f => f.name === 'workspace.dsl').elements, 1);
  // Only the included fragment changes; the workspace file is untouched.
  fs.writeFileSync(path.join(root, 'model.dsl'),
    'a = person "A" "d"\nb = person "B" "d"\nc = softwareSystem "C" "d"');
  scan = await scanFolder(root);
  assert.strictEqual(scan.files.find(f => f.name === 'workspace.dsl').elements, 3,
    'rescan must pick up included-file changes');
});

test('parseWorkspaceTracked records deps; signature tracks their changes', () => {
  const root = tmp();
  const fragment = path.join(root, 'frag.dsl');
  fs.writeFileSync(fragment, 'a = person "A" "d"');
  const source = 'workspace "W" { model { !include frag.dsl } }';
  const { deps } = parseWorkspaceTracked(source, path.join(root, 'workspace.dsl'));
  assert.ok(deps.includes(fragment));
  const before = dependencySignature(deps);
  fs.writeFileSync(fragment, 'a = person "A" "d"\nb = person "B" "d"');
  assert.notStrictEqual(dependencySignature(deps), before);
  // Missing include: dep still recorded, signature changes once the
  // file appears (parse cache must not stay broken).
  const missing = parseWorkspaceTracked(
    'workspace "W" { model { !include later.dsl } }',
    path.join(root, 'workspace.dsl'));
  assert.ok(missing.deps.includes(path.join(root, 'later.dsl')));
  const missingSig = dependencySignature(missing.deps);
  fs.writeFileSync(path.join(root, 'later.dsl'), 'x = person "X" "d"');
  assert.notStrictEqual(dependencySignature(missing.deps), missingSig);
});

test('atomicWriteFileSync replaces content, keeps mode, leaves no temp', () => {
  const dir = tmp();
  const target = path.join(dir, 'workspace.dsl');
  fs.writeFileSync(target, 'old');
  if (process.platform !== 'win32') fs.chmodSync(target, 0o640);
  atomicWriteFileSync(target, 'new content');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new content');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(target).mode & 0o777, 0o640);
  }
  assert.deepStrictEqual(fs.readdirSync(dir), ['workspace.dsl']);
});

test('normalizeDeploymentResolved breaks parent cycles', () => {
  const resolved = {
    elements: [
      { id: 'a', type: 'Deployment Node', parentId: 'b' },
      { id: 'b', type: 'Deployment Node', parentId: 'a' },
      { id: 'c', type: 'Container Instance', parentId: 'a' },
      { id: 'self', type: 'Deployment Node', parentId: 'self' },
      { id: 'orphan', type: 'Container Instance', parentId: 'missing' },
    ],
    relationships: [
      { id: 'r1', sourceId: 'c', destinationId: 'orphan' },
      { id: 'r2', sourceId: 'c', destinationId: 'missing' },
    ],
    boundary: null,
  };
  const out = normalizeDeploymentResolved(resolved);
  const byId = Object.fromEntries(out.elements.map(e => [e.id, e]));
  assert.strictEqual(byId.a.parentId, null);
  assert.strictEqual(byId.b.parentId, null);
  assert.strictEqual(byId.self.parentId, null);
  assert.strictEqual(byId.orphan.parentId, null);
  assert.strictEqual(byId.c.parentId, 'a');
  assert.deepStrictEqual(out.relationships.map(r => r.id), ['r1']);
});

test('synthetic components view renders with manual layout (export path)', async () => {
  const { workspace } = parseWorkspaceTracked(
    'workspace "W" { model { a = person "A" b = softwareSystem "B" a -> b "uses" } }',
    null);
  assert.strictEqual(workspace.views.length, 0);
  const view = { key: '__components', type: 'components-auto',
    title: 'Components (automatic)', include: ['*'], exclude: [],
    autoLayout: { direction: 'lr' } };
  const svg = await renderSvg(workspace, view, resolveView(workspace, view),
    { a: { x: 777, y: 555 }, b: { x: 100, y: 100 } });
  assert.match(svg, /data-id="a" data-x="777" data-y="555"/);
  // main export shares the displayed-diagram preparation
  const main = readSrc('src/main/main.js');
  assert.match(main, /ensureSyntheticView\(\s*clampStyles\(parseWorkspaceTracked/);
  assert.match(main, /sanitizeManualLayouts\(manualLayouts\)\[view\.key\]/);
});

test('downloadAsset does not follow a pre-planted symlink at destination', async (t) => {
  const dir = tmp();
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'keep me');
  const destination = path.join(dir, 'DSLViewer-1.0.AppImage');
  try { fs.symlinkSync(victim, destination); } catch (e) {
    if (['EPERM','EACCES','ENOSYS'].includes(e.code)) return t.skip('symlink not permitted'); throw e;
  }
  const payload = Buffer.alloc(2 * 1024 * 1024, 7);
  const digest = 'sha256:' + crypto.createHash('sha256').update(payload).digest('hex');
  const fetchOk = async () => ({
    ok: true, status: 200,
    headers: { get: () => String(payload.length) },
    body: (async function* () { yield payload; })(),
  });
  const asset = {
    name: 'DSLViewer-1.0.AppImage',
    url: 'https://github.com/hrubymar/DSLViewer/releases/download/v1.0/DSLViewer-1.0.AppImage',
    size: payload.length, digest,
  };
  const file = await downloadAsset(asset, dir, null, fetchOk);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep me');
  assert.ok(!fs.lstatSync(file).isSymbolicLink());
  assert.strictEqual(fs.statSync(file).size, payload.length);
});

test('updater errors carry localization keys; check has a timeout signal', async () => {
  const dir = tmp();
  const payload = Buffer.alloc(2 * 1024 * 1024, 7);
  const fetchOk = async () => ({
    ok: true, status: 200,
    headers: { get: () => String(payload.length) },
    body: (async function* () { yield payload; })(),
  });
  const asset = {
    name: 'DSLViewer-1.0.AppImage',
    url: 'https://github.com/hrubymar/DSLViewer/releases/download/v1.0/DSLViewer-1.0.AppImage',
    size: payload.length, digest: 'sha256:' + '0'.repeat(64),
  };
  await assert.rejects(downloadAsset(asset, dir, null, fetchOk),
    (e) => e.messageKey === 'updateChecksumMismatch');
  await assert.rejects(
    downloadAsset({ ...asset, name: 'evil.sh', digest: null }, dir, null, fetchOk),
    (e) => e.messageKey === 'updateBadInstallerType');

  let sawSignal = false;
  await checkForUpdate('1.0.0', 'linux', 'x64', async (_url, options) => {
    sawSignal = !!(options && options.signal instanceof AbortSignal);
    return { ok: false, status: 404, headers: { get: () => null } };
  });
  assert.ok(sawSignal, 'update check fetch must carry an abort timeout');
});

test('cs-CZ locale falls back to Czech, not English', () => {
  const source = readSrc('src/renderer/i18n.js');
  const run = (stored, navigatorLanguage) => {
    const context = {
      localStorage: { getItem: () => stored },
      navigator: { language: navigatorLanguage },
      document: { documentElement: {}, querySelectorAll: () => [] },
    };
    vm.createContext(context);
    vm.runInContext(`${source}\n;this.__lang = currentLang; this.__i18n = I18N;`, context);
    return context;
  };
  assert.strictEqual(run('cs-CZ', 'en-US').__lang, 'cs');
  assert.strictEqual(run('hr-HR', 'en-US').__lang, 'hr');
  assert.strictEqual(run(null, 'cs-CZ').__lang, 'cs');
  assert.strictEqual(run('de-DE', 'de-DE').__lang, 'en');
  const { __i18n } = run('en', 'en');
  for (const key of ['unsupportedFile', 'problemsFilter', 'editorLabel',
      'updateChecksumMismatch', 'updateDownloadTimeout']) {
    for (const lang of ['en', 'cs', 'hr']) {
      assert.ok(__i18n[lang][key], `${lang}.${key} missing`);
    }
  }
});

test('app-layer wiring: association, watcher, update flags, zoom, history', () => {
  const main = readSrc('src/main/main.js');
  const renderer = readSrc('src/renderer/renderer.js');
  // .dsl association: argv + macOS open-file + single-instance forward
  assert.match(main, /requestSingleInstanceLock\(\)/);
  assert.match(main, /app\.on\('second-instance'/);
  assert.match(main, /app\.on\('open-file'/);
  assert.match(main, /extractFileArg\(process\.argv\)/);
  // watcher on parent directories (survives atomic rename-over)
  assert.match(main, /fs\.watch\(dir,/);
  assert.match(main, /dependency-changed/);
  // update flow cannot wedge; unique temp dir; AppImage backup
  assert.match(main, /if \(!willQuit\) installingUpdate = false;/);
  assert.match(main, /mkdtempSync\(path\.join\(app\.getPath\('temp'\), 'dslviewer-update-'\)\)/);
  assert.match(main, /const backup = `\$\{target\}\.bak`;/);
  // atomic saves/exports, IPC path tightening
  assert.match(main, /atomicWriteFileSync\(target, content\)/);
  assert.match(main, /isKnownPath\(filePath\)/);
  // renderer guards
  assert.match(renderer, /pendingZoomFit = true;/);
  assert.match(renderer, /if \(arrived\) viewHistoryIndex = targetIndex;/);
  assert.match(renderer, /ancestorCacheModel !== currentModel/);
  assert.match(renderer, /\$\('model-panel'\)\.hidden\) return;/);
  assert.match(renderer, /findRepresentativeNode\(id\)/);
  assert.ok(!renderer.includes('[${i.severity}]'),
    'Problems label must be localized, not [error]');
});
