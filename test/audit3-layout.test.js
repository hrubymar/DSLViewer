'use strict';
/** Audit 3 regressions: layout/render + packaging-adjacent behaviour. */
const test = require('node:test');
const assert = require('node:assert');
const { parseDsl } = require('../src/core/parser');
const { resolveView } = require('../src/core/workspace');
const {
  renderSvg, renderImageSvg, layoutView, styleFor, relationshipStyleFor,
  safeImageRef, elkTooComplex,
} = require('../src/core/layout');
const { layeredLayout } = require('../src/core/autolayout');

function makeWs(styles = {}) {
  return {
    themes: [], branding: {}, terminology: {},
    styles: { elements: styles.elements || [], relationships: styles.relationships || [] },
    model: { elements: [], relationships: [] },
  };
}
function el(id, extra = {}) {
  return {
    id, type: 'Software System', name: id, description: 'desc',
    technology: '', tags: ['Element', 'Software System'], parentId: null,
    ...extra,
  };
}
function rel(id, sourceId, destinationId, extra = {}) {
  return {
    id, sourceId, destinationId, description: 'uses', technology: '',
    tags: ['Relationship'], ...extra,
  };
}
const view = (extra = {}) => ({
  key: 'L', type: 'systemlandscape', title: 'Landscape',
  autoLayout: { direction: 'tb' }, ...extra,
});
function canvas(svg) {
  const m = svg.match(/<svg[^>]*viewBox="0 0 ([\d.]+) ([\d.]+)" width="(\d+)" height="(\d+)"/);
  assert.ok(m, 'svg has numeric viewBox/width/height');
  return { w: +m[3], h: +m[4] };
}
function assertCleanSvg(svg) {
  assert.ok(!/NaN|Infinity|undefined/.test(svg), 'no NaN/Infinity/undefined');
  const { w, h } = canvas(svg);
  assert.ok(w > 0 && h > 0, `positive canvas ${w}x${h}`);
  assert.ok(w <= 30000 && h <= 30000, `bounded canvas ${w}x${h}`);
  return { w, h };
}

// ---- K4 / S4: dense graphs must not block for tens of seconds ----

test('K4: complexity threshold routes dense graphs away from ELK', () => {
  assert.strictEqual(elkTooComplex(Array(60), Array(3540)), true);
  assert.strictEqual(elkTooComplex(Array(200), Array(3060)), true);
  assert.strictEqual(elkTooComplex(Array(835), Array(2505)), true);
  assert.strictEqual(elkTooComplex(Array(200), Array(300)), false);
  assert.strictEqual(elkTooComplex(Array(10), Array(20)), false);
});

test('K4: complete 60/3540, dense 200/3060, cyclic 835/2505 render in seconds', async () => {
  const cases = [];
  const complete = [];
  for (let i = 0; i < 60; i++) for (let j = 0; j < 60; j++) if (i !== j) complete.push([i, j]);
  cases.push(['complete60', 60, complete]);
  const dense = [];
  for (let i = 0; i < 3060; i++) { const a = i % 200, b = (i * 37 + 11) % 200; if (a !== b) dense.push([a, b]); }
  cases.push(['dense200', 200, dense]);
  const cyclic = [];
  for (let i = 0; i < 2505; i++) { const a = i % 835, b = (i * 7 + 13) % 835; if (a !== b) cyclic.push([a, b]); }
  cases.push(['cyclic835', 835, cyclic]);
  for (const [name, n, pairs] of cases) {
    const resolved = {
      elements: Array.from({ length: n }, (_, i) => el('n' + i)),
      relationships: pairs.map(([a, b], i) => rel('r' + i, 'n' + a, 'n' + b)),
      boundary: null,
    };
    const t = Date.now();
    const layout = await layoutView(makeWs(), resolved, view());
    assert.notStrictEqual(layout.engine, 'elk', `${name} must not use ELK`);
    const svg = await renderSvg(makeWs(), view(), resolved);
    const elapsed = Date.now() - t;
    assertCleanSvg(svg);
    assert.ok(elapsed < 5000, `${name} took ${elapsed}ms (audit: tens of seconds)`);
  }
});

test('S4: autolayout chain 835 and 5000 finish fast (no quadratic blowup)', () => {
  for (const n of [835, 5000]) {
    const ids = Array.from({ length: n }, (_, i) => 'n' + i);
    const edges = ids.slice(1).map((id, i) => ({ id: 'e' + i, sourceId: ids[i], destinationId: id }));
    const t = Date.now();
    const r = layeredLayout(ids, edges, {});
    assert.strictEqual(r.positions.size, n);
    assert.ok(Date.now() - t < 5000, `chain ${n} took ${Date.now() - t}ms`);
  }
});

test('S29: star 835 canvas is bounded (was width 279363)', async () => {
  const n = 835;
  const resolved = {
    elements: Array.from({ length: n }, (_, i) => el('n' + i)),
    relationships: Array.from({ length: n - 1 }, (_, i) => rel('r' + i, 'n0', 'n' + (i + 1))),
    boundary: null,
  };
  const svg = await renderSvg(makeWs(), view(), resolved);
  const { w, h } = assertCleanSvg(svg);
  assert.ok(w < 24000 && h < 24000, `star canvas ${w}x${h}`);
});

// ---- V10: NaN / negative style and coordinate sanitisation ----

test('V10: rankSeparation "abc" does not produce NaN viewBox', async () => {
  const resolved = {
    elements: [el('a'), el('b')],
    relationships: [rel('r1', 'a', 'b')], boundary: null,
  };
  const v = view({ autoLayout: { direction: 'tb', rankSeparation: 'abc', nodeSeparation: -5, edgeSeparation: NaN } });
  assertCleanSvg(await renderSvg(makeWs(), v, resolved));
});

test('V10: negative element style values fall back to defaults', () => {
  const ws = makeWs({ elements: [{ tag: 'Software System', width: -100, height: -50, fontSize: -20, strokeWidth: -3 }] });
  const st = styleFor(ws, el('a'));
  assert.strictEqual(st.width, 260);
  assert.strictEqual(st.height, 130);
  assert.strictEqual(st.fontSize, 15);
  assert.strictEqual(st.strokeWidth, 1);
  const ws0 = makeWs({ elements: [{ tag: 'Software System', width: 0, height: 0, fontSize: 0 }] });
  const st0 = styleFor(ws0, el('a'));
  assert.strictEqual(st0.width, 260, 'width 0 = default, consistently');
  assert.strictEqual(st0.fontSize, 15);
  const wsBig = makeWs({ elements: [{ tag: 'Software System', width: 1e9, fontSize: 1e9 }] });
  const stBig = styleFor(wsBig, el('a'));
  assert.ok(stBig.width <= 4000 && stBig.fontSize <= 64, 'oversized clamped');
});

test('V10: negative relationship thickness/fontSize sanitised', async () => {
  const ws = makeWs({ relationships: [{ tag: 'Relationship', thickness: -5, fontSize: 'x' }] });
  const st = relationshipStyleFor(ws, rel('r', 'a', 'b'));
  assert.strictEqual(st.thickness, 2);
  assert.strictEqual(st.fontSize, 11.5);
  const svg = await renderSvg(ws, view(), {
    elements: [el('a'), el('b')], relationships: [rel('r', 'a', 'b')], boundary: null,
  });
  assertCleanSvg(svg);
  assert.ok(!/stroke-width="-/.test(svg));
});

test('V10: manualPositions null entry and wild coordinates do not break canvas', async () => {
  const resolved = {
    elements: [el('a'), el('b')],
    relationships: [rel('r1', 'a', 'b')], boundary: null,
  };
  const svg = await renderSvg(makeWs(), view(), resolved, { a: null, b: { x: -1e9, y: -1e9 } });
  assertCleanSvg(svg);
  const svg2 = await renderSvg(makeWs(), view(), resolved, { a: 'nope', b: { x: NaN, y: 10 } });
  assertCleanSvg(svg2);
});

test('V10: deployment instance dragged outside its box expands the box', async () => {
  const resolved = {
    elements: [
      el('node', { type: 'Deployment Node', name: 'Node', tags: ['Element', 'Deployment Node'] }),
      el('inst', { type: 'Container Instance', name: 'Inst', parentId: 'node', tags: ['Element', 'Container Instance'] }),
    ],
    relationships: [], boundary: null,
  };
  const layout = await layoutView(makeWs(), resolved, view({ type: 'deployment' }),
    { inst: { x: 5000, y: 4000 } });
  const box = layout.boxes[0];
  assert.ok(box.x + box.width >= 5000 + 260, 'box expanded right');
  assert.ok(box.y + box.height >= 4000 + 130, 'box expanded down');
});

// ---- S25: orthogonal routing honours styled node size ----

test('S25: edge to a 900x600 node ends on its border, not inside', async () => {
  const ws = makeWs({ elements: [{ tag: 'Big', width: 900, height: 600 }] });
  const resolved = {
    elements: [el('a'), el('b', { tags: ['Element', 'Software System', 'Big'] })],
    relationships: [rel('r1', 'a', 'b')], boundary: null,
  };
  // manual positions force orthogonal routing (no ELK routes)
  const svg = await renderSvg(ws, view(), resolved, { a: { x: 100, y: 100 }, b: { x: 100, y: 900 } });
  const path = svg.match(/<path class="edge"[^>]* d="([^"]+)"/)[1];
  const nums = path.match(/-?[\d.]+/g).map(Number);
  const endY = nums[nums.length - 1];
  // b top border is at y=900 (shifted only if needed); end must be ~there,
  // not at 900+ (inside the 600-tall box) as with fixed NODE_H routing.
  assert.ok(endY <= 905, `edge ends at y=${endY}, expected on/above b border`);
  assert.ok(path.includes('900') || endY > 800, 'edge reaches the big node');
});

// ---- S26: long words / descriptions are wrapped or truncated ----

test('S26: 500-char single-word name wraps inside the node', async () => {
  const resolved = {
    elements: [el('a', { name: 'X'.repeat(500) })],
    relationships: [], boundary: null,
  };
  const svg = await renderSvg(makeWs(), view(), resolved);
  assertCleanSvg(svg);
  const nameLines = [...svg.matchAll(/class="node-name"[^>]*>([^<]*)</g)].map(m => m[1]);
  assert.ok(nameLines.length >= 2, 'name wrapped to multiple lines');
  for (const line of nameLines) assert.ok(line.length <= 30, `line fits: ${line.length} chars`);
  assert.ok(nameLines.join('').includes('…'), 'truncation marked');
});

test('S26: 400-char view description wraps and canvas accounts for it', async () => {
  const resolved = { elements: [el('a')], relationships: [], boundary: null };
  const svg = await renderSvg(makeWs(),
    view({ description: 'word '.repeat(80).trim() }), resolved);
  const { w } = assertCleanSvg(svg);
  const descLines = [...svg.matchAll(/class="rel-tech" text-anchor="start">([^<]*)</g)]
    .map(m => m[1]);
  assert.ok(descLines.length >= 2, 'description wrapped');
  for (const line of descLines) {
    assert.ok(24 + line.length * 6.4 <= w + 1, 'description line inside canvas');
  }
});

// ---- S27: shapes, groups, branding, terminology, animation ----

test('S27: all Structurizr shapes render distinctly', async () => {
  const shapes = ['Box', 'RoundedBox', 'Circle', 'Ellipse', 'Hexagon', 'Diamond',
    'Cylinder', 'Pipe', 'Person', 'Robot', 'Folder', 'WebBrowser',
    'MobileDevicePortrait', 'MobileDeviceLandscape', 'Component'];
  for (const shape of shapes) {
    const ws = makeWs({ elements: [{ tag: 'Software System', shape }] });
    const svg = await renderSvg(ws, view(), {
      elements: [el('a')], relationships: [], boundary: null,
    });
    assert.match(svg, new RegExp(`data-shape="${shape}"`), shape);
    assertCleanSvg(svg);
  }
  // spot-check geometry differs from a plain rounded rect
  const circle = await renderSvg(
    makeWs({ elements: [{ tag: 'Software System', shape: 'Circle' }] }),
    view(), { elements: [el('a')], relationships: [], boundary: null });
  assert.match(circle, /<circle[^>]*r="65"/);
  const browser = await renderSvg(
    makeWs({ elements: [{ tag: 'Software System', shape: 'WebBrowser' }] }),
    view(), { elements: [el('a')], relationships: [], boundary: null });
  assert.ok((browser.match(/<circle/g) || []).length >= 3, 'browser chrome dots');
});

test('S27: Person/Cylinder honour dashed border', async () => {
  for (const shape of ['Person', 'Cylinder']) {
    const ws = makeWs({ elements: [{ tag: 'Software System', shape, border: 'dashed' }] });
    const svg = await renderSvg(ws, view(), {
      elements: [el('a')], relationships: [], boundary: null,
    });
    assert.match(svg, /stroke-dasharray="6 4"/, shape);
  }
});

test('S27: group boxes drawn in landscape view', async () => {
  const ws = parseDsl(`workspace "W" { model {
      group "Bank" { a = softwareSystem "A" b = softwareSystem "B" }
      c = softwareSystem "C"
      a -> b "uses"
    } views { systemLandscape "L" { include * } } }`);
  const v = ws.views[0];
  const svg = await renderSvg(ws, v, resolveView(ws, v));
  assert.match(svg, /class="group-box" data-group="Bank"/);
  assert.match(svg, /class="group-label">Bank</);
});

test('S27: branding logo/font and terminology appear in SVG', async () => {
  const ws = makeWs();
  ws.branding = { logo: 'logo.png', font: 'Verdana' };
  ws.terminology = { softwareSystem: 'Systém' };
  const svg = await renderSvg(ws, view(), {
    elements: [el('a')], relationships: [], boundary: null,
  });
  assert.match(svg, /class="branding-logo" href="logo\.png"/);
  assert.match(svg, /font-family="Verdana,/);
  assert.match(svg, /\[Systém\]/);
  // unsafe logo is not embedded
  ws.branding = { logo: 'https://evil.example/x.png' };
  const svg2 = await renderSvg(ws, view(), {
    elements: [el('a')], relationships: [], boundary: null,
  });
  assert.ok(!svg2.includes('evil.example'));
});

test('S27: animation steps shown as static badges', async () => {
  const resolved = {
    elements: [el('a'), el('b')],
    relationships: [rel('r1', 'a', 'b')], boundary: null,
  };
  const svg = await renderSvg(makeWs(),
    view({ animation: [['a'], ['a', 'b']] }), resolved);
  assert.match(svg, /data-animation-steps="1,2"/);
  assert.match(svg, /class="anim-badge"/);
});

// ---- S28: styled fontSize wins in exported SVG ----

test('S28: fontSize emitted as inline style (beats stylesheet)', async () => {
  const ws = makeWs({
    elements: [{ tag: 'Software System', fontSize: 24 }],
    relationships: [{ tag: 'Relationship', fontSize: 18 }],
  });
  const svg = await renderSvg(ws, view(), {
    elements: [el('a'), el('b')],
    relationships: [rel('r1', 'a', 'b')], boundary: null,
  });
  assert.match(svg, /class="node-name" style="font-size:25px"/);
  assert.match(svg, /class="rel-label" style="font-size:18px"/);
});

// ---- S29: deployment export normalisation + bounded canvas ----

test('S29: leaf deployment node, orphan and cycle all render in export', async () => {
  const resolved = {
    elements: [
      el('leaf', { type: 'Deployment Node', name: 'Leaf', tags: ['Element', 'Deployment Node'] }),
      el('orphan', { type: 'Container Instance', name: 'Orphan', parentId: 'missing', tags: ['Element', 'Container Instance'] }),
      el('c1', { type: 'Deployment Node', name: 'C1', parentId: 'c2', tags: ['Element', 'Deployment Node'] }),
      el('c2', { type: 'Deployment Node', name: 'C2', parentId: 'c1', tags: ['Element', 'Deployment Node'] }),
    ],
    relationships: [rel('r1', 'leaf', 'orphan')], boundary: null,
  };
  const svg = await renderSvg(makeWs(), view({ type: 'deployment' }), resolved);
  assertCleanSvg(svg);
  for (const id of ['leaf', 'orphan', 'c1', 'c2']) {
    assert.ok(svg.includes(`data-id="${id}"`) || svg.includes(id === 'c1' ? 'C1' : id === 'c2' ? 'C2' : id),
      `${id} rendered (audit: only 1 of 4)`);
  }
  assert.match(svg, /class="edge"/, 'edge to former leaf node drawn');
});

test('S29: deployment wide 901 wraps into rows (was width 238114)', async () => {
  const elements = [el('root', { type: 'Deployment Node', name: 'Root', tags: ['Element', 'Deployment Node'] })];
  for (let i = 0; i < 900; i++) {
    elements.push(el('d' + i, {
      type: 'Infrastructure Node', name: 'Node ' + i, parentId: 'root',
      tags: ['Element', 'Infrastructure Node'],
    }));
  }
  const svg = await renderSvg(makeWs(), view({ type: 'deployment' }),
    { elements, relationships: [], boundary: null });
  const { w } = assertCleanSvg(svg);
  assert.ok(w < 4000, `deployment width ${w}`);
});

// ---- S15: image references in exported SVG ----

test('S15: unsafe image refs are not embedded', () => {
  for (const bad of ['https://evil.example/x.png', '//evil.example/x.png',
    '/etc/passwd', 'data:image/svg+xml;base64,PHN2Zz4=', 'file:///etc/passwd',
    'x.svg', 'javascript:alert(1)']) {
    assert.strictEqual(safeImageRef(bad), null, bad);
    const svg = renderImageSvg({ key: 'I', type: 'image', title: 'I', content: bad });
    assert.ok(!svg.includes('<image'), `${bad} not embedded`);
    assert.ok(!svg.includes('evil.example') && !svg.includes('/etc/passwd'));
  }
  for (const good of ['logo.png', 'images/logo.jpg', './a/b.gif',
    'data:image/png;base64,iVBORw0KGgo=']) {
    assert.strictEqual(safeImageRef(good), good, good);
  }
  const svg = renderImageSvg({ key: 'I', type: 'image', title: 'I', content: 'logo.png' });
  assert.match(svg, /<image href="logo\.png"/);
});

// ---- low-severity items ----

test('low: invalid autoLayout direction falls back to tb, not lr', async () => {
  const resolved = {
    elements: [el('a'), el('b')],
    relationships: [rel('r1', 'a', 'b')], boundary: null,
  };
  const layout = await layoutView(makeWs(), resolved,
    view({ autoLayout: { direction: 'xx' } }));
  const a = layout.positions.get('a'), b = layout.positions.get('b');
  assert.ok(b.y > a.y, 'b below a (tb), not beside (lr)');
});

test('low: duplicate data-id values are made unique', async () => {
  const resolved = {
    elements: [el('1'), el('b')],
    relationships: [rel('1', '1', 'b'), rel('1', 'b', '1')], boundary: null,
  };
  const svg = await renderSvg(makeWs(), view(), resolved);
  const ids = [...svg.matchAll(/data-id="([^"]+)"/g)].map(m => m[1]);
  assert.strictEqual(new Set(ids).size, ids.length, `unique data-ids: ${ids}`);
});

test('S31: big-bank example parses without warnings, deployment has edges', async () => {
  const path = require('node:path');
  const { loadWorkspaceFile } = require('../src/core/load');
  const ws = loadWorkspaceFile(path.join(__dirname, '..', 'examples', 'big-bank.dsl'));
  assert.deepStrictEqual(ws.warnings, []);
  const dep = ws.views.find(v => v.type === 'deployment');
  const resolved = resolveView(ws, dep);
  assert.ok(resolved.relationships.length > 0, 'deployment relationships exist');
  const svg = await renderSvg(ws, dep, resolved);
  assert.match(svg, /class="edge"/, 'deployment SVG has edges');
});
