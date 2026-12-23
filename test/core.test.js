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
  assert.strictEqual(ws.model.relationships.length, 5);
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

test('exporters produce output', () => {
  const ws = parseDsl(example('big-bank.dsl'));
  const view = ws.views.find(v => v.key === 'Containers');
  assert.match(exportMermaid(ws, view), /flowchart/);
  assert.match(exportMermaid(ws, view), /subgraph/);
  assert.match(exportPlantUml(ws, view), /@startuml/);
  assert.match(exportPlantUml(ws, view), /Container\(/);
  assert.match(exportDot(ws, view), /digraph/);
  const svg = renderSvg(ws, view, resolveView(ws, view));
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
  assert.ok(violations.some(v => /nemá popis/.test(v.message)));
});

test('unsupported constructs become warnings, not crashes', () => {
  const ws = parseDsl(`workspace "T" { model {
      !script groovy { println "hi" }
      a = person "A" "Desc"
    } }`);
  assert.strictEqual(ws.model.elements.length, 1);
  assert.ok(ws.warnings.some(w => /!script/.test(w.message)));
});
