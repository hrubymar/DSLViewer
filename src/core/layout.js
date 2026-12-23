'use strict';
/** Simple layered layout + SVG rendering for a resolved view. */

const { layeredLayout } = require('./autolayout');
const { themeStyles } = require('./themes');
const { esc } = require('./text');

function safeColor(value, fallback) {
  return /^#[0-9a-fA-F]{3,8}$|^[a-zA-Z]+$|^rgba?\([0-9.,\s%]+\)$/.test(String(value).trim())
    ? String(value).trim() : fallback;
}
const NODE_W = 260;
const NODE_H = 130;
const GAP_X = 110;
const GAP_Y = 70;

const TYPE_COLORS = {
  'Person': '#08427b',
  'Software System': '#1168bd',
  'Container': '#438dd5',
  'Component': '#85bbf0',
  'Deployment Node': '#ffffff',
  'Infrastructure Node': '#ffffff',
  'Container Instance': '#438dd5',
  'Software System Instance': '#1168bd',
  'Custom Element': '#6c757d',
};

function styleFor(workspace, element) {
  let background = TYPE_COLORS[element.type] || '#1168bd';
  let color = element.type.includes('Deployment') || element.type === 'Infrastructure Node' ? '#000000' : '#ffffff';
  let shape = element.type === 'Person' ? 'Person' : 'RoundedBox';
  let width = NODE_W, height = NODE_H, fontSize = 15, border = null, stroke = null;
  const themeElementStyles = (workspace.views && workspace.themes)
    ? workspace.themes.flatMap(t => themeStyles(t)) : [];
  for (const style of [...themeElementStyles, ...workspace.styles.elements]) {
    if (!element.tags.includes(style.tag)) continue;
    if (style.background) background = safeColor(style.background, background);
    if (style.color) color = safeColor(style.color, color);
    if (style.shape) shape = style.shape;
    if (style.width) width = Number(style.width) || width;
    if (style.height) height = Number(style.height) || height;
    if (style.fontSize) fontSize = Number(style.fontSize) || fontSize;
    if (style.border) border = style.border;
    if (style.stroke) stroke = safeColor(style.stroke, stroke);
  }
  return { background, color, shape, width, height, fontSize, border, stroke };
}

function relationshipStyleFor(workspace, rel) {
  let color = '#707070', thickness = 2, dashed = false;
  for (const style of workspace.styles.relationships) {
    if (!rel.tags.includes(style.tag)) continue;
    if (style.color) color = safeColor(style.color, color);
    if (style.thickness) thickness = Number(style.thickness) || thickness;
    if (style.style) dashed = /dashed/i.test(style.style);
  }
  return { color, thickness, dashed };
}

/**
 * Layered layout: layer = longest path from a source (cycle-safe),
 * nodes stacked within a layer. Boundary children are laid out in the
 * middle layers, external elements that only send go left, only receive
 * go right. Deployment views keep the node hierarchy as nested boxes.
 */
function layoutView(workspace, resolved, view) {
  const { elements, relationships, boundary } = resolved;
  if (!elements.length) return { positions: new Map(), width: 800, height: 500, boundaryBox: null };
  if (view.type === 'deployment') return layoutDeployment(workspace, resolved);

  // boundary containment like upstream clusters: children inside, external
  // senders on the rank before, external receivers after
  let fixedRanks = null;
  if (boundary) {
    const kids = elements.filter(e => e.parentId === boundary.id);
    const kidIds = new Set(kids.map(e => e.id));
    fixedRanks = new Map();
    for (const e of elements) {
      if (kidIds.has(e.id)) continue;
      const sends = relationships.some(r => r.sourceId === e.id && kidIds.has(r.destinationId));
      const receives = relationships.some(r => r.destinationId === e.id && kidIds.has(r.sourceId));
      fixedRanks.set(e.id, sends && !receives ? -1 : 99);
    }
    // receiver rank depends on kid depth; approximate with kid count cap
    const kidEdges = relationships.filter(r => kidIds.has(r.sourceId) && kidIds.has(r.destinationId));
    let depth = 0;
    const rank = new Map(kids.map(k => [k.id, 0]));
    for (let i = 0; i < kids.length + 1; i++) {
      for (const e of kidEdges) {
        rank.set(e.destinationId, Math.max(rank.get(e.destinationId), rank.get(e.sourceId) + 1));
      }
    }
    depth = Math.max(0, ...rank.values());
    for (const [id, r] of fixedRanks) if (r === 99) fixedRanks.set(id, depth + 1);
  }

  const auto = view.autoLayout || {};
  const { positions, edgePaths, width, height } = layeredLayout(
    elements.map(e => e.id),
    relationships.map(r => ({ id: r.id, sourceId: r.sourceId, destinationId: r.destinationId })),
    {
      direction: auto.direction || 'tb',
      rankSeparation: auto.rankSeparation,
      nodeSeparation: auto.nodeSeparation,
      nodeW: NODE_W, nodeH: NODE_H,
      fixedRanks,
    });

  let boundaryBox = null;
  if (boundary) {
    const kids = elements.filter(e => e.parentId === boundary.id);
    if (kids.length) {
      const xs = kids.map(k => positions.get(k.id).x);
      const ys = kids.map(k => positions.get(k.id).y);
      const pad = 34;
      boundaryBox = {
        x: Math.min(...xs) - pad, y: Math.min(...ys) - pad - 18,
        width: Math.max(...xs) + NODE_W - Math.min(...xs) + pad * 2,
        height: Math.max(...ys) + NODE_H - Math.min(...ys) + pad * 2 + 18,
        label: boundary.name,
      };
    }
  }
  return { positions, edgePaths, width, height, boundaryBox };
}

function layoutDeployment(workspace, resolved) {
  const { elements } = resolved;
  const positions = new Map();
  const boxes = [];
  const byParent = new Map();
  for (const e of elements) {
    const key = e.parentId || '__root';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(e);
  }
  const isBox = (e) => e.type === 'Deployment Node';
  function measure(node) {
    const kids = byParent.get(node.id) || [];
    if (!kids.length) return { w: NODE_W, h: NODE_H };
    let w = 0, h = 0;
    for (const kid of kids) {
      const m = measure(kid);
      w += m.w + 30; h = Math.max(h, m.h);
    }
    return { w: Math.max(NODE_W, w + 30), h: h + 110 };
  }
  function place(node, x, y) {
    const kids = byParent.get(node.id) || [];
    const m = measure(node);
    if (isBox(node)) {
      boxes.push({ x, y, width: m.w, height: m.h, label: node.name, sub: node.technology || '', dashed: true });
      let cx = x + 30;
      for (const kid of kids) {
        const km = measure(kid);
        place(kid, cx, y + 70);
        cx += km.w + 30;
      }
    } else {
      positions.set(node.id, { x, y });
    }
    return m;
  }
  let x = 60;
  let maxH = 0;
  for (const root of byParent.get('__root') || []) {
    const m = place(root, x, 110);
    x += m.w + 60;
    maxH = Math.max(maxH, m.h);
  }
  return { positions, width: Math.max(800, x + 40), height: maxH + 220, boundaryBox: null, boxes };
}

function wrap(text, maxChars) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > maxChars && line) { lines.push(line); line = w; }
    else line = (line + ' ' + w).trim();
  }
  if (line) lines.push(line);
  return lines.slice(0, 4);
}

const TYPE_ICONS = {
  'Person': '<circle cx="0" cy="-5" r="4"/><path d="M-6 8 Q0 1 6 8"/>',
  'Software System': '<rect x="-8" y="-7" width="16" height="14" rx="2"/><path d="M-8 -2 H8 M-4 3 h8"/>',
  'Container': '<rect x="-8" y="-7" width="16" height="14" rx="2"/><path d="M-8 -2 H8"/>',
  'Component': '<rect x="-7" y="-7" width="14" height="14" rx="2"/><path d="M-7 0 H7 M0 -7 V7"/>',
  'Deployment Node': '<rect x="-8" y="-6" width="16" height="12" rx="2"/><circle cx="-4" cy="0" r="1.4" fill="currentColor"/><path d="M0 0 h5"/>',
  'Infrastructure Node': '<circle cx="0" cy="0" r="3"/><path d="M0 -8 V-3 M0 3 V8 M-8 0 H-3 M3 0 H8"/>',
  'Container Instance': '<rect x="-8" y="-7" width="16" height="14" rx="2"/><path d="M-8 -2 H8 M-3 6 l3-4 3 4"/>',
  'Software System Instance': '<rect x="-8" y="-7" width="16" height="14" rx="2"/><path d="M-8 -2 H8 M-4 3 h8"/>',
  'Custom Element': '<path d="M0 -8 L7 0 L0 8 L-7 0 Z"/>',
};
function iconSvg(element, x, y, color) {
  const paths = TYPE_ICONS[element.type] || TYPE_ICONS['Custom Element'];
  const database = element.tags.includes('Database');
  const body = database
    ? '<ellipse cx="0" cy="-5" rx="7" ry="3"/><path d="M-7 -5 V5 A7 3 0 0 0 7 5 V-5 M-7 0 A7 3 0 0 0 7 0"/>'
    : paths;
  return `<g class="node-icon" transform="translate(${x} ${y})" fill="none" stroke="${color}" stroke-width="1.6" color="${color}">${body}</g>`;
}

function nodeSvg(workspace, element, pos) {
  const st = styleFor(workspace, element);
  const { x, y } = pos;
  const w = st.width, h = st.height;
  const typeLabel = element.technology
    ? `[${element.type}: ${element.technology}]` : `[${element.type}]`;
  const nameLines = wrap(element.name, element.type === 'Person' ? 20 : 24);
  const descLines = wrap(element.description, 34).slice(0, 3);
  const cx = x + w / 2;
  let shape = '';
  if (st.shape === 'Person') {
    shape = `<circle cx="${cx}" cy="${y + 24}" r="17" fill="${st.background}"/>
      <path d="M ${x + 4} ${y + h} L ${x + 4} ${y + 66} Q ${cx} ${y + 40} ${x + w - 4} ${y + 66} L ${x + w - 4} ${y + h} Z" fill="${st.background}"/>`;
  } else if (/cylinder|database/i.test(st.shape) || element.tags.includes('Database')) {
    shape = `<path d="M ${x} ${y + 16} A ${w / 2} 16 0 0 1 ${x + w} ${y + 16} L ${x + w} ${y + h - 16} A ${w / 2} 16 0 0 1 ${x} ${y + h - 16} Z" fill="${st.background}" stroke="${st.stroke || 'none'}"/>
      <ellipse cx="${cx}" cy="${y + 16}" rx="${w / 2}" ry="16" fill="${st.background}" stroke="rgba(0,0,0,0.25)"/>`;
  } else {
    const rx = /box/i.test(st.shape) && !/rounded/i.test(st.shape) ? 2 : 14;
    const dash = st.border && /dashed/i.test(st.border) ? ' stroke-dasharray="6 4"' : '';
    shape = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${st.background}" stroke="${st.stroke || 'rgba(0,0,0,0.2)'}"${dash}/>`;
  }
  const textTop = st.shape === 'Person' ? y + 66 : y + 30;
  let ty = textTop;
  const texts = [];
  for (const line of nameLines) { texts.push(`<text x="${cx}" y="${ty}" class="node-name" fill="${st.color}">${esc(line)}</text>`); ty += 19; }
  texts.push(`<text x="${cx}" y="${ty + 2}" class="node-type" fill="${st.color}">${esc(typeLabel)}</text>`);
  ty += 22;
  for (const line of descLines) { texts.push(`<text x="${cx}" y="${ty}" class="node-desc" fill="${st.color}">${esc(line)}</text>`); ty += 15; }
  return `<g class="node" data-id="${esc(element.id)}" data-x="${x}" data-y="${y}">${shape}${iconSvg(element, x + 22, y + 22, st.color)}${texts.join('')}</g>`;
}

/**
 * Orthogonal (Manhattan) routing: every segment horizontal or vertical,
 * starting and ending exactly on the node borders so lines never enter
 * the boxes. Dummy waypoints from the layered layout become elbows.
 */
function orthogonalRoute(s, d, routed, direction) {
  const horizontal = direction === 'lr' || direction === 'rl';
  const sc = { x: s.x + NODE_W / 2, y: s.y + NODE_H / 2 };
  const dc = { x: d.x + NODE_W / 2, y: d.y + NODE_H / 2 };
  if (s === d || (s.x === d.x && s.y === d.y)) {
    return [
      { x: s.x + NODE_W, y: sc.y - 18 },
      { x: s.x + NODE_W + 36, y: sc.y - 18 },
      { x: s.x + NODE_W + 36, y: sc.y + 18 },
      { x: s.x + NODE_W + 8, y: sc.y + 18 },
    ];
  }
  const waypoints = routed && routed.length > 2 ? routed.slice(1, -1) : [];
  const points = [];
  if (horizontal) {
    const forward = dc.x >= sc.x;
    const start = { x: forward ? s.x + NODE_W : s.x, y: sc.y };
    const end = { x: forward ? d.x - 8 : d.x + NODE_W + 8, y: dc.y };
    points.push(start);
    let cur = start;
    for (const wp of [...waypoints, end]) {
      if (Math.abs(wp.y - cur.y) > 1) {
        const midX = cur.x + (wp.x - cur.x) / 2;
        points.push({ x: midX, y: cur.y }, { x: midX, y: wp.y });
      }
      points.push({ x: wp.x, y: wp.y });
      cur = wp;
    }
  } else {
    const forward = dc.y >= sc.y;
    const start = { x: sc.x, y: forward ? s.y + NODE_H : s.y };
    const end = { x: dc.x, y: forward ? d.y - 8 : d.y + NODE_H + 8 };
    points.push(start);
    let cur = start;
    for (const wp of [...waypoints, end]) {
      if (Math.abs(wp.x - cur.x) > 1) {
        const midY = cur.y + (wp.y - cur.y) / 2;
        points.push({ x: cur.x, y: midY }, { x: wp.x, y: midY });
      }
      points.push({ x: wp.x, y: wp.y });
      cur = wp;
    }
  }
  // drop consecutive duplicates / collinear points
  return points.filter((pt, i) => i === 0 ||
    Math.abs(pt.x - points[i - 1].x) > 0.5 || Math.abs(pt.y - points[i - 1].y) > 0.5);
}

function renderSvg(workspace, view, resolved, manualPositions) {
  const layout = layoutView(workspace, resolved, view);
  const { positions, boundaryBox, boxes } = layout;
  let { edgePaths } = layout;
  let { width, height } = layout;
  // phase 6: manual layout overrides automatic positions
  if (manualPositions) {
    edgePaths = null; // manual moves invalidate routed vertices
    for (const [id, pos] of Object.entries(manualPositions)) {
      if (positions.has(id) && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        positions.set(id, { x: pos.x, y: pos.y });
        width = Math.max(width, pos.x + NODE_W + 40);
        height = Math.max(height, pos.y + NODE_H + 40);
      }
    }
  }
  const byId = new Map(resolved.elements.map(e => [e.id, e]));
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="Segoe UI, Arial, sans-serif">`);
  parts.push(`<style>
    .node-name{font-size:16px;font-weight:600;text-anchor:middle}
    .node-type{font-size:11px;text-anchor:middle;opacity:.85}
    .node-desc{font-size:12px;text-anchor:middle;opacity:.92}
    .rel-label{font-size:11.5px;text-anchor:middle;fill:#333}
    .rel-tech{font-size:10.5px;text-anchor:middle;fill:#666}
    .view-title{font-size:20px;font-weight:700;fill:#222}
    .boundary-label{font-size:13px;font-weight:600;fill:#444}
    .node{filter:drop-shadow(0 3px 5px rgba(20,35,60,.25))}
    .node.dim,.edge.dim,.edge-label.dim{opacity:.15}
    .node.selected{filter:drop-shadow(0 0 0 #e67e22) drop-shadow(0 4px 10px rgba(230,126,34,.55))}
    .node.connected{filter:drop-shadow(0 4px 9px rgba(17,104,189,.5))}
    .edge.highlight{stroke:#e67e22 !important;stroke-width:3.5 !important}
  </style>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);
  parts.push(`<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#707070"/></marker></defs>`);
  parts.push(`<text x="24" y="36" class="view-title">${esc(view.title || view.key)}</text>`);
  if (view.description) parts.push(`<text x="24" y="58" class="rel-tech" text-anchor="start">${esc(view.description)}</text>`);

  for (const box of boxes || []) {
    parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="10" fill="#fbfbfb" stroke="#999" stroke-dasharray="7 5"/>
      <text x="${box.x + 14}" y="${box.y + 26}" class="boundary-label">${esc(box.label)}</text>
      ${box.sub ? `<text x="${box.x + 14}" y="${box.y + 44}" class="rel-tech" text-anchor="start">[Deployment Node: ${esc(box.sub)}]</text>` : ''}`);
  }
  if (boundaryBox) {
    parts.push(`<rect x="${boundaryBox.x}" y="${boundaryBox.y}" width="${boundaryBox.width}" height="${boundaryBox.height}" rx="10" fill="none" stroke="#999" stroke-dasharray="7 5"/>
      <text x="${boundaryBox.x + 14}" y="${boundaryBox.y + 24}" class="boundary-label">${esc(boundaryBox.label)}</text>`);
  }

  // edges first (under nodes), labels after nodes; polyline routing
  // through dummy-node vertices like Graphviz splines=polyline
  const labelParts = [];
  for (const rel of resolved.relationships) {
    const s = positions.get(rel.sourceId), d = positions.get(rel.destinationId);
    if (!s || !d) continue;
    const st = relationshipStyleFor(workspace, rel);
    const routed = (edgePaths && edgePaths.get(rel.id)) || null;
    const points = orthogonalRoute(s, d, routed, view.autoLayout?.direction);
    const pointsAttr = points.map(p => `${Math.round(p.x)},${Math.round(p.y)}`).join(' ');
    parts.push(`<polyline class="edge" data-id="${esc(rel.id)}" data-source="${esc(rel.sourceId)}" data-destination="${esc(rel.destinationId)}" points="${pointsAttr}" fill="none" stroke="${st.color}" stroke-width="${st.thickness}"${st.dashed || rel.tags?.includes('Containment') ? ' stroke-dasharray="6 4"' : ''} marker-end="url(#arrow)"/>`);
    // label at the middle of the routed path
    let total = 0;
    const segments = [];
    for (let i = 1; i < points.length; i++) {
      const len = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
      segments.push(len); total += len;
    }
    let mx = points[0].x, my = points[0].y, remaining = total / 2;
    for (let i = 1; i < points.length; i++) {
      if (remaining <= segments[i - 1]) {
        const t = segments[i - 1] ? remaining / segments[i - 1] : 0;
        mx = points[i - 1].x + (points[i].x - points[i - 1].x) * t;
        my = points[i - 1].y + (points[i].y - points[i - 1].y) * t;
        break;
      }
      remaining -= segments[i - 1];
      mx = points[i].x; my = points[i].y;
    }
    const label = rel.order ? `${rel.order}. ${rel.description}` : rel.description;
    if (label) {
      const lines = wrap(label, 30);
      const wLabel = Math.max(...lines.map(l => l.length)) * 6.4 + 12;
      const hLabel = lines.length * 14 + (rel.technology ? 24 : 8);
      labelParts.push(`<g class="edge-label" data-source="${esc(rel.sourceId)}" data-destination="${esc(rel.destinationId)}"><rect x="${mx - wLabel / 2}" y="${my - hLabel / 2}" width="${wLabel}" height="${hLabel}" rx="4" fill="#ffffff" opacity="0.88"/>`);
      lines.forEach((line, i) => {
        labelParts.push(`<text x="${mx}" y="${my - hLabel / 2 + 15 + i * 14}" class="rel-label">${esc(line)}</text>`);
      });
      if (rel.technology) {
        labelParts.push(`<text x="${mx}" y="${my + hLabel / 2 - 5}" class="rel-tech">[${esc(rel.technology)}]</text>`);
      }
      labelParts.push('</g>');
    }
  }
  for (const e of resolved.elements) {
    const pos = positions.get(e.id);
    if (pos && e.type !== 'Deployment Node') parts.push(nodeSvg(workspace, e, pos));
  }
  parts.push(...labelParts);
  parts.push('</svg>');
  return parts.join('\n');
}

module.exports = { layoutView, renderSvg, styleFor, NODE_W, NODE_H };
