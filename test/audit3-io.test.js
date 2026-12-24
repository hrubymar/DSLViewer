'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit3-'));
const { parseDsl } = require('../src/core/parser');
const { fromStructurizrJson } = require('../src/core/json');
const {
  exportDsl, exportMermaid, exportPlantUml, exportDot,
  exportWebSequenceDiagrams, exportStructurizrJson, FORMATS,
} = require('../src/core/exporters');
const { WorkspaceApi, mergeLayoutInformation } = require('../src/core/api');
const { exportStaticSite } = require('../src/core/staticsite');
const { esc } = require('../src/core/text');
const { importDocumentation, importDecisions } = require('../src/core/docs');
const { themeStyles, normalizeThemeName } = require('../src/core/themes');
const { findComponents } = require('../src/core/components');
const { parseWorkspaceSource } = require('../src/core/load');

const cli = (args, opts = {}) => spawnSync(process.execPath,
  [path.join(ROOT, 'bin/structurizr.js'), ...args],
  { encoding: 'utf8', timeout: 30000, ...opts });
const mcp = (lines) => {
  const res = spawnSync(process.execPath, [path.join(ROOT, 'bin/mcp.js')],
    { input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 30000 });
  return res.stdout.trim() ? res.stdout.trim().split('\n').map(l => JSON.parse(l)) : [];
};
const baseJson = () => ({
  name: 'T',
  model: {
    people: [{ id: '1', name: 'Alice', relationships: [
      { id: '10', sourceId: '1', destinationId: '2', description: 'uses' }] }],
    softwareSystems: [{ id: '2', name: 'Sys', relationships: [],
      containers: [{ id: '3', name: 'Web', relationships: [] }] }],
  },
  views: {
    systemLandscapeViews: [{ key: 'land', elements: [{ id: '1' }, { id: '2' }],
      relationships: [{ id: '10' }] }],
    configuration: {},
  },
});

// ---------------------------------------------------------------- K1
test('K1: DSL export cannot be injected via terminology/branding/style/scope/filter/order/health/kroki/animation', () => {
  const json = baseJson();
  json.configuration = { scope: 'landscape } model { evil = person "X"',
    visibility: 'public; evil' };
  json.views.filteredViews = [{ key: 'f', baseViewKey: 'land',
    mode: 'exclude } evil', tags: ['T'] }];
  json.views.dynamicViews = [{ key: 'dyn', relationships: [
    { id: '10', order: '1: evil -> x\n2' }] }];
  json.views.imageViews = [{ key: 'img', contentType: 'kroki',
    content: 'evil}type graph TD' }];
  json.views.systemLandscapeViews[0].animations = [
    { elements: ['1'], relationships: ['10'] }];
  json.model.people[0].relationships[0].properties =
    { 'structurizr.dsl.identifier': 'rel } evil = person "X"' };
  json.model.softwareSystems[0].containers[0].healthChecks = [
    { name: 'h', url: 'https://x', interval: '60 } evil', timeout: -1 }];
  json.views.configuration = {
    terminology: {
      'person "Human" } } model { evil = person "Injected" }': 'Human',
      person: 'Human',
    },
    branding: { 'my key': 'v', logo: 'https://example.com/l.png' },
    styles: { elements: [{ tag: 'Person', 'background } evil': '#fff',
      background: '#08427b' }], relationships: [] },
  };
  const ws = fromStructurizrJson(json);
  const dsl = exportDsl(ws);
  const back = parseDsl(dsl);
  assert.ok(!back.model.elements.some(e => e.id === 'evil'),
    'injected element must not appear');
  assert.deepEqual(back.branding, { logo: 'https://example.com/l.png' });
  assert.equal(back.terminology.person, 'Human');
  assert.ok(ws.warnings.some(w => /Terminology klíč/.test(w.message)));
  assert.ok(ws.warnings.some(w => /Branding klíč 'my key'/.test(w.message)));
  assert.ok(ws.warnings.some(w => /Klíč stylu/.test(w.message)));
  assert.ok(ws.warnings.some(w => /configuration\.scope/.test(w.message)));
  assert.ok(ws.warnings.some(w => /filterMode|neznámý mode/.test(w.message)));
  assert.ok(ws.warnings.some(w => /pořadí kroku/.test(w.message)));
  assert.ok(ws.warnings.some(w => /healthCheck/.test(w.message)));
  assert.ok(ws.warnings.some(w => /kroki typ/.test(w.message)));
  assert.ok(ws.warnings.some(w => /Identifikátor vztahu/.test(w.message)));
  // sanitized relationship identifier is used in the animation step
  assert.match(dsl, /animation \{[^}]*rel___evil/);
});

// ------------------------------------------------------------- K2/V4/S18
test('K2/V4/S18: API redirect never leaks key cross-origin, branch/id/url validated, timeout, HTML rejected', async () => {
  assert.throws(() => new WorkspaceApi({ workspaceId: 1, branch: '../lock' }),
    /Neplatná branch/);
  assert.throws(() => new WorkspaceApi({ workspaceId: 1, branch: 'a/../b' }),
    /Neplatná branch/);
  for (const bad of ['1e3', '0x10', '9007199254740993', '1.0', ' 1', 0, -1, 1.5]) {
    assert.throws(() => new WorkspaceApi({ workspaceId: bad }),
      /workspaceId/, String(bad));
  }
  assert.throws(() => new WorkspaceApi(
    { workspaceId: 1, url: 'https://api.example.com?x=1' }), /query/);
  assert.throws(() => new WorkspaceApi(
    { workspaceId: 1, url: 'https://api.example.com#frag' }), /fragment/);

  const seen = [];
  const api = new WorkspaceApi({ workspaceId: 1, apiKey: 'secret-key',
    url: 'https://api.example.com',
    fetchImpl: async (url, opts) => {
      seen.push({ url, opts });
      return { ok: false, status: 307,
        headers: { get: () => 'https://evil.example.com/workspace/1' },
        text: async () => '' };
    } });
  await assert.rejects(() => api.getWorkspace(), /jiný origin/);
  assert.equal(seen.length, 1, 'cross-origin redirect must not be followed');
  assert.equal(seen[0].opts.redirect, 'manual');

  // same-origin redirect is followed, key stays on the same origin
  let calls = 0;
  const api2 = new WorkspaceApi({ workspaceId: 1, apiKey: 'k',
    url: 'https://api.example.com',
    fetchImpl: async (url, opts) => {
      calls++;
      assert.equal(opts.headers['X-Authorization'], 'k');
      if (calls === 1) {
        return { ok: false, status: 307,
          headers: { get: () => '/workspace/1/' }, text: async () => '' };
      }
      return { ok: true, status: 200,
        text: async () => JSON.stringify({ model: {}, views: {} }) };
    } });
  assert.deepEqual(await api2.getWorkspace(), { model: {}, views: {} });
  assert.equal(calls, 2);

  const htmlApi = new WorkspaceApi({ workspaceId: 1, apiKey: 'k',
    fetchImpl: async () => ({ ok: true, status: 200,
      text: async () => '<html>login</html>' }) });
  await assert.rejects(() => htmlApi.getWorkspace(), /není Structurizr/);
  await assert.rejects(() => htmlApi.putWorkspace([]), /model a views/);
  await assert.rejects(() => htmlApi.putWorkspace({ name: 'x' }), /model a views/);

  const slowApi = new WorkspaceApi({ workspaceId: 1, apiKey: 'k',
    timeoutMs: 20,
    fetchImpl: (url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    }) });
  await assert.rejects(() => slowApi.getWorkspace(), /časový limit/);
});

// ---------------------------------------------------------------- V3/S16
test('V3/S16: CLI refuses input=output, unknown flags, missing values, extra positional; -- works', () => {
  const dir = tmp();
  const victim = path.join(dir, 'victim.dsl');
  const dsl = 'workspace "T" { model { a = softwareSystem "A" } ' +
    'views { systemLandscape land { include * } } }';
  fs.writeFileSync(victim, dsl);
  let res = cli(['export', victim, '-format', 'dsl', '-output', dir]);
  assert.notEqual(res.status, 0, res.stdout);
  assert.match(res.stderr, /stejný soubor jako vstup/);
  assert.equal(fs.readFileSync(victim, 'utf8'), dsl);
  // via symlink
  const link = path.join(dir, 'link');
  try {
    fs.symlinkSync(dir, link, 'junction');
    res = cli(['export', victim, '-format', 'dsl', '-output', link]);
    assert.notEqual(res.status, 0);
    assert.equal(fs.readFileSync(victim, 'utf8'), dsl);
  } catch (e) { if (!['EPERM','EACCES','ENOSYS'].includes(e.code)) throw e; }

  const other = path.join(dir, 'other.json');
  fs.writeFileSync(other, JSON.stringify({ model: {}, views: {} }));
  res = cli(['merge', victim, other, '-output', victim]);
  assert.notEqual(res.status, 0);
  assert.equal(fs.readFileSync(victim, 'utf8'), dsl);
  res = cli(['merge', victim, other, '-output', other]);
  assert.notEqual(res.status, 0);

  // pull must not overwrite an existing DSL file
  res = cli(['pull', '-id', '1', '-key', 'k', '-output', victim,
    '-url', 'https://127.0.0.1:1']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /není to Structurizr JSON/);
  assert.equal(fs.readFileSync(victim, 'utf8'), dsl);

  res = cli(['export', victim, '--bogus-flag']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Neznámý přepínač/);
  res = cli(['export', victim, '-format']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /vyžaduje hodnotu/);
  res = cli(['export', victim, '-format', 'mermaid', 'extra-positional'],
    { cwd: dir });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /neočekávaný argument/);
  assert.ok(!fs.existsSync(path.join(dir, 'workspace.json')));
  // -- separator: file after -- is positional even if it looks odd
  res = cli(['validate', '--', victim]);
  assert.equal(res.status, 0, res.stderr);
  // merge with [] JSON
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '[]');
  res = cli(['merge', victim, empty, '-output', path.join(dir, 'out.json')]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /není Structurizr JSON/);
  // per-view export without views
  const noViews = path.join(dir, 'noviews.dsl');
  fs.writeFileSync(noViews, 'workspace "T" { model { a = softwareSystem "A" } }');
  res = cli(['export', noViews, '-format', 'mermaid']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /nemá žádné pohledy/);
  // help lists formats incl. wsd alias; wsd format works
  res = cli(['--help']);
  assert.match(res.stdout, /wsd/);
  assert.match(res.stdout, /ilograph/);
  assert.ok(FORMATS.wsd);
});

test('CLI: terminal injection sanitized, long unicode file name within byte limit', () => {
  const dir = tmp();
  const evil = path.join(dir, 'evil.json');
  const json = baseJson();
  json.model.people[0].name = 'Alice\u001b[31mRED\u0000\nFAKE\tROW';
  fs.writeFileSync(evil, JSON.stringify(json));
  const res = cli(['list', evil]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!res.stdout.includes('\u001b'), 'no ESC in output');
  assert.ok(!res.stdout.includes('\u0000'));
  assert.ok(!/^FAKE/m.test(res.stdout), 'no spoofed row');

  const longName = 'ž'.repeat(120) + '.dsl';
  const longFile = path.join(dir, longName);
  fs.writeFileSync(longFile, 'workspace "T" { model { a = softwareSystem "A" } }');
  const outDir = path.join(dir, 'out');
  const res2 = cli(['export', longFile, '-format', 'json', '-output', outDir]);
  assert.equal(res2.status, 0, res2.stderr);
  for (const f of fs.readdirSync(outDir)) {
    assert.ok(Buffer.byteLength(f, 'utf8') <= 200, f);
  }
});

// ------------------------------------------------------------------- V5
test('V5: docs exclude ReDoS pattern rejected fast; glob works; BOM/code heading/date', () => {
  const dir = tmp();
  const docsDir = path.join(dir, 'docs');
  fs.mkdirSync(docsDir);
  fs.writeFileSync(path.join(docsDir, 'a'.repeat(28) + 'b.md'), '# X');
  fs.writeFileSync(path.join(docsDir, '01-intro.md'),
    '\uFEFF```\n# Not Title\n```\n# Real Title\nBody');
  const started = Date.now();
  assert.throws(() => importDocumentation(docsDir, ['(a+)+$']),
    /Nebezpečný exclude vzor/);
  assert.ok(Date.now() - started < 2000, 'must not hang');
  const docs = importDocumentation(docsDir, ['*.md'.replace('*', 'a*')]);
  assert.equal(docs.sections.length, 1);
  assert.equal(docs.sections[0].title, 'Real Title');
  assert.ok(!docs.sections[0].content.startsWith('\uFEFF'));

  const adrDir = path.join(dir, 'adr');
  fs.mkdirSync(adrDir);
  fs.writeFileSync(path.join(adrDir, '0001-use-x.md'),
    '# 1. Use X\n\nMentioned 2020-01-01 in prose.\n\n## Date\n\n2026-02-03\n\n' +
    '## Status\n\nAccepted\n');
  const decisions = importDecisions(adrDir);
  assert.equal(decisions[0].date, '2026-02-03');
  assert.equal(decisions[0].title, 'Use X');
});

// ------------------------------------------------------------- V6/S10/S11
test('V6: malformed JSON shapes give clear errors; coercions warn instead of crashing exporters', async () => {
  assert.throws(() => fromStructurizrJson({ model: [], views: [] }),
    /model musí být objekt/);
  assert.throws(() => fromStructurizrJson({ model: 'x', views: 1 }),
    /model musí být objekt/);
  assert.throws(() => fromStructurizrJson(
    { model: { people: {} }, views: {} }), /model\.people musí být pole/);
  assert.throws(() => fromStructurizrJson(
    { model: { people: [null] }, views: {} }), /model\.people\[0\] musí být objekt/);
  assert.throws(() => fromStructurizrJson({ model: {}, views: {
    systemLandscapeViews: [{ key: 'l', elements: {} }] } }),
    /elements musí být pole/);
  assert.throws(() => fromStructurizrJson({ model: { people: [
    { id: '1', name: 'A', relationships: [null] }] }, views: {} }),
    /relationships\[0\] musí být objekt/);
  assert.throws(() => fromStructurizrJson({ model: {}, views: {
    configuration: { styles: { elements: {} } } } }),
    /styles\.elements musí být pole/);

  // filtered tags as string: normalized, DSL export works
  const json = baseJson();
  json.views.filteredViews = [{ key: 'f', baseViewKey: 'land',
    mode: 'Include', tags: 'T1,T2' }];
  const ws = fromStructurizrJson(json);
  assert.deepEqual(ws.views.find(v => v.key === 'f').filterTags, ['T1', 'T2']);
  assert.match(exportDsl(ws), /filtered "land" include "T1,T2" "f"/);
  // static site with malformed styles in JSON must fail at import, not
  // leave a half-written site
  const dir = tmp();
  assert.throws(() => fromStructurizrJson({ model: {}, views: {
    configuration: { styles: { elements: {} } } } }));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('S10/S11: duplicate numeric IDs and unknown references warn, no phantom DSL', () => {
  const json = {
    name: 'T',
    model: {
      people: [
        { id: '1', name: 'Alice', relationships: [
          { id: '10', sourceId: '1', destinationId: '1', description: 'self' },
          { id: '11', sourceId: '1', destinationId: '999', description: 'ghost' }] },
        { id: '1', name: 'Bob', relationships: [] },
      ],
      deploymentNodes: [{ id: '5', name: 'Server', environment: 'Prod',
        containerInstances: [{ id: '6', name: 'Web', containerId: '777' }] }],
    },
    views: {
      systemContextViews: [{ key: 'ctx', softwareSystemId: '555',
        elements: [{ id: '1' }], relationships: [] }],
      filteredViews: [{ key: 'f', baseViewKey: 'nope', mode: 'Exclude',
        tags: ['T'] }],
      dynamicViews: [{ key: 'dyn', relationships: [
        { id: '888', order: '1' }] }],
      configuration: {},
    },
  };
  const ws = fromStructurizrJson(json);
  const messages = ws.warnings.map(w => w.message).join('\n');
  assert.match(messages, /Duplicitní ID '1'/);
  assert.match(messages, /neznámý prvek s ID '999'/);
  assert.match(messages, /neznámý prvek s ID '777'/);
  assert.match(messages, /neznámý prvek s ID '555'/);
  assert.match(messages, /neznámý základní pohled 'nope'/);
  assert.match(messages, /neznámý vztah '888'/);
  const self = ws.model.relationships.find(r => r.description === 'self');
  assert.equal(self.sourceId, 'alice');
  assert.equal(self.destinationId, 'alice', 'first id wins, not bob->bob');
  const dsl = exportDsl(ws);
  assert.doesNotMatch(dsl, /e_888|e_999|1:  ->/);
  const back = parseDsl(dsl);
  assert.ok(back.model.elements.some(e => e.id === 'alice'));
  assert.ok(back.model.elements.some(e => e.id === 'bob'));
});

// --------------------------------------------------------------- V11/S14
test('V11/S14: control chars stripped in XML/HTML and text formats; markup injection escaped; newline preserved', () => {
  assert.equal(esc('a\u0000b\u001bc\uFFFE\uFFFFd'), 'abcd');
  assert.equal(esc('a\tb\nc'), 'a\tb\nc');
  const json = baseJson();
  json.model.people[0].name = 'Alice\nBob <b>[[https://evil|x]]</b> <img:https://evil/i.png> #quot; \u0001\u001b\u202E';
  json.views.systemLandscapeViews[0].title = 'Title </script> <b>x</b>';
  const ws = fromStructurizrJson(json);
  const view = ws.views[0];
  const plant = exportPlantUml(ws, view);
  assert.ok(!plant.includes('<b>') && !plant.includes('[[https://evil'));
  assert.ok(!plant.includes('<img:'));
  assert.match(plant, /Alice\\nBob/);
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u202E]/.test(plant));
  const mermaid = exportMermaid(ws, view);
  assert.ok(mermaid.includes('#35;quot#59;'), 'literal #quot; stays literal');
  assert.ok(!mermaid.includes('</script>'));
  assert.match(mermaid, /Alice<br\/>Bob/);
  const dot = exportDot(ws, view);
  assert.match(dot, /Alice\\nBob/);
  assert.ok(!/[\u0001\u001b\u202E]/.test(dot));
  const dynWs = parseDsl(`workspace "T" { model {
      a = person "A **bold** [[https://evil x]]"
      b = softwareSystem "B"
      a -> b "calls //italic// <color:red>"
    } views { dynamic * dyn { a -> b } } }`);
  dynWs.views[0].title = 'Dyn <b>title</b>';
  const wsd = exportWebSequenceDiagrams(dynWs, dynWs.views[0]);
  assert.ok(!wsd.includes('**bold**') && !wsd.includes('[[https://evil'));
  assert.ok(!wsd.includes('//italic//') && !wsd.includes('<color:'));
  assert.ok(!wsd.includes('<b>title</b>'));
});

// ------------------------------------------------------------------ S12
test('S12: DSL export losses fixed where expressible, warned where not', () => {
  const json = {
    name: 'T',
    configuration: { users: [{ username: 'a@example.com', role: 'ReadWrite' }] },
    model: {
      softwareSystems: [{ id: '1', name: 'Sys', relationships: [],
        containers: [{ id: '2', name: 'Web', description: 'orig desc',
          technology: 'orig tech', relationships: [] }] }],
      deploymentNodes: [{ id: '3', name: 'Server', environment: 'Prod',
        containerInstances: [{ id: '4', name: 'Web Custom',
          containerId: '2', description: 'custom desc',
          technology: 'custom tech' }] }],
    },
    views: {
      deploymentViews: [{ key: 'dep', softwareSystemId: '1',
        environment: 'Prod', paperSize: 'A3',
        dimensions: { width: 100, height: 50 },
        externalBoundariesVisible: false,
        elements: [{ id: '3' }, { id: '4' }],
        relationships: [] }],
      systemLandscapeViews: [{ key: 'land', elements: [{ id: '1' }],
        relationships: [] }],
      configuration: { lastSavedView: 'dep' },
    },
  };
  const ws = fromStructurizrJson(json);
  ws.model.elements[0].properties = { nested: { a: 1 }, count: 3 };
  const dsl = exportDsl(ws);
  assert.match(dsl, /description "custom desc"/);
  assert.match(dsl, /technology "custom tech"/);
  assert.doesNotMatch(dsl, /\[object Object\]/);
  assert.match(dsl, /"nested" "\{\\"a\\":1\}"/);
  const messages = ws.warnings.map(w => w.message).join('\n');
  assert.match(messages, /vlastní jméno 'Web Custom'/);
  assert.match(messages, /paperSize 'A3'/);
  assert.match(messages, /dimensions/);
  assert.match(messages, /externalBoundariesVisible=false/);
  assert.match(messages, /configuration\.users/);
  assert.match(messages, /lastSavedView 'dep'/);
  const back = parseDsl(dsl);
  const inst = back.model.elements.find(e => e.type === 'Container Instance');
  assert.equal(inst.description, 'custom desc');
  assert.equal(inst.technology, 'custom tech');

  // view-relationship override warned; dynamic response without request
  const json2 = baseJson();
  json2.views.systemLandscapeViews[0].relationships = [
    { id: '10', description: 'override', vertices: [{ x: 1, y: 2 }],
      routing: 'Orthogonal', jump: true, position: 40,
      url: 'https://example.com', properties: { k: 'v' } }];
  json2.views.dynamicViews = [{ key: 'dyn', relationships: [
    { id: '10', order: '1', response: true }] }];
  const ws2 = fromStructurizrJson(json2);
  const dsl2 = exportDsl(ws2);
  assert.match(ws2.warnings.map(w => w.message).join('\n'),
    /přepisy vztahů/);
  assert.match(ws2.warnings.map(w => w.message).join('\n'),
    /response bez předchozího requestu/);
  const back2 = parseDsl(dsl2);
  const dyn = back2.views.find(v => v.key === 'dyn');
  assert.equal(dyn.dynamicRelationships.filter(r => !r.invalid).length, 1,
    'dynamic step survives reparse');

  // newline in a name round-trips through DSL
  const ws3 = fromStructurizrJson(baseJson());
  ws3.model.elements[0].name = 'Alice\nBob';
  const back3 = parseDsl(exportDsl(ws3));
  assert.equal(back3.model.elements[0].name, 'Alice\nBob');
});

// ------------------------------------------------------------------ S13
test('S13: JSON round-trip keeps metadata, no invented identifier/technology/sections/scope fields', () => {
  const source = {
    name: 'T',
    thumbnail: 'data:image/png;base64,AAA',
    lastModifiedDate: '2026-01-02T03:04:05Z',
    lastModifiedUser: 'martin',
    lastModifiedAgent: 'test',
    model: {
      people: [{ id: '1', name: 'Alice', relationships: [] }],
      customElements: [{ id: '2', name: 'Box', metadata: 'Meta only' }],
    },
    views: {
      dynamicViews: [{ key: 'dyn', elementId: '1', elements: [],
        relationships: [] }],
      configuration: { lastSavedView: 'dyn' },
    },
  };
  const out = exportStructurizrJson(fromStructurizrJson(source));
  assert.equal(out.thumbnail, source.thumbnail);
  assert.equal(out.lastModifiedDate, source.lastModifiedDate);
  assert.equal(out.lastModifiedUser, 'martin');
  assert.equal(out.lastModifiedAgent, 'test');
  assert.equal(out.views.configuration.lastSavedView, 'dyn');
  assert.equal(out.model.people[0].properties, undefined,
    'no invented structurizr.dsl.identifier');
  assert.equal(out.model.customElements[0].technology, undefined);
  assert.equal(out.model.customElements[0].metadata, 'Meta only');
  assert.equal(out.model.softwareSystems, undefined, 'missing section stays missing');
  assert.equal(out.model.deploymentNodes, undefined);
  assert.equal(out.views.systemLandscapeViews, undefined);
  const dyn = out.views.dynamicViews[0];
  assert.equal(dyn.elementId, '1');
  assert.equal(dyn.softwareSystemId, undefined, 'no extra scope field');
  assert.equal(dyn.containerId, undefined);
});

// ------------------------------------------------------------------ S15
test('S15: static site renders before writing, cleans stale pages, refuses foreign files, no external image assets', async () => {
  const dir = tmp();
  const broken = {
    name: 'T\u0000\u001b', description: '',
    model: { elements: [{ id: 'a', name: 'A', type: 'Software System' }],
      relationships: [] },
    views: [{ key: 'v', type: 'systemlandscape', title: 'V',
      include: ['a'], exclude: [], dynamicRelationships: [], animation: [] }],
    styles: { elements: [], relationships: [] }, themes: [],
  };
  await assert.rejects(() => exportStaticSite(broken, dir));
  assert.deepEqual(fs.readdirSync(dir), [], 'no half-written site');

  const ws = parseDsl(`workspace "T" { model { a = softwareSystem "A" }
    views {
      systemLandscape land { include * }
      image * img { image "https://evil.example/x.png" }
      image * img2 { image "//evil.example/x.png" }
      image * img3 { image "/etc/passwd" }
      image * img4 { image "data:image/svg+xml,<svg onload=alert(1)>" }
    } }`);
  ws.name = 'T\u0000\u001b[31m';
  const written = await exportStaticSite(ws, dir);
  assert.ok(written.includes('index.html'));
  for (const f of written) {
    const html = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!html.includes('\u0000') && !html.includes('\u001b'), f);
    assert.ok(!/<img src="(https?:|\/\/|\/|data:image\/svg)/.test(html), f);
  }
  // stale page cleanup on re-export with fewer views
  ws.views = ws.views.filter(v => v.key === 'land');
  await exportStaticSite(ws, dir);
  assert.ok(!fs.existsSync(path.join(dir, 'img.html')), 'stale page removed');
  assert.ok(fs.existsSync(path.join(dir, 'land.html')));
  // foreign file is not silently overwritten
  const dir2 = tmp();
  fs.writeFileSync(path.join(dir2, 'index.html'), 'mine');
  await assert.rejects(() => exportStaticSite(ws, dir2), /přepsal existující/);
  assert.equal(fs.readFileSync(path.join(dir2, 'index.html'), 'utf8'), 'mine');
  await exportStaticSite(ws, dir2, { force: true });
  assert.match(fs.readFileSync(path.join(dir2, 'index.html'), 'utf8'),
    /Pohledy/);
});

// ------------------------------------------------------------------ S17
test('S17: MCP protocol errors, notifications, batch, id types, version negotiation, unknown tool/view', () => {
  const dir = tmp();
  const file = path.join(dir, 'w.dsl');
  fs.writeFileSync(file,
    'workspace "T" { model { a = softwareSystem "A" } ' +
    'views { systemLandscape land { include * } } }');
  const replies = mcp([
    'not json at all',
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    JSON.stringify({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize',
      params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize',
      params: { protocolVersion: '1999-01-01' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'no_such_tool' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'export_view',
        arguments: { file, format: 'json', view: 'nope' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'export_view',
        arguments: { file, format: 'wsd', view: 'land' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'unknown/method' }),
  ]);
  assert.equal(replies[0].error.code, -32700);
  assert.equal(replies[0].id, null);
  // notification produced no reply: next is the batch error
  assert.equal(replies[1].error.code, -32600);
  assert.match(replies[1].error.message, /batch/);
  assert.equal(replies[2].error.code, -32600);
  assert.equal(replies[3].result.protocolVersion, '2024-11-05');
  assert.notEqual(replies[4].result.protocolVersion, '1999-01-01');
  assert.match(replies[5].result.content[0].text, /Unknown tool: no_such_tool/);
  assert.match(replies[6].result.content[0].text, /Unknown view: nope/);
  assert.equal(replies[7].result.isError, undefined);
  assert.equal(replies[8].error.code, -32601);
  assert.equal(replies.length, 9);
});

// ------------------------------------------------------------------ S19
test('S19: components ignore strings/templates, unicode names, symlink dirs, skipped dirs warned', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'real'));
  fs.writeFileSync(path.join(dir, 'real', 'b.ts'), 'export class B {}\n');
  try { fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'linked'), 'junction'); }
  catch (e) { if (!['EPERM','EACCES','ENOSYS'].includes(e.code)) throw e; }
  fs.mkdirSync(path.join(dir, '.hidden'));
  fs.writeFileSync(path.join(dir, '.hidden', 'h.ts'), 'export class H {}\n');
  fs.writeFileSync(path.join(dir, 'main.ts'), [
    'const s = "import { X } from \'./real/b\'; export class Fake {}";',
    'const t = `import { Y } from "./real/b"; export class AlsoFake {}`;',
    'const r = /import { Z } from ".\\/real\\/b"/;',
    'export class PřílišDlouhý {}',
  ].join('\n'));
  const found = findComponents(dir);
  const main = found.components.find(c => c.file === 'main.ts');
  assert.equal(main.name, 'PřílišDlouhý');
  assert.deepEqual(found.relationships, [],
    'no relationships from string/template/regex contents');
  assert.ok(found.components.some(c => c.file === 'linked/b.ts' ||
    c.file === 'real/b.ts'), 'symlinked or real dir scanned');
  assert.ok(!found.components.some(c => c.file.includes('.hidden')));
  assert.ok(found.warnings.some(w => /skrytý/.test(w)),
    'hidden dir skip is warned: ' + found.warnings.join('; '));

  // depth limit warned
  const deep = tmp();
  let current = deep;
  for (let i = 0; i < 15; i++) {
    current = path.join(current, `d${i}`);
    fs.mkdirSync(current);
  }
  fs.writeFileSync(path.join(current, 'leaf.ts'), 'export class Leaf {}\n');
  const deepFound = findComponents(deep);
  assert.ok(deepFound.warnings.some(w => /hloubka/.test(w)),
    deepFound.warnings.join('; '));
});

// ------------------------------------------------------------ low items
test('low: themes copy + arbitrary URL, load empty/.dsl-JSON, merge animations/duplicate canonical, JSON empty name/dup view keys', () => {
  const styles = themeStyles('kubernetes');
  styles[0].background = 'mutated';
  assert.notEqual(themeStyles('kubernetes')[0].background, 'mutated');
  assert.equal(normalizeThemeName(
    'https://evil.example/kubernetes/theme.json'), null);
  assert.equal(normalizeThemeName(
    'https://example.com/themes/kubernetes/theme.json'), null);
  assert.equal(normalizeThemeName(
    'https://static.structurizr.com/themes/kubernetes-2023.01.31/theme.json'),
    'kubernetes');

  assert.throws(() => parseWorkspaceSource('', 'x.dsl'), /Prázdný soubor/);
  assert.throws(() => parseWorkspaceSource('   \n', 'x.json'), /Prázdný soubor/);
  assert.throws(() => parseWorkspaceSource(
    '{"model":{},"views":{}}', 'x.dsl'), /obsahuje JSON/);

  const target = {
    model: { softwareSystems: [
      { id: '1', name: 'A', relationships: [] },
      { id: '2', name: 'A', relationships: [] }] },
    views: { systemLandscapeViews: [{ key: 'land',
      elements: [{ id: '1', x: 0, y: 0 }, { id: '2', x: 0, y: 0 }],
      relationships: [],
      animations: [{ elements: ['1'], relationships: [] }] }],
      configuration: {} },
  };
  const source = {
    model: { softwareSystems: [
      { id: '1', name: 'A', relationships: [] },
      { id: '2', name: 'A', relationships: [] }] },
    views: { systemLandscapeViews: [{ key: 'land',
      elements: [{ id: '1', x: 50, y: 60 }, { id: '2', x: 1, y: 2 }],
      relationships: [],
      animations: [{ elements: ['1'], relationships: [] },
        { elements: ['2'], relationships: [] }] }],
      configuration: {} },
  };
  const stats = mergeLayoutInformation(target, source);
  assert.ok(stats.warnings.some(w => /Kanonické jméno/.test(w)),
    stats.warnings.join('; '));
  assert.ok(stats.animations > 0, 'animations merged when target has them');

  const ws = fromStructurizrJson({ name: '', model: {}, views: {
    systemLandscapeViews: [{ key: 'x', elements: [], relationships: [] },
      { key: 'x', elements: [], relationships: [] }] } });
  assert.equal(ws.name, 'Untitled workspace');
  assert.ok(ws.warnings.some(w => /nemá platné jméno/.test(w.message)));
  assert.ok(ws.warnings.some(w => /Duplicitní klíč pohledu 'x'/.test(w.message)));
});
