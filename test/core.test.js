'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseDsl } = require('../src/core/parser');
const { resolveView, inspectWorkspace, toStructurizrJson } = require('../src/core/workspace');
const { exportMermaid, exportPlantUml, exportDot, exportDsl } = require('../src/core/exporters');
const { renderSvg } = require('../src/core/layout');

const example = (name) => fs.readFileSync(path.join(__dirname, '..', 'examples', name), 'utf8');

test('parses getting-started example', () => {
  const ws = parseDsl(example('getting-started.dsl'));
  assert.strictEqual(ws.name, 'Getting Started');
  assert.strictEqual(ws.model.elements.length, 6);
  assert.strictEqual(ws.model.relationships.filter(r => !r.implied).length, 5);
  assert.strictEqual(ws.views.length, 2);
  const db = ws.model.elements.find(e => e.id === 'database');
  assert.strictEqual(db.technology, 'PostgreSQL');
  assert.ok(db.tags.includes('Database'));
  assert.strictEqual(db.parentId, 'system');
});

test('container view shows containers + external elements, mapped relationships', () => {
  const ws = parseDsl(example('getting-started.dsl'));
  const view = ws.views.find(v => v.key === 'Containers');
  const resolved = resolveView(ws, view);
  const ids = resolved.elements.map(e => e.id).sort();
  assert.deepStrictEqual(ids, ['api', 'database', 'email', 'user', 'webapp']);
  assert.strictEqual(resolved.boundary.id, 'system');
  assert.ok(resolved.relationships.some(r => r.sourceId === 'user' && r.destinationId === 'webapp'));
});

test('system context maps container relationships onto the system', () => {
  const ws = parseDsl(example('big-bank.dsl'));
  const view = ws.views.find(v => v.key === 'SystemContext');
  const resolved = resolveView(ws, view);
  const ids = resolved.elements.map(e => e.id).sort();
  assert.deepStrictEqual(ids, ['customer', 'email', 'internetBankingSystem', 'mainframe']);
  assert.ok(resolved.relationships.some(r =>
    r.sourceId === 'customer' && r.destinationId === 'internetBankingSystem'));
});

test('deployment + dynamic views resolve', () => {
  const ws = parseDsl(example('big-bank.dsl'));
  const dep = resolveView(ws, ws.views.find(v => v.key === 'LiveDeployment'));
  assert.ok(dep.elements.some(e => e.type === 'Container Instance'));
  const dyn = resolveView(ws, ws.views.find(v => v.key === 'SignIn'));
  assert.strictEqual(dyn.relationships.length, 5);
  assert.strictEqual(dyn.relationships[0].order, '1');
});

test('archetypes, constants, include and element-block relationships', () => {
  const ws = parseDsl(`
    !const TECH "Node.js"
    workspace "T" {
      model {
        archetypes {
          webapp = container {
            technology "\${TECH}"
            tags "Web"
          }
        }
        user = person "User"
        system = softwareSystem "System" {
          app = webapp "App" "Desc" {
            -> db "Reads"
          }
          db = container "DB" "Desc" "PostgreSQL" "Database"
        }
        user -> app "Uses"
      }
      views { container system "C" { include * } }
    }`);
  const app = ws.model.elements.find(e => e.id === 'app');
  assert.strictEqual(app.technology, 'Node.js');
  assert.ok(app.tags.includes('Web'));
  assert.ok(ws.model.relationships.some(r => r.sourceId === 'app' && r.destinationId === 'db'));
});

test('!include uses the resolver', () => {
  const ws = parseDsl('workspace "T" { model { !include people.dsl } }', {
    includeResolver: (p) => {
      assert.strictEqual(p, 'people.dsl');
      return 'user = person "User" "Desc"';
    },
  });
  assert.strictEqual(ws.model.elements.length, 1);
});

test('exporters produce output', async () => {
  const ws = parseDsl(example('big-bank.dsl'));
  const view = ws.views.find(v => v.key === 'Containers');
  assert.match(exportMermaid(ws, view), /flowchart/);
  assert.match(exportMermaid(ws, view), /subgraph/);
  assert.match(exportPlantUml(ws, view), /@startuml/);
  assert.match(exportPlantUml(ws, view), /Container\(/);
  assert.match(exportDot(ws, view), /digraph/);
  const svg = await renderSvg(ws, view, resolveView(ws, view));
  assert.match(svg, /<svg/);
  assert.match(svg, /Internet Banking System/);
  const json = toStructurizrJson(ws);
  assert.strictEqual(json.model.softwareSystems.length, 3);
  assert.ok(json.views.containerViews.length >= 1);
  // DSL round-trip keeps the element count
  const ws2 = parseDsl(exportDsl(ws));
  assert.strictEqual(ws2.model.elements.length, ws.model.elements.length);
});

test('inspection flags unknown references and missing descriptions', () => {
  const ws = parseDsl(`workspace "T" { model {
      a = person "A"
      a -> ghost "Uses"
    } views { systemLandscape "L" { include * } } }`);
  const violations = inspectWorkspace(ws);
  assert.ok(violations.some(v => v.severity === 'error' && /ghost/.test(v.message)));
  assert.ok(violations.some(v => /has no description/.test(v.message)));
});

test('unsupported constructs become warnings, not crashes', () => {
  const ws = parseDsl(`workspace "T" { model {
      !script groovy { println "hi" }
      a = person "A" "Desc"
    } }`);
  assert.strictEqual(ws.model.elements.length, 1);
  assert.ok(ws.warnings.some(w => /!script/.test(w.message)));
});

test('phase 1: Structurizr JSON import and round-trip', () => {
  const { fromStructurizrJson } = require('../src/core/json');
  const { toStructurizrJson } = require('../src/core/workspace');
  const ws = parseDsl(`workspace "W" "D" {
    model {
      user = person "User" "Desc"
      sys = softwareSystem "System" "Desc" {
        app = container "App" "Desc" "Node.js"
        db = container "DB" "Desc" "PostgreSQL" "Database"
      }
      user -> app "Uses" "HTTPS"
      app -> db "Reads/writes" "SQL"
    }
    views {
      systemContext sys "Context" { include * autoLayout }
      container sys "Containers" { include * }
      dynamic sys "Flow" { user -> app "Uses" app -> db "Queries" }
      styles { element "Database" { shape cylinder } }
    }
  }`);
  const json = toStructurizrJson(ws);
  assert.strictEqual(json.views.systemContextViews[0].softwareSystemId, '2');
  assert.ok(json.views.systemContextViews[0].automaticLayout);
  const back = fromStructurizrJson(json);
  assert.strictEqual(back.model.elements.length, ws.model.elements.length);
  assert.strictEqual(back.model.relationships.length, ws.model.relationships.length);
  assert.deepStrictEqual(back.views.map(v => v.key), ['Context', 'Containers', 'Flow']);
  assert.strictEqual(back.styles.elements[0].tag, 'Database');
  const again = fromStructurizrJson(toStructurizrJson(back));
  assert.strictEqual(again.model.elements.length, ws.model.elements.length);
});

test('phase 2: default archetypes, !element and bulk parent expression', () => {
  const ws = parseDsl(`workspace {
    model {
      archetypes {
        softwareSystem {
          description "Default Description"
          tag "Default Tag"
        }
      }
      !identifiers hierarchical
      a = softwareSystem "A" {
        b = container "B" {
          c = component "C"
        }
        !elements "element.parent==b" {
          tags "Bulk"
        }
      }
      !element a.b.c {
        properties { "Name" "Value" }
      }
    }
  }`);
  const a = ws.model.elements.find(e => e.id === 'a');
  assert.strictEqual(a.description, 'Default Description');
  assert.ok(a.tags.includes('Default Tag'));
  const c = ws.model.elements.find(e => e.id === 'a.b.c');
  assert.strictEqual(c.properties.Name, 'Value');
  assert.ok(c.tags.includes('Bulk'));
});

test('phase 3: websequencediagrams, ilograph and theme exporters', () => {
  const { exportWebSequenceDiagrams, exportIlograph, exportTheme, exportPlantUml } =
    require('../src/core/exporters');
  const ws = parseDsl(`workspace "W" {
    model {
      user = person "User" "Desc"
      sys = softwareSystem "System" "Desc"
      user -> sys "Uses" "HTTPS"
    }
    views {
      systemContext sys "Context" { include * }
      dynamic sys "Flow" { user -> sys "Uses" }
      styles { element "Person" { shape person } }
    }
  }`);
  const dynamic = ws.views.find(v => v.type === 'dynamic');
  const wsd = exportWebSequenceDiagrams(ws, dynamic);
  assert.match(wsd, /actor "User" as user/);
  assert.match(wsd, /user->sys: 1\. Uses/);
  const ilograph = exportIlograph(ws);
  assert.match(ilograph, /resources:/);
  assert.match(ilograph, /from: "user"/);
  assert.strictEqual(JSON.parse(exportTheme(ws)).elements[0].tag, 'Person');
  assert.match(exportPlantUml(ws, ws.views[0]), /SHOW_LEGEND\(true\)/);
});

test('phase 4: !docs and !decisions import, expanded inspection', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { loadWorkspaceFile } = require('../src/core/load');
  const { inspectWorkspace } = require('../src/core/workspace');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-docs-'));
  fs.mkdirSync(path.join(root, 'docs'));
  fs.mkdirSync(path.join(root, 'adr'));
  fs.writeFileSync(path.join(root, 'docs', '01-context.md'), '# Context\n\nText.');
  fs.writeFileSync(path.join(root, 'docs', '02-scope.md'), '# Scope\n\nMore.');
  fs.writeFileSync(path.join(root, 'adr', '0001-use-node.md'),
    '# 1. Use Node.js\n\nDate: 2026-12-23\n\n## Status\n\nAccepted\n\n## Context\n\nWhy.');
  fs.writeFileSync(path.join(root, 'workspace.dsl'), `workspace "W" {
    !docs docs
    !decisions adr
    model {
      user = person "User"
      sys = softwareSystem "System" "Desc"
      user -> sys "Uses"
    }
    views { systemContext sys "Context" { include * } }
  }`);
  const ws = loadWorkspaceFile(path.join(root, 'workspace.dsl'));
  assert.deepStrictEqual(ws.documentation.sections.map(s => s.title), ['Context', 'Scope']);
  assert.strictEqual(ws.documentation.decisions[0].title, 'Use Node.js');
  assert.strictEqual(ws.documentation.decisions[0].status, 'Accepted');
  const violations = inspectWorkspace(ws);
  assert.ok(violations.some(v => /has no description/.test(v.message))); // person without description
  const empty = inspectWorkspace(parseDsl('workspace "E" { model {} views {} }'));
  assert.ok(empty.some(v => /model is empty/.test(v.message)));
  assert.ok(empty.some(v => /has no views/.test(v.message)));
});

test('phase 6: manual layout positions override automatic layout', async () => {
  const { renderSvg } = require('../src/core/layout');
  const { resolveView } = require('../src/core/workspace');
  const ws = parseDsl(`workspace "W" {
    model { user = person "User" sys = softwareSystem "System" user -> sys "Uses" }
    views { systemContext sys "Context" { include * } }
  }`);
  const view = ws.views[0];
  const svg = await renderSvg(ws, view, resolveView(ws, view), { user: { x: 900, y: 700 } });
  assert.match(svg, /data-id="user" data-x="900" data-y="700"/);
});

test('autolayout: barycenter ordering removes crossings, dummy routing', () => {
  const { layeredLayout } = require('../src/core/autolayout');
  // crossed bipartite graph: a->y, b->x should reorder one layer
  const { positions, edgePaths } = layeredLayout(
    ['a', 'b', 'x', 'y'],
    [{ id: '1', sourceId: 'a', destinationId: 'y' },
     { id: '2', sourceId: 'b', destinationId: 'x' },
     { id: '3', sourceId: 'a', destinationId: 'x' }],
    {});
  const edges = [['a', 'y'], ['b', 'x'], ['a', 'x']];
  let crossings = 0;
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      const d1 = positions.get(edges[i][0]).x - positions.get(edges[j][0]).x;
      const d2 = positions.get(edges[i][1]).x - positions.get(edges[j][1]).x;
      if (d1 * d2 < 0) crossings++;
    }
  }
  assert.strictEqual(crossings, 0);
  // long edge gets dummy vertices
  const long = layeredLayout(['a', 'b', 'c'],
    [{ id: '1', sourceId: 'a', destinationId: 'b' },
     { id: '2', sourceId: 'b', destinationId: 'c' },
     { id: '3', sourceId: 'a', destinationId: 'c' }], {});
  assert.strictEqual(long.edgePaths.get('3').length, 3);
  // cycle does not hang and ranks stay finite
  const cyclic = layeredLayout(['a', 'b'],
    [{ id: '1', sourceId: 'a', destinationId: 'b' },
     { id: '2', sourceId: 'b', destinationId: 'a' }], {});
  assert.ok(Number.isFinite(cyclic.positions.get('a').y));
});

test('phase 7: API client uses key-only authorization like upstream', async () => {
  const { WorkspaceApi } = require('../src/core/api');
  let seen = null;
  const api = new WorkspaceApi({ workspaceId: 1, apiKey: 'key', apiSecret: 'secret',
    fetchImpl: async (url, opts) => { seen = { url, opts };
      return { ok: true, text: async () => '{"name":"W"}' }; } });
  const ws = await api.getWorkspace();
  assert.equal(ws.name, 'W');
  assert.equal(seen.opts.headers['X-Authorization'], 'key');
  assert.equal(seen.opts.headers.Nonce, undefined);
});

test('phase 8: static site export writes index and view pages', async () => {
  const { exportStaticSite } = require('../src/core/staticsite');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-site-'));
  const ws = parseDsl('workspace "T" { model { a = softwareSystem "A" } views { systemLandscape { include * } } }');
  const written = await exportStaticSite(ws, dir);
  assert.ok(written.includes('index.html'));
  assert.ok(fs.readFileSync(path.join(dir, written[1]), 'utf8').includes('<svg'));
});

test('phase 8: built-in theme styles apply by tag', () => {
  const { themeStyles } = require('../src/core/themes');
  assert.ok(themeStyles('amazon-web-services').some(s => s.tag.includes('Lambda')));
  assert.deepEqual(themeStyles('unknown-theme'), []);
});

test('phase 9: component finder scans TS imports', () => {
  const { findComponents } = require('../src/core/components');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-comp-'));
  fs.writeFileSync(path.join(dir, 'a.ts'), 'import { B } from "./b";\nexport class A {}\n');
  fs.writeFileSync(path.join(dir, 'b.ts'), 'export class B {}\n');
  const found = findComponents(dir);
  assert.equal(found.components.length, 2);
  assert.deepEqual(found.relationships.map(r => `${r.source}->${r.destination}`), ['a->b']);
});

test('audit: include/exclude expressions and empty views', () => {
  const ws = parseDsl(`workspace { model {
      a = person "A" "d" "X"
      b = softwareSystem "B" "d" "Y"
      a -> b "uses" "t" "R"
    } views {
      systemLandscape "L" { include element.tag==X }
      systemLandscape "M" { include ->b }
      systemLandscape "N" { include b-> }
      systemLandscape "O" { include a->b }
      systemLandscape "P" { include * exclude a->b }
      systemLandscape "Q" { include element.tag!=X && element.type==SoftwareSystem }
      systemLandscape "Empty" { }
      systemContext b "Ctx" { }
    } }`);
  const ids = (key) => resolveView(ws, ws.views.find(v => v.key === key)).elements.map(e => e.id);
  assert.deepEqual(ids('L'), ['a']);
  assert.deepEqual(ids('M'), ['a', 'b']);
  assert.deepEqual(ids('N'), ['b']);
  assert.deepEqual(ids('O'), []);
  assert.deepEqual(resolveView(ws, ws.views.find(v => v.key === 'P')).relationships, []);
  assert.deepEqual(ids('Q'), ['b']);
  assert.deepEqual(ids('Empty'), []);
  assert.deepEqual(ids('Ctx'), ['b']);
});

test('audit: archetype extension, relationship archetype, dynamic views', () => {
  const ws = parseDsl(`workspace { model {
      archetypes {
        springBoot = application { technology "Spring Boot" }
        application = container { tags "App" }
        secure = --sync-> { technology "HTTPS" tags "Secure" }
        -> { technology "Default" }
      }
      u = person "U"
      s = softwareSystem "S" { api = springBoot "API" db = container "DB" }
      r1 = u --secure-> api "uses"
      api -> db "reads"
      u -> s "plain"
    } views {
      dynamic * "Flow" "desc" {
        u -> api
        { api -> db }
        { r1 }
        u -> ghost "nope"
      }
    } }`);
  const api = ws.model.elements.find(e => e.id === 'api');
  assert.strictEqual(api.technology, 'Spring Boot');
  assert.ok(api.tags.includes('App'));
  const secure = ws.model.relationships.find(r => r.identifier === 'r1');
  assert.strictEqual(secure.technology, 'HTTPS');
  assert.ok(secure.tags.includes('Secure'));
  assert.strictEqual(ws.model.relationships.find(r => r.description === 'plain').technology, 'Default');
  const view = ws.views[0];
  assert.strictEqual(view.description, 'desc');
  const resolved = resolveView(ws, view);
  assert.deepEqual(resolved.relationships.map(r => r.order), ['1', '2', '2']);
  assert.strictEqual(resolved.relationships[0].description, 'uses');
  assert.ok(ws.warnings.some(w => /ghost/.test(w.message)));
  const json = toStructurizrJson(ws);
  assert.strictEqual(json.views.dynamicViews[0].relationships[0].id, secure.id);
});

test('audit: deployment replication and hierarchical identifiers', () => {
  const ws = parseDsl(`workspace { !identifiers hierarchical model {
      s = softwareSystem "S" { api = container "API" db = container "DB" }
      s.api -> s.db "reads"
      prod = deploymentEnvironment "Prod" {
        server = deploymentNode "Server" {
          inst = containerInstance s.api
          dbInst = containerInstance s.db
        }
      }
      dev = deploymentEnvironment "Dev" {
        server = deploymentNode "Server" {
          inst = containerInstance s.api
        }
      }
    } views { deployment s "Prod" "Dep" { include * } } }`);
  assert.ok(ws.model.elements.some(e => e.id === 'prod.server.inst'));
  assert.ok(ws.model.elements.some(e => e.id === 'dev.server.inst'));
  assert.ok(!ws.model.elements.some(e => /_2$/.test(e.id)));
  const replicated = ws.model.relationships.find(r => r.replicated);
  assert.strictEqual(replicated.sourceId, 'prod.server.inst');
  assert.strictEqual(replicated.destinationId, 'prod.server.dbInst');
  assert.ok(replicated.linkedRelationshipId);
  const dep = resolveView(ws, ws.views[0]);
  assert.ok(dep.elements.every(e => !e.id.startsWith('dev.')));
});

test('audit: JSON round-trip preserves view and element metadata', () => {
  const { fromStructurizrJson } = require('../src/core/json');
  const imported = fromStructurizrJson({
    name: 'W',
    model: {
      people: [{ id: '1', name: 'User', location: 'External', tags: 'Element,Person',
        relationships: [{ id: '9', sourceId: '1', destinationId: '3', description: 'Uses',
          url: 'https://example.com', properties: { k: 'v' },
          perspectives: [{ name: 'P', description: 'd' }] }] }],
      softwareSystems: [{ id: '2', name: 'Sys', tags: 'Element,Software System', containers: [
        { id: '3', name: 'API', tags: 'Element,Container' }] }],
      customElements: [{ id: '4', name: 'Custom', metadata: 'Meta', tags: 'Element,Custom Element' }],
      deploymentNodes: [{ id: '5', name: 'Server', environment: 'Prod',
        tags: 'Element,Deployment Node', containerInstances: [
          { id: '6', name: 'API', containerId: '3', instanceId: 2,
            deploymentGroups: ['Blue'], tags: 'Element,Container Instance' }] }],
    },
    views: {
      containerViews: [{ key: 'C', title: 'C', softwareSystemId: '2',
        elements: [{ id: '3', x: 42, y: 24 }],
        animations: [{ order: 1, elements: ['3'], relationships: ['9'] }],
        automaticLayout: { rankDirection: 'LeftRight' } }],
      imageViews: [{ key: 'I', title: 'I', content: 'graph', contentType: 'mermaid' }],
      configuration: { defaultView: 'C', terminology: { person: 'Actor' } },
    },
  });
  const exported = toStructurizrJson(imported);
  assert.deepEqual(exported.views.containerViews[0].elements, [{ id: '3', x: 42, y: 24 }]);
  assert.strictEqual(exported.views.containerViews[0].automaticLayout.rankDirection, 'LeftRight');
  assert.strictEqual(exported.views.configuration.defaultView, 'C');
  assert.strictEqual(exported.views.configuration.terminology.person, 'Actor');
  assert.strictEqual(exported.views.imageViews[0].content, 'graph');
  assert.strictEqual(exported.model.people[0].location, 'External');
  assert.strictEqual(exported.model.people[0].relationships[0].url, 'https://example.com');
  assert.strictEqual(exported.model.customElements[0].metadata, 'Meta');
  assert.deepEqual(
    exported.model.deploymentNodes[0].containerInstances[0].deploymentGroups, ['Blue']);
  assert.strictEqual(exported.model.deploymentNodes[0].containerInstances[0].instanceId, 2);
});

test('audit: inspection severity properties and generated keys', () => {
  const ws = parseDsl(`workspace {
    properties {
      "structurizr.inspection.*" "ignore"
      "structurizr.inspection.model.person.description" "error"
    }
    model { a = person "A" s = softwareSystem "S" a -> s "uses" }
    views { systemLandscape "container-mine" { include * } container s { include * } }
  }`);
  const violations = inspectWorkspace(ws);
  assert.deepEqual(violations.filter(v => v.severity !== 'ignore').map(v => v.type), ['model.person.description']);
  assert.strictEqual(violations[0].severity, 'error');
  assert.ok(Number(ws.properties['structurizr.inspection.ignore']) > 0);
});
