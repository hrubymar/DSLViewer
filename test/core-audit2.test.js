'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseDsl } = require('../src/core/parser');
const { resolveView, inspectWorkspace } = require('../src/core/workspace');
const { scanDslSource } = require('../src/core/scan');
const { loadWorkspaceFile, parseWorkspaceSource } = require('../src/core/load');
const { importDecisions } = require('../src/core/docs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit2-'));
const ids = (ws, key) =>
  resolveView(ws, ws.views.find(v => v.key === key)).elements.map(e => e.id).sort();

test('audit2 K1: cyclic !include terminates with a warning', () => {
  const ws = parseDsl('workspace { model { !include loop.dsl } }', {
    includeResolver: () => '!include loop.dsl',
  });
  assert.ok(ws.warnings.some(w => /cyklický|příliš hluboký/.test(w.message)));

  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.dsl'),
    'workspace { model { a = person "A" !include b.dsl } }');
  fs.writeFileSync(path.join(dir, 'b.dsl'),
    'b = person "B"\n!include a.dsl');
  const loaded = loadWorkspaceFile(path.join(dir, 'a.dsl'));
  assert.deepStrictEqual(loaded.model.elements.map(e => e.id).sort(), ['a', 'b']);
  assert.ok(loaded.warnings.some(w => /cyklický/.test(w.message)));
});

test('audit2 K2: perspective block form and style properties keep the model', () => {
  const ws = parseDsl(`workspace { model {
      archetypes {
        datastore = container {
          perspectives {
            perspective "Name" {
              value "Value"
              description "Description"
            }
          }
        }
      }
      s = softwareSystem "S" {
        db = datastore "DB"
        api = container "API" {
          perspectives {
            perspective "Ownership" {
              description "Owned by team 1."
              value "Team 1"
            }
          }
        }
      }
      u = person "U"
    } views {
      container s "C" { include * }
      styles {
        element "Element" {
          background #ffffff
          properties { "Name" "Value" }
        }
        light { element "Element" { background #eeeeee } }
        dark { element "Element" { background #000000 } }
      }
    } }`);
  assert.deepStrictEqual(ws.model.elements.map(e => e.id), ['s', 'db', 'api', 'u']);
  const db = ws.model.elements.find(e => e.id === 'db');
  assert.deepStrictEqual(db.perspectives,
    [{ name: 'Name', description: 'Description', value: 'Value' }]);
  const api = ws.model.elements.find(e => e.id === 'api');
  assert.strictEqual(api.perspectives[0].value, 'Team 1');
  assert.strictEqual(ws.styles.elements[0].properties.Name, 'Value');
  assert.strictEqual(ws.styles.elements[1].colorScheme, 'Light');
  assert.strictEqual(ws.styles.elements[2].colorScheme, 'Dark');
});

test('audit2: deployment view include node/system/container, empty node, exclude node', () => {
  const ws = parseDsl(`workspace { model {
      s = softwareSystem "S" { api = container "API" }
      t = softwareSystem "T" { web = container "Web" }
      deploymentEnvironment "Prod" {
        empty = deploymentNode "Empty"
        server = deploymentNode "Server" {
          inner = deploymentNode "Inner" { apiInst = containerInstance api }
          webInst = containerInstance web
          sysInst = softwareSystemInstance t
        }
      }
    } views {
      deployment * "Prod" "ByNode" { include server }
      deployment * "Prod" "BySystem" { include t }
      deployment * "Prod" "ByContainer" { include api }
      deployment * "Prod" "All" { include * }
      deployment * "Prod" "Excl" { include * exclude server }
    } }`);
  assert.deepStrictEqual(ids(ws, 'ByNode'),
    ['apiInst', 'inner', 'server', 'webInst']);
  assert.deepStrictEqual(ids(ws, 'BySystem'), ['server', 'sysInst']);
  assert.deepStrictEqual(ids(ws, 'ByContainer'), ['apiInst', 'inner', 'server']);
  const all = ids(ws, 'All');
  assert.ok(all.includes('empty'), 'include * keeps the empty deployment node');
  assert.ok(!(all.includes('webInst') && all.includes('sysInst')),
    'container instance and system instance of one system are not both shown');
  assert.deepStrictEqual(ids(ws, 'Excl'), ['empty']);
});

test('audit2: expression tokenizer arrow forms do not empty or crash the view', () => {
  const ws = parseDsl(`workspace { model {
      a = person "A" "d" "T1"
      b = softwareSystem "B" "d" "T1"
      c = softwareSystem "C"
      a -> b "x"
      c -> a "y"
    } views {
      systemLandscape "L1" { include ->element.tag==T1 }
      systemLandscape "L2" { include element.tag==T1-> }
      systemLandscape "L3" { include element.tag==T1-> }
    } }`);
  assert.deepStrictEqual(ids(ws, 'L1'), ['a', 'b', 'c']);
  assert.deepStrictEqual(ids(ws, 'L2'), ['a', 'b']);
  assert.deepStrictEqual(ids(ws, 'L3'), ['a', 'b']);
});

test('audit2: workspace extends carries environment alias and dynamic relationshipId', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'parent.dsl'), `workspace "Parent" { model {
      u = person "U"
      s = softwareSystem "S" { api = container "API" }
      r1 = u -> api "uses"
      prod = deploymentEnvironment "Production" {
        server = deploymentNode "Server" { inst = containerInstance api }
      }
    } views {
      dynamic s "Flow" { r1 }
    } }`);
  fs.writeFileSync(path.join(dir, 'child.dsl'), `workspace extends parent.dsl {
    views {
      deployment * prod "Dep" { include * }
    } }`);
  const ws = loadWorkspaceFile(path.join(dir, 'child.dsl'));
  const dep = ws.views.find(v => v.key === 'Dep');
  assert.strictEqual(dep.environment, 'Production');
  assert.ok(ids(ws, 'Dep').includes('inst'));
  const rel = ws.model.relationships.find(r => r.identifier === 'r1');
  const flow = ws.views.find(v => v.key === 'Flow');
  assert.strictEqual(flow.dynamicRelationships[0].relationshipId, rel.id);
  assert.strictEqual(resolveView(ws, flow).relationships.length, 1);
});

test('audit2: cyclic workspace extends terminates without duplicates', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.dsl'),
    'workspace extends b.dsl { model { a = person "A" } }');
  fs.writeFileSync(path.join(dir, 'b.dsl'),
    'workspace extends a.dsl { model { b = person "B" } }');
  const ws = loadWorkspaceFile(path.join(dir, 'a.dsl'));
  assert.deepStrictEqual(ws.model.elements.map(e => e.id).sort(), ['a', 'b']);
});

test('audit2: !include directory only takes .dsl files, including hidden ones', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'parts'));
  fs.writeFileSync(path.join(dir, 'parts', 'one.dsl'), 'a = person "A"');
  fs.writeFileSync(path.join(dir, 'parts', '.hidden.dsl'), 'b = person "B"');
  fs.writeFileSync(path.join(dir, 'parts', 'README.md'), 'c = person "C"');
  fs.writeFileSync(path.join(dir, 'workspace.dsl'),
    'workspace { model { !include parts } }');
  const ws = loadWorkspaceFile(path.join(dir, 'workspace.dsl'));
  assert.deepStrictEqual(ws.model.elements.map(e => e.id).sort(), ['a', 'b']);
});

test('audit2: forward-reference instance gets correct name and type', () => {
  const ws = parseDsl(`workspace { model {
      deploymentEnvironment "Prod" {
        server = deploymentNode "Server" {
          inst = containerInstance api
          sysInst = softwareSystemInstance s
          inst2 = instanceOf s
        }
      }
      s = softwareSystem "Sys Name" { api = container "API Name" }
    } }`);
  const byId = Object.fromEntries(ws.model.elements.map(e => [e.id, e]));
  assert.strictEqual(byId.inst.name, 'API Name');
  assert.strictEqual(byId.sysInst.name, 'Sys Name');
  assert.strictEqual(byId.sysInst.type, 'Software System Instance');
  assert.strictEqual(byId.inst2.type, 'Software System Instance');
  assert.strictEqual(byId.inst2.name, 'Sys Name');
});

test('audit2: !relationships "*->*" applies to all relationships', () => {
  const ws = parseDsl(`workspace { model {
      a = person "A"
      b = softwareSystem "B"
      a -> b "x"
      !relationships "*->*" {
        tag "Tag 1"
        tags "Tag 2, Tag 3"
        url "https://example.com"
        properties { name value }
        perspectives { name value }
      }
    } }`);
  const rel = ws.model.relationships[0];
  assert.deepStrictEqual(rel.tags, ['Relationship', 'Tag 1', 'Tag 2', 'Tag 3']);
  assert.strictEqual(rel.url, 'https://example.com');
  assert.strictEqual(rel.properties.name, 'value');
  assert.strictEqual(rel.perspectives[0].name, 'name');
});

test('audit2: default in view, custom header args, image light/dark blocks', () => {
  const ws = parseDsl(`workspace { model { box = element "Box" } views {
      custom "Key" "Title" "Desc" { include box default }
      image * "Img" {
        light { image light.png }
        dark { image dark.png }
        image main.png
      }
      systemLandscape "L" { include * }
    } }`);
  const custom = ws.views.find(v => v.key === 'Key');
  assert.strictEqual(custom.title, 'Title');
  assert.strictEqual(custom.description, 'Desc');
  assert.strictEqual(ws.defaultViewKey, 'Key');
  const image = ws.views.find(v => v.key === 'Img');
  assert.strictEqual(image.contentLight, 'light.png');
  assert.strictEqual(image.contentDark, 'dark.png');
  assert.strictEqual(image.content, 'main.png');
  assert.strictEqual(ws.views.length, 3);
});

test('audit2: deployment group after instance and instance on the same line', () => {
  const ws = parseDsl(`workspace { model {
      s = softwareSystem "S" { api = container "API" }
      deploymentEnvironment "Prod" {
        server = deploymentNode "Server" {
          inst = containerInstance api deploymentGroup blue
          inst2 = containerInstance api
        }
        blue = deploymentGroup "Blue"
      }
    } }`);
  const byId = Object.fromEntries(ws.model.elements.map(e => [e.id, e]));
  assert.deepStrictEqual(byId.inst.deploymentGroups, ['Blue']);
  assert.deepStrictEqual(byId.inst2.deploymentGroups, ['Blue']);
});

test('audit2: component include * adds no foreign container, no parent+child', () => {
  const ws = parseDsl(`workspace { model {
      s = softwareSystem "S" {
        api = container "API" { comp = component "Comp" }
        db = container "DB"
      }
      t = softwareSystem "T" { web = container "Web" { wcomp = component "WComp" } }
      u = person "U"
      u -> comp "x"
      comp -> db "y"
      comp -> web "z"
      comp -> wcomp "w"
    } views {
      component api "C" { include * }
      component api "D" { include comp t web }
    } }`);
  const all = ids(ws, 'C');
  assert.ok(!all.includes('web'), 'foreign container must not be added');
  assert.ok(all.includes('comp') && all.includes('db') && all.includes('u'));
  const explicit = ids(ws, 'D');
  assert.ok(!(explicit.includes('t') && explicit.includes('web')),
    'parent and child must not both be in the view');
});

test('audit2: element.group==Outer does not leak subgroups', () => {
  const ws = parseDsl(`workspace { model {
      group "Outer" {
        a = person "A"
        group "Inner" {
          b = person "B"
        }
      }
    } views {
      systemLandscape "L" { include element.group==Outer }
      systemLandscape "M" { include element.group==Outer/Inner }
    } }`);
  assert.deepStrictEqual(ids(ws, 'L'), ['a']);
  assert.deepStrictEqual(ids(ws, 'M'), ['b']);
});

test('audit2: scan fallback creates no ghosts from descriptions', () => {
  const scanned = scanDslSource(`workspace { model {
    a = person "A" "uses b -> c and container \\"Ghost\\""
    s = softwareSystem "S" "desc x = person \\"Ghost2\\""
  } }`);
  assert.deepStrictEqual(scanned.elements.map(e => e.id).sort(), ['a', 's']);
  assert.deepStrictEqual(scanned.relationships, []);
});

test('audit2: inspection severity precedence, relationship types, ignore, generated keys', () => {
  const ws = parseDsl(`workspace {
    properties {
      "structurizr.inspection.model.person.description" "error"
      "structurizr.inspection.model.container.description" "error"
      "structurizr.inspection.model.relationship.description" "error"
      "structurizr.inspection.model.relationship[person->softwaresystem].description" "ignore"
    }
    model {
      a = person "A" {
        properties { "structurizr.inspection.*" "ignore" }
      }
      s = softwareSystem "S" "desc" {
        properties { "structurizr.inspection.model.*" "ignore" }
        api = container "API"
      }
      b = person "B" "desc"
      a -> s
      b -> a
    }
    views {
      container s "Container-001" { include * }
      container s { include * }
    } }`);
  const violations = inspectWorkspace(ws);
  const find = (type, elementId) =>
    violations.find(v => v.type === type && v.elementId === elementId);
  // element-level wildcard beats workspace-level specific (upstream holders)
  assert.strictEqual(find('model.person.description', 'a').severity, 'ignore');
  // parent properties are considered
  assert.strictEqual(find('model.container.description', 'api').severity, 'ignore');
  // relationship[source->destination] specific type
  const relDescriptions = violations
    .filter(v => v.type === 'model.relationship.description')
    .map(v => v.severity).sort();
  assert.deepStrictEqual(relDescriptions, ['error', 'ignore']);
  // ignore findings stay in the result and are counted
  assert.ok(Number(ws.properties['structurizr.inspection.ignore']) >= 3);
  // manually written Container-001 is not a generated key; the unnamed
  // container view is
  const generated = violations.filter(v => v.type === 'views.view.key');
  assert.strictEqual(generated.length, 1);
  assert.match(generated[0].message, /Container-002|Container-\d{3}/);
  assert.ok(!generated.some(v => /Container-001/.test(v.message)));
});

test('audit2 low: instances, healthCheck timeout, dynamic order, reserved ids', () => {
  const ws = parseDsl(`workspace { model {
      __boundary__ = person "B"
      __dummy_0 = person "D"
      s = softwareSystem "S" { api = container "API" }
      __boundary__ -> s "uses"
      a = person "A"
      a -> api "x"
      deploymentEnvironment "Prod" {
        server = deploymentNode "Server" {
          instances 4
          inst = containerInstance api {
            healthCheck "Check" "https://example.com/health" 120 1000
          }
        }
      }
    } views {
      dynamic s "Flow" { 1.1.1: a -> api "x" }
    } }`);
  const byName = Object.fromEntries(ws.model.elements.map(e => [e.name, e]));
  assert.strictEqual(byName.Server.instances, 4);
  const inst = ws.model.elements.find(e => e.id === 'inst');
  assert.deepStrictEqual(inst.healthChecks,
    [{ name: 'Check', url: 'https://example.com/health', interval: 120, timeout: 1000 }]);
  assert.strictEqual(ws.views[0].dynamicRelationships[0].order, '1.1.1');
  assert.ok(!ws.model.elements.some(e =>
    e.id === '__boundary__' || e.id === '__dummy_0'));
  const rel = ws.model.relationships.find(r => r.description === 'uses');
  assert.strictEqual(rel.sourceId, byName.B.id);
});

test('audit2 low: ADR status is not truncated and invalid JSON does not fall through', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, '0002-replace.md'),
    '# 2. Replace\n\n## Status\n\nSuperseded by ADR-0002\n\n## Context\n\nWhy.');
  const decisions = importDecisions(dir);
  assert.strictEqual(decisions[0].status, 'Superseded by ADR-0002');

  assert.throws(() => parseWorkspaceSource('{invalid', 'x.json'), /Neplatný JSON/);
  assert.throws(() => parseWorkspaceSource('{"a":1}', 'x.json'),
    /není Structurizr workspace/);
});
