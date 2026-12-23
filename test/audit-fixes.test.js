'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit-'));

test('API: key-only auth, branch in path, lock/unlock query', async () => {
  const { WorkspaceApi } = require('../src/core/api');
  const seen = [];
  const api = new WorkspaceApi({
    url: 'https://example.test/', workspaceId: '42', apiKey: 'key',
    apiSecret: 'ignored', branch: 'feature/x', user: 'a@b', agent: 'agent/1',
    fetchImpl: async (url, opts) => {
      seen.push({ url, opts });
      return { ok: true, status: 200, text: async () => '{"success":true}' };
    },
  });
  await api.getWorkspace();
  await api.lock();
  await api.unlock();
  assert.equal(seen[0].url, 'https://example.test/workspace/42/branch/feature/x');
  assert.equal(seen[0].opts.headers['X-Authorization'], 'key');
  assert.equal(seen[0].opts.headers.Nonce, undefined);
  assert.equal(seen[1].opts.method, 'PUT');
  assert.equal(seen[1].url, 'https://example.test/workspace/42/lock?user=a%40b&agent=agent%2F1');
  assert.equal(seen[2].opts.method, 'DELETE');
  assert.equal(seen[2].url, seen[1].url);
  // main branch = no branch segment; no secret needed at all
  const main = new WorkspaceApi({ workspaceId: 1, apiKey: 'k', branch: 'main',
    fetchImpl: async (url) => ({ ok: true, text: async () => JSON.stringify({ url }) }) });
  assert.match((await main.getWorkspace()).url, /\/workspace\/1$/);
});

test('API push: merges remote layout/settings (not animations), stamps real id', async () => {
  const { WorkspaceApi } = require('../src/core/api');
  const remote = {
    id: 42,
    model: { softwareSystems: [
      { id: '10', name: 'A', relationships: [{ id: '99', sourceId: '10', destinationId: '11', description: 'uses' }] },
      { id: '11', name: 'B', relationships: [] },
    ] },
    views: {
      systemLandscapeViews: [{
        key: 'landscape', paperSize: 'A3', dimensions: { width: 100, height: 50 },
        elements: [{ id: '10', x: 5, y: 6 }, { id: '11', x: 7, y: 8 }],
        relationships: [{ id: '99', vertices: [{ x: 1, y: 2 }], position: 40, routing: 'Orthogonal' }],
        animations: [{ elements: ['10'], relationships: ['99'] }],
      }],
      configuration: { lastSavedView: 'landscape' },
    },
  };
  const local = {
    id: 0,
    model: { softwareSystems: [
      { id: '1', name: 'A', relationships: [{ id: '3', sourceId: '1', destinationId: '2', description: 'uses' }] },
      { id: '2', name: 'B', relationships: [] },
    ] },
    views: { systemLandscapeViews: [{
      key: 'landscape',
      elements: [{ id: '1' }, { id: '2' }],
      relationships: [{ id: '3' }],
    }], configuration: {} },
  };
  let put = null;
  const api = new WorkspaceApi({ workspaceId: 42, apiKey: 'k', user: 'u@h',
    fetchImpl: async (url, opts) => {
      if (opts.method === 'GET') return { ok: true, text: async () => JSON.stringify(remote) };
      put = { url, body: JSON.parse(opts.body) };
      return { ok: true, text: async () => '{"success":true}' };
    } });
  await api.putWorkspace(local);
  assert.equal(put.body.id, 42);
  const view = put.body.views.systemLandscapeViews[0];
  assert.deepEqual(view.elements, [{ id: '1', x: 5, y: 6 }, { id: '2', x: 7, y: 8 }]);
  assert.deepEqual(view.relationships[0].vertices, [{ x: 1, y: 2 }]);
  assert.equal(view.relationships[0].position, 40);
  assert.equal(view.paperSize, 'A3');
  assert.equal(view.animations, undefined); // deleted animations must not resurrect from remote
  assert.equal(put.body.views.configuration.lastSavedView, 'landscape');
  assert.equal(local.id, 0); // caller's object untouched
});

test('themes: real DSL theme URLs map to built-in themes', () => {
  const { themeStyles, normalizeThemeName } = require('../src/core/themes');
  for (const [ref, key] of [
    ['https://static.structurizr.com/themes/amazon-web-services-2023.01.31/theme.json', 'amazon-web-services'],
    ['https://static.structurizr.com/themes/amazon-web-services-2020.04.30/theme.json', 'amazon-web-services'],
    ['https://static.structurizr.com/themes/microsoft-azure-2024.07.15/theme.json', 'microsoft-azure'],
    ['https://static.structurizr.com/themes/google-cloud-platform-2023.01.31/theme.json', 'google-cloud-platform'],
    ['https://static.structurizr.com/themes/kubernetes-2023.01.31/theme.json', 'kubernetes'],
    ['https://static.structurizr.com/themes/default/theme.json', 'default'],
    ['Amazon Web Services', 'amazon-web-services'],
    ['amazon-web-services', 'amazon-web-services'],
  ]) {
    assert.equal(normalizeThemeName(ref), key, ref);
    assert.ok(themeStyles(ref).length > 0, ref);
  }
  assert.deepEqual(themeStyles('https://example.com/themes/unknown-2020.01/theme.json'), []);
  assert.deepEqual(themeStyles('unknown-theme'), []);
});

test('static site: links match sanitized names, "index" view does not clobber index', async () => {
  const { exportStaticSite } = require('../src/core/staticsite');
  const { parseDsl } = require('../src/core/parser');
  const dir = tmp();
  const ws = parseDsl(`workspace "T" {
    model { a = softwareSystem "A" }
    views {
      systemLandscape index { include * }
      systemLandscape "a/b c" { include * }
      systemLandscape a_b_c { include * }
    } }`);
  const written = await exportStaticSite(ws, dir);
  assert.equal(new Set(written.map(f => f.toLowerCase())).size, written.length);
  for (const f of written) assert.ok(fs.existsSync(path.join(dir, f)), f);
  const index = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.match(index, /<h2>Pohledy<\/h2>/);
  for (const f of written.slice(1)) assert.ok(index.includes(`href="${f}"`), f);
  assert.ok(!written.slice(1).includes('index.html'));
});

test('components: unique ids, ./b.js resolves to b.ts, comments ignored', () => {
  const { findComponents } = require('../src/core/components');
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a', 'b.ts'), 'export class B {}\n');
  fs.writeFileSync(path.join(dir, 'a-b.ts'), 'export class AB {}\n');
  fs.writeFileSync(path.join(dir, 'main.ts'), [
    'import { B } from "./a/b.js";',
    '// import { X } from "./a-b";',
    '/* import { Y } from "./a-b";',
    '   export class Commented {} */',
    'const url = "https://example.com//not-a-comment";',
    'export class Main {}',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'dup.js'), 'export class DupJs {}\n');
  fs.writeFileSync(path.join(dir, 'dup.ts'), 'export class DupTs {}\n');
  const found = findComponents(dir);
  const ids = found.components.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length, ids.join(','));
  const main = found.components.find(c => c.file === 'main.ts');
  assert.equal(main.name, 'Main');
  assert.deepEqual(found.relationships.map(r => `${r.source}->${r.destination}`),
    [`${main.id}->${found.components.find(c => c.file === 'a/b.ts').id}`]);
});

test('MCP: ping returns {}, unknown export_view key errors', () => {
  const dir = tmp();
  const file = path.join(dir, 'w.dsl');
  fs.writeFileSync(file, 'workspace "T" { model { a = softwareSystem "A" } views { systemLandscape landscape { include * } } }');
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'export_view', arguments: { file, format: 'mermaid', view: 'nope' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'export_view', arguments: { file, format: 'mermaid', view: 'landscape' } } },
  ].map(m => JSON.stringify(m)).join('\n') + '\n';
  const res = spawnSync(process.execPath, [path.join(ROOT, 'bin/mcp.js')],
    { input, encoding: 'utf8', timeout: 30000 });
  const replies = res.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(replies.find(r => r.id === 1).result, {});
  const bad = replies.find(r => r.id === 2).result;
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /Unknown view: nope/);
  assert.match(replies.find(r => r.id === 3).result.content[0].text, /flowchart/);
});

test('CLI: export from .json is not named x.json-…; pull/lock need no local file', () => {
  const dir = tmp();
  const dsl = path.join(dir, 'x.dsl');
  fs.writeFileSync(dsl, 'workspace "T" { model { a = softwareSystem "A" } views { systemLandscape landscape { include * } } }');
  execFileSync(process.execPath,
    [path.join(ROOT, 'bin/structurizr.js'), 'export', dsl, '-format', 'json', '-output', dir],
    { encoding: 'utf8' });
  const jsonFile = path.join(dir, 'x.json');
  assert.ok(fs.existsSync(jsonFile));
  const out = execFileSync(process.execPath,
    [path.join(ROOT, 'bin/structurizr.js'), 'export', jsonFile, '-format', 'mermaid', '-output', dir],
    { encoding: 'utf8' });
  assert.match(out, /x-landscape\.mmd/);
  assert.ok(!out.includes('x.json-'));
  // lock with flags only must get as far as the API call (connection refused
  // to a dead local port), not fail on a missing local file first.
  const res = spawnSync(process.execPath,
    [path.join(ROOT, 'bin/structurizr.js'), 'lock', '-id', '1', '-key', 'k',
     '-url', 'http://127.0.0.1:1'],
    { encoding: 'utf8', timeout: 30000, cwd: dir });
  assert.notEqual(res.status, 0);
  assert.doesNotMatch(res.stderr, /ENOENT|Použití/);
});
