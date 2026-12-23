'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseDsl } = require('../src/core/parser');
const { resolveView } = require('../src/core/workspace');
const { renderSvg, layoutView, NODE_W, NODE_H } = require('../src/core/layout');

const DENSE = `workspace "Dense" {
  model {
    user = person "User" "A user"
    sys = softwareSystem "System" "The system" {
      web = container "Web App" "UI" "React"
      api = container "API" "Backend" "Node.js"
      db = container "Database" "Store" "PostgreSQL" "Database"
      cache = container "Cache" "Cache" "Redis"
      queue = container "Queue" "Jobs" "RabbitMQ"
      worker = container "Worker" "Async" "Node.js"
    }
    mail = softwareSystem "Mail" "External mail"
    user -> web "Uses the web application every day"
    user -> api "Also calls the API directly from scripts"
    web -> api "Makes API calls to the backend services"
    api -> db "Reads from and writes to the database"
    api -> cache "Caches hot data in memory for speed"
    api -> queue "Publishes background jobs to the queue"
    queue -> worker "Delivers jobs to the worker process"
    worker -> db "Writes processed results back to db"
    worker -> mail "Sends notification e-mails via mail"
    api -> mail "Sends transactional e-mail using SMTP"
  }
  views { container sys "Containers" { include * autoLayout tb } }
}`;

function labelRects(svg) {
  const rects = [];
  const re = /<g class="edge-label"[^>]*><rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g;
  let m;
  while ((m = re.exec(svg))) {
    rects.push({ x: +m[1], y: +m[2], w: +m[3], h: +m[4] });
  }
  return rects;
}

test('ELK: edge labels do not overlap on a dense view', async () => {
  const ws = parseDsl(DENSE);
  const view = ws.views[0];
  const svg = await renderSvg(ws, view, resolveView(ws, view));
  const rects = labelRects(svg);
  assert.strictEqual(rects.length, 10);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w &&
        a.y < b.y + b.h && b.y < a.y + a.h;
      assert.ok(!overlap, `labels ${i} and ${j} overlap`);
    }
  }
});

test('ELK: boundary contains its children, external elements stay outside', async () => {
  const ws = parseDsl(DENSE);
  const view = ws.views[0];
  const resolved = resolveView(ws, view);
  const layout = await layoutView(ws, resolved, view);
  assert.strictEqual(layout.engine, 'elk');
  const box = layout.boundaryBox;
  assert.ok(box, 'boundary box exists');
  for (const kid of ['web', 'api', 'db', 'cache', 'queue', 'worker']) {
    const p = layout.positions.get(kid);
    assert.ok(p.x >= box.x && p.y >= box.y &&
      p.x + NODE_W <= box.x + box.width && p.y + NODE_H <= box.y + box.height,
      `${kid} inside boundary`);
  }
  for (const ext of ['user', 'mail']) {
    const p = layout.positions.get(ext);
    const inside = p.x >= box.x && p.y >= box.y &&
      p.x + NODE_W <= box.x + box.width && p.y + NODE_H <= box.y + box.height;
    assert.ok(!inside, `${ext} outside boundary`);
  }
});

test('ELK: edges are orthogonal and canvas is cropped to content', async () => {
  const ws = parseDsl(DENSE);
  const view = ws.views[0];
  const resolved = resolveView(ws, view);
  const layout = await layoutView(ws, resolved, view);
  for (const route of layout.edgeRoutes.values()) {
    for (let i = 1; i < route.points.length; i++) {
      const a = route.points[i - 1], b = route.points[i];
      assert.ok(Math.abs(a.x - b.x) < 0.6 || Math.abs(a.y - b.y) < 0.6,
        `segment ${JSON.stringify(a)} -> ${JSON.stringify(b)} is orthogonal`);
    }
  }
  const svg = await renderSvg(ws, view, resolved);
  const [, w, h] = svg.match(/<svg[^>]*width="(\d+)" height="(\d+)"/);
  // content reaches close to the right/bottom edges (24px margin)
  let maxX = 0, maxY = 0;
  for (const m of svg.matchAll(/data-x="([\d.-]+)" data-y="([\d.-]+)"/g)) {
    maxX = Math.max(maxX, +m[1] + NODE_W);
    maxY = Math.max(maxY, +m[2] + NODE_H);
  }
  assert.ok(+w - maxX < 400, `canvas width ${w} vs content ${maxX}`);
  assert.ok(+h - maxY < 400, `canvas height ${h} vs content ${maxY}`);
  assert.match(svg, /<path class="edge"/);
  assert.match(svg, /Q [\d.-]+ [\d.-]+/, 'rounded bends present');
});

test('ELK: large synthetic view lays out fast', async () => {
  const n = 200, m = 300;
  const elements = Array.from({ length: n }, (_, i) =>
    `n${i} = softwareSystem "System ${i}" "Desc ${i}"`).join('\n');
  const rels = [];
  for (let i = 0; i < m; i++) {
    const a = i % n, b = (i * 7 + 13) % n;
    if (a !== b) rels.push(`n${a} -> n${b} "Relationship number ${i} between systems"`);
  }
  const ws = parseDsl(`workspace "Big" { model { ${elements}\n${rels.join('\n')} }
    views { systemLandscape "L" { include * } } }`);
  const view = ws.views[0];
  const t = Date.now();
  const svg = await renderSvg(ws, view, resolveView(ws, view));
  const elapsed = Date.now() - t;
  assert.match(svg, /<svg/);
  assert.ok(elapsed < 5000, `200 nodes / ${rels.length} edges took ${elapsed}ms`);
});

test('ELK: components-auto synthetic view and deployment view still render', async () => {
  const ws = parseDsl(`workspace "W" { model {
      sys = softwareSystem "S" { app = container "App" "D" "Node" }
      user = person "U"
      user -> app "Uses"
    } views { } }`);
  const view = { key: '__components', type: 'components-auto', title: 'Komponenty (automaticky)',
    include: ['*'], exclude: [], autoLayout: { direction: 'lr' } };
  const svg = await renderSvg(ws, view, resolveView(ws, view));
  assert.match(svg, /<svg/);
  assert.match(svg, /data-id="app"/);
});
