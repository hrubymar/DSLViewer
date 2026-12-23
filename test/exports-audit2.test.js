'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit2-'));
const { parseDsl } = require('../src/core/parser');
const { fromStructurizrJson } = require('../src/core/json');
const {
  exportDsl, exportMermaid, exportPlantUml, exportWebSequenceDiagrams,
  exportIlograph, exportStructurizrJson,
} = require('../src/core/exporters');
const { WorkspaceApi, mergeLayoutInformation } = require('../src/core/api');
const { exportStaticSite } = require('../src/core/staticsite');

const DEPLOY_DSL = `workspace "T" {
  configuration { scope softwaresystem }
  model {
    sys = softwareSystem "Sys" { web = container "Web"; db = container "DB" }
    web -> db "uses"
    deploymentEnvironment "Prod" {
      node = deploymentNode "Server" "desc" "Linux" "Tag1" 3 {
        webInst = containerInstance web "" "Blue"
        dbInst = containerInstance db
        lb = infrastructureNode "LB"
      }
    }
  }
  views {
    deployment sys "Prod" dep { include * }
    systemLandscape land { include * }
  }
}`;

test('JSON export: environment on instances/infrastructure, scope top-level, view order global', () => {
  const json = exportStructurizrJson(parseDsl(DEPLOY_DSL));
  const node = json.model.deploymentNodes[0];
  assert.equal(node.environment, 'Prod');
  assert.deepEqual(node.containerInstances.map(i => i.environment), ['Prod', 'Prod']);
  assert.equal(node.infrastructureNodes[0].environment, 'Prod');
  assert.equal(json.configuration.scope, 'SoftwareSystem');
  assert.equal(json.views.configuration.scope, undefined);
  const orders = Object.values(json.views).filter(Array.isArray)
    .flatMap(v => v.map(x => [x.key, x.order]));
  assert.deepEqual(Object.fromEntries(orders), { dep: 1, land: 2 });
});

test('DSL export: deploymentNode instances after tags, instance tags not deployment group', () => {
  const out = exportDsl(parseDsl(DEPLOY_DSL));
  assert.match(out, /deploymentNode "Server" "desc" "Linux" "Tag1" "3"/);
  assert.match(out, /containerInstance web "" "Blue"/);
  assert.match(out, /scope softwaresystem/);
  const back = parseDsl(out);
  const node = back.model.elements.find(e => e.id === 'node');
  assert.equal(node.instances, 3);
  assert.ok(node.tags.includes('Tag1'));
  assert.ok(!node.tags.includes('3'));
  const inst = back.model.elements.find(e => e.id === 'webInst');
  assert.ok(inst.tags.includes('Blue'));
  assert.deepEqual(inst.deploymentGroups || [], []);
});

test('replicated relationships: flagged on JSON import, not explicit in DSL export', () => {
  const json = exportStructurizrJson(parseDsl(DEPLOY_DSL));
  const back = fromStructurizrJson(json);
  const replicated = back.model.relationships.filter(r => r.replicated);
  assert.equal(replicated.length, 1);
  assert.equal(replicated[0].sourceId, 'webInst');
  const dsl = exportDsl(back);
  assert.match(dsl, /web -> db/);
  assert.doesNotMatch(dsl, /webInst -> dbInst/);
  // scope survives JSON -> DSL and JSON -> JSON
  assert.match(dsl, /scope softwaresystem/);
  assert.equal(exportStructurizrJson(back).configuration.scope, 'SoftwareSystem');
});

test('JSON view round-trip: no extra/dropped/deduped, order preserved', () => {
  const source = {
    name: 'RT',
    configuration: { scope: 'Landscape' },
    model: {
      people: [{ id: '1', name: 'User', tags: 'Element,Person', relationships: [
        { id: '10', sourceId: '1', destinationId: '2', description: 'uses', tags: 'Relationship' },
        { id: '11', sourceId: '1', destinationId: '2', description: 'uses', tags: 'Relationship' },
      ] }],
      softwareSystems: [{ id: '2', name: 'Sys', tags: 'Element,Software System',
        relationships: [{ id: '12', sourceId: '2', destinationId: '1',
          description: 'notifies', tags: 'Relationship' }],
        containers: [{ id: '3', name: 'Web', tags: 'Element,Container', relationships: [] }] }],
    },
    views: {
      containerViews: [{ key: 'cont', order: 2, softwareSystemId: '2',
        elements: [{ id: '3', x: 1, y: 2 }], relationships: [] }],
      systemLandscapeViews: [{ key: 'land', order: 1,
        // container 3 is not permitted in a landscape view; only one of
        // the two parallel relationships is in the view
        elements: [{ id: '1', x: 0, y: 0 }, { id: '2', x: 5, y: 5 }, { id: '3', x: 9, y: 9 }],
        relationships: [{ id: '10' }] }],
      configuration: {},
    },
  };
  const ws = fromStructurizrJson(source);
  assert.deepEqual(ws.views.map(v => v.key), ['land', 'cont']);
  assert.ok(ws.warnings.some(w => /není povolen/.test(w.message)));
  const out = exportStructurizrJson(ws);
  const land = out.views.systemLandscapeViews[0];
  assert.deepEqual(land.elements.map(e => e.id), ['1', '2', '3']);
  assert.deepEqual(land.relationships.map(r => r.id), ['10']);
  assert.equal(land.order, 1);
  assert.equal(out.views.containerViews[0].order, 2);
  assert.equal(out.configuration.scope, 'Landscape');
});

test('API: HTTP 200 with success:false is a failure (lock held by someone else)', async () => {
  const api = new WorkspaceApi({ workspaceId: 1, apiKey: 'k', user: 'u@h',
    fetchImpl: async () => ({ ok: true, status: 200,
      text: async () => JSON.stringify({ success: false, message: 'locked by other' }) }) });
  await assert.rejects(() => api.lock(), /locked by other/);
});

test('layout merge: skips autoLayout views, key+type match, no resurrecting animations/autolayout', () => {
  const target = {
    model: { softwareSystems: [{ id: '1', name: 'A', relationships: [] }] },
    views: {
      systemLandscapeViews: [
        { key: 'auto', automaticLayout: { rankDirection: 'LeftRight' },
          elements: [{ id: '1', x: 0, y: 0 }], relationships: [] },
        { key: 'manual', elements: [{ id: '1', x: 0, y: 0 }], relationships: [] },
        { key: 'same', elements: [{ id: '1', x: 0, y: 0 }], relationships: [] },
      ],
      containerViews: [
        { key: 'same', elements: [{ id: '1', x: 0, y: 0 }], relationships: [] },
      ],
      configuration: {},
    },
  };
  const source = {
    model: { softwareSystems: [{ id: '9', name: 'A', relationships: [] }] },
    views: {
      systemLandscapeViews: [
        { key: 'auto', elements: [{ id: '9', x: 10, y: 10 }], relationships: [],
          animations: [{ elements: ['9'] }] },
        { key: 'manual', automaticLayout: { rankDirection: 'TopBottom' },
          elements: [{ id: '9', x: 20, y: 20 }], relationships: [],
          animations: [{ elements: ['9'] }] },
        { key: 'same', elements: [{ id: '9', x: 30, y: 30 }], relationships: [] },
      ],
      containerViews: [
        { key: 'same', elements: [{ id: '9', x: 40, y: 40 }], relationships: [] },
      ],
      configuration: {},
    },
  };
  mergeLayoutInformation(target, source);
  const [auto, manual, same] = target.views.systemLandscapeViews;
  assert.deepEqual([auto.elements[0].x, auto.elements[0].y], [0, 0]);
  assert.deepEqual([manual.elements[0].x, manual.elements[0].y], [20, 20]);
  assert.equal(manual.automaticLayout, undefined);
  assert.equal(manual.animations, undefined);
  assert.equal(same.elements[0].x, 30);
  assert.equal(target.views.containerViews[0].elements[0].x, 40);
});

test('layout merge: canonical name distinguishes instanceId and environment', () => {
  const deployment = (prefix, env, x1, x2) => ({
    model: {
      softwareSystems: [{ id: `${prefix}1`, name: 'Sys', relationships: [],
        containers: [{ id: `${prefix}2`, name: 'Web', relationships: [] }] }],
      deploymentNodes: [{ id: `${prefix}3`, name: 'Server', environment: env,
        relationships: [], children: [], infrastructureNodes: [],
        softwareSystemInstances: [],
        containerInstances: [
          { id: `${prefix}4`, name: 'Web', containerId: `${prefix}2`, instanceId: 1, relationships: [] },
          { id: `${prefix}5`, name: 'Web', containerId: `${prefix}2`, instanceId: 2, relationships: [] },
        ] }],
    },
    views: { deploymentViews: [{ key: 'dep', environment: env,
      elements: [{ id: `${prefix}4`, x: x1, y: 0 }, { id: `${prefix}5`, x: x2, y: 0 }],
      relationships: [] }], configuration: {} },
  });
  const target = deployment('', 'Prod', 0, 0);
  mergeLayoutInformation(target, deployment('9', 'Prod', 111, 222));
  assert.deepEqual(target.views.deploymentViews[0].elements.map(e => e.x), [111, 222]);
  // same names in another environment must not match by canonical name;
  // ids differ too, so nothing is copied
  const target2 = deployment('', 'Prod', 0, 0);
  const otherEnv = deployment('9', 'Dev', 111, 222);
  // remove the name fallback ambiguity by renaming instances in target
  mergeLayoutInformation(target2, otherEnv);
  // canonical names differ by environment and the type+name fallback
  // is ambiguous (two instances named Web), so nothing is copied
  assert.deepEqual(target2.views.deploymentViews[0].elements.map(e => e.x), [0, 0]);
});

test('DSL export losses: image/custom description, edgeSeparation, implied, documentation, mapExpression', () => {
  const ws = parseDsl(`workspace "T" {
    model {
      !impliedRelationships false
      a = softwareSystem "A" { b = container "B" }
      c = softwareSystem "C"
      b -> c "uses"
    }
    views {
      container a cont { include * autoLayout lr 100 200 50 false }
      image * img { description "Image desc" image "https://example.com/x.png" }
      custom cust { title "Custom title" description "Custom desc" include * }
    } }`);
  ws.documentation = { sections: [{ title: 'Intro', format: 'Markdown',
    content: '# Hello\nBody text' }], decisions: [{ title: 'Use X',
    status: 'Accepted', content: 'Because.' }] };
  ws.model.elements.find(e => e.id === 'a').documentation =
    { sections: [{ title: 'A docs', content: 'Element body' }], decisions: [] };
  const out = exportDsl(ws);
  assert.match(out, /!impliedRelationships false/);
  assert.match(out, /autoLayout lr 100 200 50 false/);
  assert.match(out, /image \* "img" \{[^}]*description "Image desc"/s);
  assert.match(out, /custom "cust" \{[^}]*title "Custom title"[^}]*description "Custom desc"/s);
  assert.match(out, /documentation section "Intro"/);
  assert.match(out, /\/\/ # Hello/);
  assert.match(out, /decision "Use X" \(Accepted\)/);
  assert.match(out, /documentation section "A docs"/);
  const back = parseDsl(out);
  assert.equal(back.views.find(v => v.key === 'img').description, 'Image desc');
  assert.equal(back.views.find(v => v.key === 'cust').description, 'Custom desc');
  assert.equal(back.views.find(v => v.key === 'cont').autoLayout.edgeSeparation, 50);

  // mapExpression: a.b must not cascade through the existing a_b
  const ws2 = parseDsl(`workspace "T" { model {
      x = softwareSystem "X" { y = container "Y" }
      x_y = softwareSystem "XY"
    } views { container x cont { include x.y x_y } } }`);
  // simulate hierarchical ids a.b / a_b
  ws2.model.elements.find(e => e.id === 'y').id = 'x.y';
  ws2.views[0].include = ['x.y', 'x_y'];
  ws2.views[0].scopeId = 'x';
  const out2 = exportDsl(ws2);
  assert.match(out2, /include x_y x_y_2/);
});

test('exporters: groupSeparator, Mermaid subgraph collision, WSD, PlantUML, Ilograph', () => {
  const ws = parseDsl(`workspace "T" {
    model {
      properties { "structurizr.groupSeparator" "::" }
      group "Outer::Inner" {
        a = softwareSystem "A"
        b = softwareSystem "B"
      }
      user = person "User"
      user -> a "uses" "" "AsyncTag"
      a -> b "calls"
    }
    views {
      systemLandscape land { include * autoLayout lr }
      dynamic * dyn { user -> a "uses" a -> b "calls" }
    } }`);
  // make the first relationship asynchronous for WSD
  ws.model.relationships.find(r => r.sourceId === 'user').interactionStyle = 'Asynchronous';
  const land = ws.views.find(v => v.key === 'land');
  const mermaid = exportMermaid(ws, land);
  assert.match(mermaid, /subgraph \w+ \["Outer"\]/);
  assert.match(mermaid, /subgraph \w+ \["Inner"\]/);
  assert.doesNotMatch(mermaid, /subgraph \w+ \["Outer::Inner"\]/);
  const subgraphIds = [...mermaid.matchAll(/subgraph (\S+) \[/g)].map(m => m[1]);
  assert.equal(new Set(subgraphIds).size, subgraphIds.length);
  for (const id of subgraphIds) {
    assert.doesNotMatch(mermaid, new RegExp(`^\\s*${id}\\["`, 'm'),
      `subgraph id ${id} collides with node id`);
  }
  const plantuml = exportPlantUml(ws, land);
  assert.match(plantuml, /left to right direction/);
  assert.match(plantuml, /SHOW_LEGEND\(true\)/);
  land.properties = { 'c4plantuml.legend': 'false' };
  assert.match(exportPlantUml(ws, land), /SHOW_LEGEND\(false\)/);

  const dyn = ws.views.find(v => v.key === 'dyn');
  dyn.dynamicRelationships.push({ order: '3', sourceId: 'a', destinationId: 'user',
    description: 'responds', technology: '', response: true,
    relationshipId: ws.model.relationships.find(r => r.sourceId === 'a').id });
  const wsd = exportWebSequenceDiagrams(ws, dyn);
  assert.match(wsd, /actor "User" as user/);
  assert.match(wsd, /user->>a:/);
  assert.match(wsd, /a-->user:/);

  const ilograph = exportIlograph(ws);
  assert.match(ilograph, /name: "Static Structure"/);
  assert.match(ilograph, /name: "Dynamic: /);
  assert.match(ilograph, /sequence:/);
  assert.doesNotMatch(ilograph, /name: "System Landscape"/);
  const deployIlograph = exportIlograph(parseDsl(DEPLOY_DSL));
  assert.match(deployIlograph, /name: "Deployment - Prod"/);
});

test('CLI: --format=json honored, filename collisions, inspect exit code', () => {
  const dir = tmp();
  const file = path.join(dir, 'w.dsl');
  fs.writeFileSync(file, `workspace "T" { model {
      a = softwareSystem "A"
    } views {
      systemLandscape "a/b" { include * }
      systemLandscape a_b { include * }
    } }`);
  const outDir = path.join(dir, 'out');
  let res = spawnSync(process.execPath,
    [path.join(ROOT, 'bin/structurizr.js'), 'export', file,
     '--format=mermaid', `--output=${outDir}`],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  const files = fs.readdirSync(outDir).sort();
  assert.equal(files.length, 2, files.join(','));
  assert.ok(files.every(f => f.endsWith('.mmd')));
  res = spawnSync(process.execPath,
    [path.join(ROOT, 'bin/structurizr.js'), 'export', file,
     '--format=json', `--output=${outDir}`],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(outDir, 'w.json')));
  // inspect: findings (even non-error) -> nonzero exit
  res = spawnSync(process.execPath,
    [path.join(ROOT, 'bin/structurizr.js'), 'inspect', file],
    { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(res.status, 0, res.stdout);
  assert.match(res.stdout, /\[(info|warning|error)\]/);
});

test('MCP: export without views works for JSON, responses in order', () => {
  const dir = tmp();
  const file = path.join(dir, 'w.dsl');
  fs.writeFileSync(file, 'workspace "T" { model { a = softwareSystem "A" } }');
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'export_view', arguments: { file, format: 'json' } } },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'export_view', arguments: { file, format: 'dsl' } } },
  ].map(m => JSON.stringify(m)).join('\n') + '\n';
  const res = spawnSync(process.execPath, [path.join(ROOT, 'bin/mcp.js')],
    { input, encoding: 'utf8', timeout: 30000 });
  const replies = res.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3]);
  assert.match(replies[0].result.content[0].text, /"softwareSystems"/);
  assert.equal(replies[0].result.isError, undefined);
  assert.match(replies[2].result.content[0].text, /workspace "T"/);
});

test('static site: image view content, element documentation, long view key', async () => {
  const dir = tmp();
  const longKey = 'k'.repeat(300);
  const ws = parseDsl(`workspace "T" { model { a = softwareSystem "A" }
    views {
      image * img { description "Pic" image "https://example.com/x.png" }
      systemLandscape ${longKey} { include * }
    } }`);
  ws.model.elements[0].documentation =
    { sections: [{ title: 'A docs', content: 'Element body text' }], decisions: [] };
  const written = await exportStaticSite(ws, dir);
  for (const f of written) {
    assert.ok(f.length <= 120, f);
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  }
  const imgPage = fs.readFileSync(path.join(dir, 'img.html'), 'utf8');
  // S15 (audit 3): external image content is not embedded as <img>
  assert.doesNotMatch(imgPage, /<img src="https:/);
  assert.match(imgPage, /https:\/\/example\.com\/x\.png/);
  const index = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.match(index, /Dokumentace prvků/);
  assert.match(index, /Element body text/);
});

test('parity tool: missing upstream checkout exits nonzero', () => {
  const res = spawnSync(process.execPath,
    [path.join(ROOT, 'tools/parity.js'), path.join(tmp(), 'nope')],
    { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(res.status, 0);
});
