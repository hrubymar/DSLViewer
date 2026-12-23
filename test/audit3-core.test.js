'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseDsl, mergeWorkspaces } = require('../src/core/parser');
const {
  resolveView, inspectWorkspace, toStructurizrJson, evaluateExpression,
  indexElements, childrenOf,
} = require('../src/core/workspace');
const { scanDslSource } = require('../src/core/scan');
const { readInclude } = require('../src/core/include');
const { MESSAGES, messagesFor } = require('../src/core/messages');

const ids = (ws, key) =>
  resolveView(ws, ws.views.find(v => v.key === key)).elements.map(e => e.id).sort();
const warnings = (ws) => ws.warnings.map(w => w.message).join('\n');

// ---------------------------------------------------------------- K3 DoS
test('audit3 K3: !var doubling is bounded with a warning', () => {
  let src = 'workspace { model {\n!var X "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"\n';
  for (let i = 0; i < 24; i++) src += '!var X "${X}${X}"\n';
  src += 'a = person "${X}"\n} }';
  const started = Date.now();
  const ws = parseDsl(src);
  assert.ok(Date.now() - started < 5000);
  assert.ok(ws.model.elements[0].name.length <= 65536);
  assert.match(warnings(ws), /limit|rozpočet|Expanze/i);
});

test('audit3 K3: diamond !include has a total budget across branches', () => {
  const files = {};
  for (let i = 0; i < 12; i++) files[`f${i}`] = `!include f${i + 1}\n!include f${i + 1}\n`;
  files.f12 = 'x = person "X"\n';
  const ws = parseDsl('workspace { model { !include f0 } }', {
    includeResolver: (p) => [{ content: files[p] }],
  });
  assert.ok(ws.model.elements.length <= 1000,
    `elements: ${ws.model.elements.length}`);
  assert.match(warnings(ws), /include/i);
});

test('audit3 K3: nested deployment resolve is not exponential', () => {
  let src = 'workspace { model { s = softwareSystem "S" { api = container "A" } ' +
    'deploymentEnvironment "Live" {';
  for (let i = 0; i < 25; i++) src += `n${i} = deploymentNode "N${i}" {`;
  src += 'inst = containerInstance api ';
  for (let i = 0; i < 25; i++) src += '}';
  src += '} } views { deployment * Live { include * } } }';
  const ws = parseDsl(src);
  const started = Date.now();
  const resolved = resolveView(ws, ws.views[0]);
  assert.ok(Date.now() - started < 2000);
  assert.strictEqual(resolved.elements.length, 26);
});

// ------------------------------------------------------------------- V7
test('audit3 V7: long filtered chain is not a false cycle', () => {
  let views = 'systemLandscape "base" { include * } ';
  for (let i = 1; i <= 25; i++) {
    views += `filtered ${i === 1 ? 'base' : `f${i - 1}`} exclude Nope "f${i}" { } `;
  }
  const ws = parseDsl(`workspace { model { a = person "A" } views { ${views} } }`);
  assert.deepStrictEqual(ids(ws, 'f25'), ['a']);
  assert.doesNotMatch(warnings(ws), /cykl|cycle/i);
});

test('audit3 V7: real filtered cycle warns and never throws', () => {
  const ws = parseDsl(`workspace { model { a = person "A" } views {
    filtered f2 exclude X "f1" { }
    filtered f1 exclude X "f2" { }
  } }`);
  assert.match(warnings(ws), /cykl/i);
  const resolved = resolveView(ws, ws.views[0]);
  assert.deepStrictEqual(resolved.elements, []);
  assert.ok(resolved.warnings.length);
  assert.strictEqual(toStructurizrJson(ws).views.filteredViews.length, 2);
  const violations = inspectWorkspace(ws);
  assert.ok(violations.some(v => /cycle/i.test(v.message)));
});

// ------------------------------------------------------------------- V8
test('audit3 V8: __proto__/constructor identifiers and expressions', () => {
  const ws = parseDsl(`workspace { model {
      __proto__ = person "P"
      constructor = softwareSystem "S"
      __proto__ -> constructor "x"
    } views { systemLandscape "L" { include * } } }`);
  assert.deepStrictEqual(ids(ws, 'L'), ['__proto__', 'constructor']);
  assert.deepStrictEqual(
    [...evaluateExpression(ws, 'element.type==constructor').elements], []);
  assert.ok(inspectWorkspace(ws, '__proto__').length > 0);
  assert.strictEqual(messagesFor('constructor'), MESSAGES.en);

  const bad = parseDsl('workspace { model { x = __proto__ "X" y = constructor "Y" } }');
  assert.deepStrictEqual(bad.model.elements, []);
  assert.match(warnings(bad), /__proto__/);
});

test('audit3 V8: __proto__ property/style/constant keys are own properties', () => {
  const ws = parseDsl(`workspace { model {
      !var __proto__ "from-var"
      a = person "\${__proto__}" { properties { __proto__ "pv" } }
    } views { styles { element "Person" { __proto__ "sv" } } } }`);
  const a = ws.model.elements[0];
  assert.strictEqual(a.name, 'from-var');
  assert.strictEqual(a.properties.__proto__, 'pv');
  assert.strictEqual(Object.getPrototypeOf(a.properties), Object.prototype);
  const style = ws.styles.elements[0];
  assert.strictEqual(style.__proto__, 'sv');
  assert.ok(!Object.keys(style).includes('[object Object]'));
  assert.strictEqual(Object.getPrototypeOf(style), Object.prototype);
});

test('audit3 V8+S3: mergeWorkspaces __proto__ does not rewrite prototype', () => {
  const parent = parseDsl(
    'workspace { properties { __proto__ "parent" keep "1" } model { a = person "A" } }');
  const child = parseDsl(
    'workspace { properties { own "2" } model { b = person "B" } }');
  mergeWorkspaces(child, parent, null);
  assert.strictEqual(child.properties.__proto__, 'parent');
  assert.strictEqual(child.properties.keep, '1');
  assert.strictEqual(child.properties.own, '2');
  assert.strictEqual(Object.getPrototypeOf(child.properties), Object.prototype);
});

// ------------------------------------------------------------------- V9
test('audit3 V9: include/exclude apply sequentially', () => {
  const ws = parseDsl(`workspace { model {
      a = person "A"
      b = softwareSystem "B"
    } views {
      systemLandscape "L" { include * exclude a include a }
      systemLandscape "M" { exclude * include a }
      systemLandscape "N" { include * exclude * include b }
    } }`);
  assert.deepStrictEqual(ids(ws, 'L'), ['a', 'b']);
  assert.deepStrictEqual(ids(ws, 'M'), ['a']);
  assert.deepStrictEqual(ids(ws, 'N'), ['b']);
  // ordered operations are kept next to the legacy include/exclude lists
  assert.deepStrictEqual(ws.views[0].operations.map(o => o.kind),
    ['include', 'exclude', 'include']);
  assert.deepStrictEqual(ws.views[0].include, ['*', 'a']);
});

// ---------------------------------------------------------------- S1/S2
test('audit3 S1: named archetype url is inherited', () => {
  const ws = parseDsl(`workspace { model {
    archetypes { app = container { url "https://example.com" technology "Java" } }
    s = softwareSystem "S" { a = app "A" }
  } }`);
  const a = ws.model.elements.find(e => e.id === 'a');
  assert.strictEqual(a.url, 'https://example.com');
  assert.strictEqual(a.technology, 'Java');
});

test('audit3 S2: unknown include and bad scope warn (localized)', () => {
  const ws = parseDsl(`workspace { model {
      u = person "U"
      s = softwareSystem "S" { api = container "A" }
    } views {
      systemLandscape "L" { include nosuch u }
      systemLandscape "M" { include api }
      container u "C" { include * }
      component s "D" { include * }
    } }`);
  assert.deepStrictEqual(ids(ws, 'L'), ['u']);
  assert.match(warnings(ws), /nosuch/);
  assert.match(warnings(ws), /api.*nelze zobrazit|nelze zobrazit.*api/);
  assert.match(warnings(ws), /scope 'u'/);
  assert.match(warnings(ws), /scope 's'/);

  const en = parseDsl(
    'workspace { model { a = person "A" } views { systemLandscape "L" { include nosuch } } }',
    { lang: 'en' });
  assert.match(warnings(en), /does not match/);
  const hr = parseDsl(
    'workspace { model { a = person "A" } views { systemLandscape "L" { include nosuch } } }',
    { lang: 'hr' });
  assert.match(warnings(hr), /ne odgovara/);
});

test('audit3 messages: EN/CS/HR key parity', () => {
  const keys = Object.keys(MESSAGES.en).sort();
  assert.deepStrictEqual(Object.keys(MESSAGES.cs).sort(), keys);
  assert.deepStrictEqual(Object.keys(MESSAGES.hr).sort(), keys);
});

// ------------------------------------------------------------------- S3
test('audit3 S3: extends properties survive child properties', () => {
  const parent = parseDsl(`workspace "P" {
    properties { keep "1" shared "parent" }
    model { a = person "A" }
    views { properties { vp "1" } systemLandscape "L" { include * } }
  }`);
  const ws = parseDsl(`workspace extends "parent.dsl" {
    properties { shared "child" own "2" }
    model { b = person "B" }
    views { properties { vp2 "2" } }
  }`, { extendsResolver: () => parent });
  assert.strictEqual(ws.properties.keep, '1');
  assert.strictEqual(ws.properties.shared, 'child');
  assert.strictEqual(ws.properties.own, '2');
  assert.strictEqual(ws.viewProperties.vp, '1');
  assert.strictEqual(ws.viewProperties.vp2, '2');
});

test('audit3 S3: repeated properties blocks merge', () => {
  const ws = parseDsl(`workspace {
    properties { a "1" } properties { b "2" }
    model { x = person "X" }
    views {
      properties { c "3" } properties { d "4" }
      systemLandscape "L" { include * properties { e "5" } properties { f "6" } }
    }
  }`);
  assert.deepStrictEqual(
    [ws.properties.a, ws.properties.b], ['1', '2']);
  assert.deepStrictEqual(
    [ws.viewProperties.c, ws.viewProperties.d], ['3', '4']);
  assert.deepStrictEqual(
    [ws.views[0].properties.e, ws.views[0].properties.f], ['5', '6']);
});

// ------------------------------------------------------------------- S4
test('audit3 S4: landscape/inspect/scan/implied are not quadratic', () => {
  let src = 'workspace { model {';
  for (let i = 0; i < 10000; i++) src += `s${i} = softwareSystem "S${i}" "d"\n`;
  src += '} views { systemLandscape { include * } } }';
  const ws = parseDsl(src);
  let started = Date.now();
  assert.strictEqual(resolveView(ws, ws.views[0]).elements.length, 10000);
  assert.ok(Date.now() - started < 3000, 'landscape resolve');

  started = Date.now();
  inspectWorkspace(ws);
  assert.ok(Date.now() - started < 3000, 'inspect');

  let scanSrc = 'workspace { model {\n';
  for (let i = 0; i < 20000; i++) scanSrc += `s${i} = softwareSystem "S${i}" "d"\n`;
  for (let i = 0; i < 19999; i++) scanSrc += `s${i} -> s${i + 1} "uses"\n`;
  scanSrc += '} }';
  started = Date.now();
  const scanned = scanDslSource(scanSrc);
  assert.strictEqual(scanned.elements.length, 20000);
  assert.ok(Date.now() - started < 3000, 'scan');

  let chain = 'workspace { model {';
  for (let i = 0; i < 1200; i++) {
    chain += `sys${i} = softwareSystem "S${i}" { api${i} = container "A" ` +
      `{ comp${i} = component "C" } } `;
  }
  for (let i = 0; i < 1199; i++) chain += `comp${i} -> comp${i + 1} "x" `;
  chain += '} }';
  started = Date.now();
  const chainWs = parseDsl(chain);
  assert.ok(chainWs.model.relationships.length > 1199);
  assert.ok(Date.now() - started < 3000, 'implied chain');
});

// ------------------------------------------------------------------- S5
test('audit3 S5: deep nesting/archetypes/expression/text block', () => {
  let src = 'workspace { model {';
  for (let i = 0; i < 5000; i++) src += `group "G${i}" {`;
  src += 'a = person "A"';
  for (let i = 0; i < 5000; i++) src += '}';
  src += '} }';
  const ws = parseDsl(src);
  assert.match(warnings(ws), /256/);

  let deploy = 'workspace { model { deploymentEnvironment "Live" {';
  for (let i = 0; i < 5000; i++) deploy += `n${i} = deploymentNode "N${i}" {`;
  for (let i = 0; i < 5000; i++) deploy += '}';
  deploy += '} } }';
  assert.match(warnings(parseDsl(deploy)), /256/);

  let arch = 'a0 = container { } ';
  for (let i = 1; i < 20000; i++) arch += `a${i} = a${i - 1} { } `;
  const archWs = parseDsl(
    `workspace { model { archetypes { ${arch} } ` +
    's = softwareSystem "S" { x = a19999 "X" } } }');
  assert.strictEqual(
    archWs.model.elements.find(e => e.id === 'x').type, 'Container');

  const exprWs = parseDsl('workspace { model { a = person "A" } }');
  assert.deepStrictEqual(
    [...evaluateExpression(exprWs, `${'element=='.repeat(5000)}a`).elements],
    ['a']);

  const textWs = parseDsl(
    `workspace { model { a = person """\n${'  line\n'.repeat(200000)}""" } }`);
  assert.strictEqual(
    textWs.model.elements[0].name.split('\n').length, 200000);
});

// ---------------------------------------------------------------- S6/S7
test('audit3 S6: strings are not read across lines', () => {
  const ws = parseDsl('workspace { model {\n  a = person\n  "Alice"\n  "Desc"\n} }');
  assert.notStrictEqual(ws.model.elements[0].name, 'Alice');
  const ok = parseDsl('workspace { model { a = person "Alice" "Desc" } }');
  assert.strictEqual(ok.model.elements[0].name, 'Alice');
  assert.strictEqual(ok.model.elements[0].description, 'Desc');
});

test('audit3 S7: instanceOf type mismatch warns', () => {
  const ws = parseDsl(`workspace { model {
    u = person "U"
    s = softwareSystem "S" { api = container "A" }
    deploymentEnvironment "Live" { n = deploymentNode "N" {
      i1 = containerInstance s
      i2 = softwareSystemInstance api
      i3 = containerInstance u
      ok = containerInstance api
    } }
  } }`);
  assert.match(warnings(ws), /i1.*Software System.*Container/);
  assert.match(warnings(ws), /i2.*Container.*Software System/);
  assert.match(warnings(ws), /i3.*Person.*Container/);
  assert.doesNotMatch(warnings(ws), /'ok'/);
});

// ------------------------------------------------------------------- S8
test('audit3 S8: JSON export preserves elements outside hierarchy', () => {
  const ws = parseDsl(`workspace { model {
    s = softwareSystem "S" {
      api = container "A" { x = element "X" }
      u = person "U"
      u -> x "uses"
    }
    orphan = container "Orphan"
  } views { systemLandscape "L" { include * } } }`);
  const json = toStructurizrJson(ws);
  assert.deepStrictEqual(json.model.people.map(e => e.name), ['U']);
  assert.deepStrictEqual(json.model.customElements.map(e => e.name), ['X']);
  const containerNames = json.model.softwareSystems
    .flatMap(sys => sys.containers.map(c => c.name));
  assert.ok(containerNames.includes('A'));
  assert.ok(containerNames.includes('Orphan'));
  assert.match(warnings(ws), /hierarchi/i);
  // no dangling relationship endpoints
  const exportedIds = new Set();
  const collect = (list) => (list || []).forEach(e => {
    exportedIds.add(e.id);
    collect(e.containers); collect(e.components); collect(e.children);
    collect(e.infrastructureNodes); collect(e.containerInstances);
    collect(e.softwareSystemInstances);
  });
  collect(json.model.people); collect(json.model.softwareSystems);
  collect(json.model.customElements); collect(json.model.deploymentNodes);
  const checkRels = (list) => (list || []).forEach(e => {
    for (const r of e.relationships || []) {
      assert.ok(exportedIds.has(r.sourceId), `source ${r.sourceId}`);
      assert.ok(exportedIds.has(r.destinationId), `dest ${r.destinationId}`);
    }
    checkRels(e.containers); checkRels(e.components); checkRels(e.children);
  });
  checkRels(json.model.people); checkRels(json.model.softwareSystems);
  checkRels(json.model.customElements); checkRels(json.model.deploymentNodes);
});

// ------------------------------------------------------------------- S9
test('audit3 S9: unknown type does not eat the rest of the line', () => {
  const ws = parseDsl(
    'workspace { model { s = softwareSystem "S" { a = app "A" b = container "B" } } }');
  assert.deepStrictEqual(ws.model.elements.map(e => e.id), ['s', 'b']);
  assert.match(warnings(ws), /app/);

  const later = parseDsl(`workspace { model {
    s = softwareSystem "S" { x = app "X" }
    archetypes { app = container { } }
  } }`);
  assert.match(warnings(later), /před svou definicí/);

  const cyclic = parseDsl(`workspace { model {
    archetypes { a = b { } b = a { } }
    s = softwareSystem "S" { x = a "X" }
  } }`);
  assert.match(warnings(cyclic), /cyklu: a -> b -> a/);
});

// ------------------------------------------------------------------ low
test('audit3 low: invalid filter mode is consistent', () => {
  const ws = parseDsl(`workspace { model {
      a = person "A" "d" "T1"
      b = softwareSystem "B"
    } views {
      systemLandscape "base" { include * }
      filtered base banana T1 "F" { }
    } }`);
  assert.match(warnings(ws), /banana/);
  assert.strictEqual(ws.views[1].filterMode, 'exclude');
  assert.deepStrictEqual(ids(ws, 'F'), ['b']);
  assert.strictEqual(
    toStructurizrJson(ws).views.filteredViews[0].mode, 'Exclude');
});

test('audit3 low: directive values, numeric id, animation relationship', () => {
  const ws = parseDsl(`workspace { model {
    !identifiers banana
    impliedRelationships banana
    123 = person "X"
    a = person "A"
    b = softwareSystem "B"
    a -> b "uses"
  } views { systemLandscape "L" { include * animation { a -> b } } } }`);
  assert.match(warnings(ws), /!identifiers.*banana/);
  assert.match(warnings(ws), /impliedRelationships.*banana/);
  assert.match(warnings(ws), /Neplatný identifikátor '123'/);
  const step = ws.views[0].animation[0];
  assert.deepStrictEqual(step.elements, []);
  assert.strictEqual(step.relationships.length, 1);
  const rel = ws.model.relationships.find(r => r.description === 'uses');
  assert.strictEqual(step.relationships[0], rel.id);
});

test('audit3 low: group separator :: vs A/B', () => {
  const ws = parseDsl(`workspace { model {
      properties { "structurizr.groupSeparator" "::" }
      group "A" { group "B" { x = person "X" } }
      group "A/B" { y = person "Y" }
    } views {
      systemLandscape "L" { include element.group==A::B }
      systemLandscape "M" { include element.group==A/B }
    } }`);
  assert.deepStrictEqual(ids(ws, 'L'), ['x']);
  assert.deepStrictEqual(ids(ws, 'M'), ['y']);
});

test('audit3 low: instances/healthCheck validation', () => {
  const ws = parseDsl(`workspace { model {
    deploymentEnvironment "Live" {
      n = deploymentNode "N" "d" "t" "tag" -5 {
        healthCheck "h" "https://example.com" -1 -2
      }
      m = deploymentNode "M" { instances 1.5 }
    }
  } }`);
  const n = ws.model.elements.find(e => e.id === 'n');
  const m = ws.model.elements.find(e => e.id === 'm');
  assert.strictEqual(n.instances, undefined);
  assert.strictEqual(m.instances, undefined);
  assert.strictEqual(n.healthChecks[0].interval, 60);
  assert.strictEqual(n.healthChecks[0].timeout, 0);
  assert.match(warnings(ws), /instances/);
  assert.match(warnings(ws), /healthCheck/);
});

test('audit3 low: duplicate view key/rel id, defaultView, archetype/group', () => {
  const ws = parseDsl(`workspace { model {
      archetypes { app = container { } app = container { } }
      a = person "A"
      b = softwareSystem "B" { group "G" { api = container "API" } }
      r1 = a -> b "x"
      r1 = a -> b "y"
    } views {
      systemLandscape "L" { include * }
      systemLandscape "L" { include * }
      defaultView nosuch
    } }`);
  assert.match(warnings(ws), /Duplicitní klíč pohledu 'L'/);
  assert.match(warnings(ws), /Duplicitní identifikátor vztahu 'r1'/);
  assert.match(warnings(ws), /defaultView.*nosuch/);
  assert.match(warnings(ws), /Archetyp 'app' je redefinován/);
  assert.match(warnings(ws), /Skupina 'G'.*uvnitř prvku 'b'/);
});

test('audit3 low: element.type!= and cache invalidation by mutation', () => {
  const ws = parseDsl(`workspace { model {
    a = person "A"
    b = softwareSystem "B"
  } views { systemLandscape "L" { include * } } }`);
  assert.deepStrictEqual(
    [...evaluateExpression(ws, 'element.type!=Person').elements], ['b']);
  assert.deepStrictEqual(ids(ws, 'L'), ['a', 'b']);
  // same element count, replaced element: caches must not go stale
  ws.model.elements[0] = { ...ws.model.elements[0], id: 'c', name: 'C' };
  assert.ok(indexElements(ws).has('c'));
  assert.deepStrictEqual(ids(ws, 'L'), ['b', 'c']);
  ws.model.elements[0].parentId = 'b';
  assert.deepStrictEqual(childrenOf(ws, 'b').map(e => e.id), ['c']);
});

test('audit3 low: scan # in URL and text-block name', () => {
  const scanned = scanDslSource(`workspace { model {
    a = person """Alice Liddell
      more"""
    b = softwareSystem "B" { url https://example.com/x#frag }
    a -> b "uses"
  } }`);
  const a = scanned.elements.find(e => e.id === 'a');
  assert.strictEqual(a.name, 'Alice Liddell');
  assert.ok(scanned.elements.some(e => e.id === 'b'));
  assert.strictEqual(scanned.relationships.length, 1);
});

test('audit3 low: excess positional arguments warn, unicode auto-id', () => {
  const ws = parseDsl(`workspace { model {
      a = person "A" "d" "t" "extra1" "extra2"
      b = person "B"
      person "Žluťoučký kůň"
    } views { systemLandscape "L" "desc" "extra" { include * } } }`);
  assert.ok(ws.model.elements.some(e => e.id === 'b'));
  assert.match(warnings(ws), /Příliš mnoho argumentů/);
  assert.ok(ws.model.elements.some(e => e.id === 'zlutoucky_kun'));
});

test('audit3 include: directory budget bounds file count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-audit3-'));
  try {
    for (let i = 0; i < 1005; i++) {
      fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}.dsl`),
        `p${i} = person "P${i}"\n`);
    }
    assert.throws(() => readInclude(dir), /include|rozpočet|budget/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
