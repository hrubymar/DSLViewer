'use strict';
/** ELK (Eclipse Layout Kernel) layered layout + orthogonal routing,
 *  with SVG rendering for a resolved view. The pre-ELK layered layout
 *  in autolayout.js remains only as a fallback if ELK fails. */

const { layeredLayout } = require('./autolayout');
const themesModule = require('./themes');
const { themeStyles } = themesModule;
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

const STYLE_ALIASES = {
  strokewidth: 'strokeWidth', fontsize: 'fontSize', colour: 'color',
};
function normalizeStyle(style) {
  const out = {};
  for (const [k, v] of Object.entries(style || {})) {
    out[STYLE_ALIASES[k.toLowerCase()] || k] = v;
  }
  return out;
}
function themeElementStyles(workspace) {
  const out = [];
  for (const theme of workspace.themes || []) {
    const styles = themeStyles(theme);
    if (Array.isArray(styles)) out.push(...styles);
    else if (styles && styles.elements) out.push(...styles.elements);
  }
  return out;
}
function themeRelationshipStyles(workspace) {
  const out = [];
  for (const theme of workspace.themes || []) {
    const styles = themeStyles(theme);
    if (styles && !Array.isArray(styles) && styles.relationships) {
      out.push(...styles.relationships);
    }
    const key = themesModule.normalizeThemeName
      ? themesModule.normalizeThemeName(theme) : null;
    const entry = key && themesModule.THEMES ? themesModule.THEMES[key] : null;
    if (entry && entry.relationships) out.push(...entry.relationships);
  }
  return out;
}
function clampOpacity(value, fallback = 1) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
}

function styleFor(workspace, element) {
  let background = TYPE_COLORS[element.type] || '#1168bd';
  let color = element.type.includes('Deployment') || element.type === 'Infrastructure Node' ? '#000000' : '#ffffff';
  let shape = element.type === 'Person' ? 'Person' : 'RoundedBox';
  let width = NODE_W, height = NODE_H, fontSize = 15, border = null, stroke = null;
  let opacity = 1, strokeWidth = 1, metadata = true, showDescription = true, icon = null;
  for (const rawStyle of [...themeElementStyles(workspace), ...workspace.styles.elements]) {
    const style = normalizeStyle(rawStyle);
    if (!element.tags.includes(style.tag)) continue;
    if (style.background) background = safeColor(style.background, background);
    if (style.color) color = safeColor(style.color, color);
    if (style.shape) shape = style.shape;
    if (style.width) width = Number(style.width) || width;
    if (style.height) height = Number(style.height) || height;
    if (style.fontSize) fontSize = Number(style.fontSize) || fontSize;
    if (style.border) border = style.border;
    if (style.stroke) stroke = safeColor(style.stroke, stroke);
    if (style.strokeWidth !== undefined) strokeWidth = Number(style.strokeWidth) || strokeWidth;
    if (style.opacity !== undefined) opacity = clampOpacity(style.opacity, opacity);
    if (style.metadata !== undefined) metadata = style.metadata !== false && style.metadata !== 'false';
    if (style.description !== undefined) {
      showDescription = style.description !== false && style.description !== 'false';
    }
    if (style.icon) icon = style.icon;
  }
  return { background, color, shape, width, height, fontSize, border, stroke,
    opacity, strokeWidth, metadata, showDescription, icon };
}

function relationshipStyleFor(workspace, rel) {
  let color = '#707070', thickness = 2, dashed = false, opacity = 1, fontSize = 11.5;
  for (const rawStyle of [...themeRelationshipStyles(workspace),
    ...workspace.styles.relationships]) {
    const style = normalizeStyle(rawStyle);
    if (!rel.tags.includes(style.tag)) continue;
    if (style.color) color = safeColor(style.color, color);
    if (style.thickness) thickness = Number(style.thickness) || thickness;
    if (style.width) thickness = Number(style.width) || thickness;
    if (style.style) dashed = /dashed/i.test(style.style);
    if (style.dashed !== undefined) dashed = style.dashed === true || style.dashed === 'true';
    if (style.opacity !== undefined) opacity = clampOpacity(style.opacity, opacity);
    if (style.fontSize) fontSize = Number(style.fontSize) || fontSize;
  }
  return { color, thickness, dashed, opacity, fontSize };
}

/**
 * Layered layout: layer = longest path from a source (cycle-safe),
 * nodes stacked within a layer. Boundary children are laid out in the
 * middle layers, external elements that only send go left, only receive
 * go right. Deployment views keep the node hierarchy as nested boxes.
 */

/** Edge label text metrics, shared by ELK label sizing and SVG rendering. */
function labelMetrics(rel) {
  const label = rel.order ? `${rel.order}. ${rel.description || ''}`.trim() : (rel.description || '');
  if (!label && !rel.technology) return null;
  const lines = label ? wrap(label, 30) : [];
  const width = Math.max(40,
    ...lines.map(l => l.length * 6.4 + 12),
    rel.technology ? (rel.technology.length + 2) * 6.0 + 12 : 0);
  const height = lines.length * 14 + (rel.technology ? 24 : 8);
  return { lines, width: Math.ceil(width), height };
}

const ELK_DIRECTIONS = { tb: 'DOWN', bt: 'UP', lr: 'RIGHT', rl: 'LEFT' };
let elkInstance = null;
function getElk() {
  if (!elkInstance) {
    const ELK = require('elkjs');
    elkInstance = new ELK();
  }
  return elkInstance;
}

/**
 * ELK layered layout with orthogonal routing. Edge labels are handed to
 * ELK with real sizes so it places them without overlaps; boundary
 * children form a nested ELK node (hierarchy INCLUDE_CHILDREN) so they
 * stay inside the boundary box and external elements stay outside.
 * Returns positions (absolute), edgeRoutes (id -> {points, label:{x,y}}),
 * boundaryBox and content size. Coordinates are relative to the graph
 * origin; renderSvg crops/shifts them onto the final canvas.
 */
async function elkLayoutView(workspace, resolved, view) {
  const { elements, relationships, boundary } = resolved;
  const auto = view.autoLayout || {};
  const direction = ELK_DIRECTIONS[(auto.direction || 'tb').toLowerCase()] || 'DOWN';
  // DSL separations are in 300dpi units, default 300 (like upstream).
  const rankSep = Math.min(240, Math.max(70, ((auto.rankSeparation ?? 300) / 300) * 120));
  const nodeSep = Math.min(180, Math.max(40, ((auto.nodeSeparation ?? 300) / 300) * 75));
  const edgeSep = Math.min(120, Math.max(8, ((auto.edgeSeparation ?? 300) / 300) * 18));
  const nodeOf = (e) => {
    const st = styleFor(workspace, e);
    return { id: e.id, width: st.width, height: st.height };
  };
  const kids = boundary ? elements.filter(e => e.parentId === boundary.id) : [];
  const kidIds = new Set(kids.map(e => e.id));
  const children = [];
  for (const e of elements) {
    if (kidIds.has(e.id)) continue;
    children.push(nodeOf(e));
  }
  if (boundary && kids.length) {
    children.push({
      id: '__boundary__',
      layoutOptions: {
        'elk.padding': '[top=46,left=36,bottom=36,right=36]',
        'elk.spacing.nodeNode': String(nodeSep),
        'elk.layered.spacing.nodeNodeBetweenLayers': String(rankSep),
      },
      children: kids.map(nodeOf),
    });
  }
  const elementIds = new Set(elements.map(e => e.id));
  const edges = [];
  for (const rel of relationships) {
    if (!elementIds.has(rel.sourceId) || !elementIds.has(rel.destinationId)) continue;
    const metrics = labelMetrics(rel);
    edges.push({
      id: rel.id,
      sources: [rel.sourceId],
      targets: [rel.destinationId],
      ...(metrics ? { labels: [{ text: metrics.lines.join(' '), width: metrics.width, height: metrics.height }] } : {}),
    });
  }
  const graph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.spacing.nodeNode': String(nodeSep),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(rankSep),
      'elk.spacing.edgeEdge': String(edgeSep),
      'elk.spacing.edgeNode': '26',
      'elk.layered.spacing.edgeEdgeBetweenLayers': String(edgeSep),
      'elk.layered.spacing.edgeNodeBetweenLayers': '26',
      'elk.spacing.labelLabel': '8',
      'elk.spacing.labelNode': '10',
      'elk.layered.edgeLabels.placement': 'CENTER',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.padding': '[top=12,left=12,bottom=12,right=12]',
    },
    children,
    edges,
  };
  const result = await getElk().layout(graph);
  const positions = new Map();
  let boundaryBox = null;
  const collect = (node, offsetX, offsetY) => {
    const x = offsetX + (node.x || 0);
    const y = offsetY + (node.y || 0);
    if (node.id === '__boundary__') {
      boundaryBox = { x, y, width: node.width, height: node.height, label: boundary.name };
    } else if (node.id !== 'root') {
      positions.set(node.id, { x, y });
    }
    for (const child of node.children || []) collect(child, x, y);
  };
  collect(result, 0, 0);
  // Edge sections/labels are relative to the edge's container node.
  const containerOffset = (containerId) => {
    if (!containerId || containerId === 'root') return { x: 0, y: 0 };
    if (containerId === '__boundary__' && boundaryBox) return { x: boundaryBox.x, y: boundaryBox.y };
    return { x: 0, y: 0 };
  };
  const edgeRoutes = new Map();
  for (const edge of result.edges || []) {
    const off = containerOffset(edge.container);
    const section = (edge.sections || [])[0];
    if (!section) continue;
    const points = [section.startPoint, ...(section.bendPoints || []), section.endPoint]
      .map(p => ({ x: p.x + off.x, y: p.y + off.y }));
    const label = (edge.labels || [])[0];
    edgeRoutes.set(edge.id, {
      points,
      label: label && label.x !== undefined
        ? { x: label.x + off.x, y: label.y + off.y } : null,
    });
  }
  return {
    positions, edgeRoutes, boundaryBox,
    width: result.width || 800, height: result.height || 500, engine: 'elk',
  };
}

/** Pre-ELK layered layout, kept only as a fallback if ELK fails. */
function fallbackLayoutView(workspace, resolved, view) {
  const { elements, relationships, boundary } = resolved;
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
    const kidEdges = relationships.filter(r => kidIds.has(r.sourceId) && kidIds.has(r.destinationId));
    const rank = new Map(kids.map(k => [k.id, 0]));
    for (let i = 0; i < kids.length + 1; i++) {
      for (const e of kidEdges) {
        rank.set(e.destinationId, Math.max(rank.get(e.destinationId), rank.get(e.sourceId) + 1));
      }
    }
    const depth = Math.max(0, ...rank.values());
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
  const edgeRoutes = new Map();
  for (const [id, points] of edgePaths) edgeRoutes.set(id, { points, label: null, viaDummies: true });
  return { positions, edgeRoutes, boundaryBox, width, height, engine: 'fallback' };
}

/**
 * Lay out a resolved view. Deployment views keep the nested-box layout;
 * everything else goes through ELK (async). Manual positions override
 * node positions and invalidate ELK edge routes (edges are then routed
 * orthogonally between the fixed boxes in renderSvg).
 */
async function layoutView(workspace, resolved, view, manualPositions) {
  const { elements } = resolved;
  if (!elements.length) {
    return { positions: new Map(), edgeRoutes: new Map(), width: 800, height: 500, boundaryBox: null, engine: 'empty' };
  }
  let layout;
  if (view.type === 'deployment') {
    layout = { ...layoutDeployment(workspace, resolved), edgeRoutes: new Map(), engine: 'deployment' };
  } else {
    try {
      layout = await elkLayoutView(workspace, resolved, view);
    } catch (e) {
      console.error(`ELK layout failed for view '${view.key}', using fallback layout: ${e.message}`);
      layout = fallbackLayoutView(workspace, resolved, view);
    }
  }
  if (manualPositions) {
    let moved = false;
    for (const [id, pos] of Object.entries(manualPositions)) {
      if (layout.positions.has(id) && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        layout.positions.set(id, { x: pos.x, y: pos.y });
        moved = true;
      }
    }
    if (moved) {
      layout.edgeRoutes = new Map(); // routes no longer match the boxes
      layout.manual = true;
      if (layout.boundaryBox && resolved.boundary) {
        const kids = elements.filter(e => e.parentId === resolved.boundary.id && layout.positions.has(e.id));
        if (kids.length) {
          const xs = kids.map(k => layout.positions.get(k.id).x);
          const ys = kids.map(k => layout.positions.get(k.id).y);
          const pad = 34;
          layout.boundaryBox = {
            x: Math.min(...xs) - pad, y: Math.min(...ys) - pad - 18,
            width: Math.max(...xs) + NODE_W - Math.min(...xs) + pad * 2,
            height: Math.max(...ys) + NODE_H - Math.min(...ys) + pad * 2 + 18,
            label: resolved.boundary.name,
          };
        }
      }
    }
  }
  return layout;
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
  const descLines = st.showDescription ? wrap(element.description, 34).slice(0, 3) : [];
  const cx = x + w / 2;
  let shape = '';
  if (st.shape === 'Person') {
    shape = `<circle cx="${cx}" cy="${y + 24}" r="17" fill="${st.background}" stroke="${st.stroke || 'none'}" stroke-width="${st.strokeWidth}"/>
      <path d="M ${x + 4} ${y + h} L ${x + 4} ${y + 66} Q ${cx} ${y + 40} ${x + w - 4} ${y + 66} L ${x + w - 4} ${y + h} Z" fill="${st.background}" stroke="${st.stroke || 'none'}" stroke-width="${st.strokeWidth}"/>`;
  } else if (/cylinder|database/i.test(st.shape) || element.tags.includes('Database')) {
    shape = `<path d="M ${x} ${y + 16} A ${w / 2} 16 0 0 1 ${x + w} ${y + 16} L ${x + w} ${y + h - 16} A ${w / 2} 16 0 0 1 ${x} ${y + h - 16} Z" fill="${st.background}" stroke="${st.stroke || 'none'}" stroke-width="${st.strokeWidth}"/>
      <ellipse cx="${cx}" cy="${y + 16}" rx="${w / 2}" ry="16" fill="${st.background}" stroke="rgba(0,0,0,0.25)" stroke-width="${st.strokeWidth}"/>`;
  } else {
    const rx = /box/i.test(st.shape) && !/rounded/i.test(st.shape) ? 2 : 14;
    const dash = st.border && /dashed/i.test(st.border) ? ' stroke-dasharray="6 4"' : '';
    shape = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${st.background}" stroke="${st.stroke || 'rgba(0,0,0,0.2)'}" stroke-width="${st.strokeWidth}"${dash}/>`;
  }
  const textTop = st.shape === 'Person' ? y + 66 : y + 30;
  let ty = textTop;
  const texts = [];
  for (const line of nameLines) {
    texts.push(`<text x="${cx}" y="${ty}" class="node-name" font-size="${st.fontSize + 1}" fill="${st.color}">${esc(line)}</text>`);
    ty += Math.max(19, st.fontSize + 4);
  }
  if (st.metadata) {
    texts.push(`<text x="${cx}" y="${ty + 2}" class="node-type" fill="${st.color}">${esc(typeLabel)}</text>`);
    ty += 22;
  }
  for (const line of descLines) {
    texts.push(`<text x="${cx}" y="${ty}" class="node-desc" font-size="${Math.max(9, st.fontSize - 3)}" fill="${st.color}">${esc(line)}</text>`);
    ty += 15;
  }
  return `<g class="node" data-id="${esc(element.id)}" data-x="${x}" data-y="${y}" opacity="${st.opacity}">${shape}${iconSvg(element, x + 22, y + 22, st.color)}${texts.join('')}</g>`;
}

/**
 * Orthogonal (Manhattan) routing between fixed boxes (manual layout,
 * deployment views, ELK fallback): every segment horizontal or vertical,
 * starting and ending exactly on the node borders. srcOff/dstOff spread
 * attachment points along the side (0..1) so edges sharing a node do not
 * all pile onto the centre point.
 */
function orthogonalRoute(s, d, routed, direction, srcOff = 0.5, dstOff = 0.5) {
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
    const start = { x: forward ? s.x + NODE_W : s.x, y: s.y + NODE_H * srcOff };
    const end = { x: forward ? d.x - 8 : d.x + NODE_W + 8, y: d.y + NODE_H * dstOff };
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
    const start = { x: s.x + NODE_W * srcOff, y: forward ? s.y + NODE_H : s.y };
    const end = { x: d.x + NODE_W * dstOff, y: forward ? d.y - 8 : d.y + NODE_H + 8 };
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
  return points.filter((pt, i) => i === 0 ||
    Math.abs(pt.x - points[i - 1].x) > 0.5 || Math.abs(pt.y - points[i - 1].y) > 0.5);
}

/** Attachment offsets per relationship for fallback routing. */
function portOffsets(resolved, positions, direction) {
  const horizontal = direction === 'lr' || direction === 'rl';
  const out = new Map(), into = new Map();
  const centre = (id) => {
    const p = positions.get(id);
    return p ? (horizontal ? p.y + NODE_H / 2 : p.x + NODE_W / 2) : 0;
  };
  for (const rel of resolved.relationships) {
    if (!positions.has(rel.sourceId) || !positions.has(rel.destinationId)) continue;
    if (rel.sourceId === rel.destinationId) continue;
    if (!out.has(rel.sourceId)) out.set(rel.sourceId, []);
    if (!into.has(rel.destinationId)) into.set(rel.destinationId, []);
    out.get(rel.sourceId).push(rel);
    into.get(rel.destinationId).push(rel);
  }
  const offsets = new Map();
  const assign = (groups, otherId, key) => {
    for (const rels of groups.values()) {
      const sorted = [...rels].sort((a, b) => centre(otherId(a)) - centre(otherId(b)));
      sorted.forEach((rel, i) => {
        if (!offsets.has(rel.id)) offsets.set(rel.id, { src: 0.5, dst: 0.5 });
        offsets.get(rel.id)[key] = (i + 1) / (sorted.length + 1);
      });
    }
  };
  assign(out, r => r.destinationId, 'src');
  assign(into, r => r.sourceId, 'dst');
  return offsets;
}

/** SVG path through orthogonal points with rounded bends. */
function roundedPath(points, radius = 8) {
  if (!points.length) return '';
  const fmt = (n) => Math.round(n * 10) / 10;
  if (points.length === 1) return `M ${fmt(points[0].x)} ${fmt(points[0].y)}`;
  let d = `M ${fmt(points[0].x)} ${fmt(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1], cur = points[i], next = points[i + 1];
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) { d += ` L ${fmt(cur.x)} ${fmt(cur.y)}`; continue; }
    const p1 = { x: cur.x - (cur.x - prev.x) / d1 * r, y: cur.y - (cur.y - prev.y) / d1 * r };
    const p2 = { x: cur.x + (next.x - cur.x) / d2 * r, y: cur.y + (next.y - cur.y) / d2 * r };
    d += ` L ${fmt(p1.x)} ${fmt(p1.y)} Q ${fmt(cur.x)} ${fmt(cur.y)} ${fmt(p2.x)} ${fmt(p2.y)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${fmt(last.x)} ${fmt(last.y)}`;
  return d;
}

/** Shorten the final segment so the arrowhead tip lands on the border. */
function trimForArrow(points, trim = 9) {
  if (points.length < 2) return points;
  const pts = points.map(p => ({ ...p }));
  const last = pts[pts.length - 1], prev = pts[pts.length - 2];
  const len = Math.hypot(last.x - prev.x, last.y - prev.y);
  if (len > trim + 2) {
    last.x -= (last.x - prev.x) / len * trim;
    last.y -= (last.y - prev.y) / len * trim;
  }
  return pts;
}

/** Image views have no model elements; render their content instead
 *  of an empty diagram: an embedded <image> for URL/data-URI content,
 *  otherwise the diagram source (PlantUML/Mermaid/Kroki) as text. */
function renderImageSvg(view) {
  const title = view.title || view.key || '';
  const content = String(view.contentLight || view.content ||
    view.imageSource || '');
  const isImageRef = /^(data:image\/|https?:\/\/|\/|\.|[\w-]+\.(png|jpe?g|gif|svg|webp)([?#].*)?$)/i
    .test(content.trim()) && !content.includes('\n');
  const width = 1000;
  let body;
  let height;
  if (isImageRef) {
    height = 700;
    body = `<image href="${esc(content.trim())}" x="24" y="64" ` +
      `width="${width - 48}" height="${height - 88}" preserveAspectRatio="xMidYMid meet"/>`;
  } else if (content.trim()) {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    height = Math.max(200, 88 + lines.length * 18);
    body = lines.map((line, i) =>
      `<text x="24" y="${88 + i * 18}" font-family="monospace" ` +
      `font-size="13" fill="#222" xml:space="preserve">${esc(line) || ' '}</text>`
    ).join('\n');
  } else {
    height = 200;
    body = '<text x="24" y="100" font-size="14" fill="#666">' +
      '(image view bez obsahu)</text>';
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ` +
      `width="${width}" height="${height}" font-family="Segoe UI, Arial, sans-serif">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="24" y="36" font-size="20" font-weight="700" fill="#222">${esc(title)}</text>`,
    view.description
      ? `<text x="24" y="58" font-size="12" fill="#666">${esc(view.description)}</text>` : '',
    body,
    '</svg>',
  ].filter(Boolean).join('\n');
}

async function renderSvg(workspace, view, resolved, manualPositions) {
  if (view && view.type === 'image') return renderImageSvg(view);
  const layout = await layoutView(workspace, resolved, view, manualPositions);
  const { positions, boundaryBox, boxes } = layout;
  const edgeRoutes = layout.edgeRoutes || new Map();
  const direction = view.autoLayout?.direction;
  const offsets = portOffsets(resolved, positions, direction);

  // Resolve every edge to final points + label rectangle first, so the
  // canvas can be cropped to the actual content.
  const edges = [];
  for (const rel of resolved.relationships) {
    const s = positions.get(rel.sourceId), d = positions.get(rel.destinationId);
    if (!s || !d) continue;
    const route = edgeRoutes.get(rel.id);
    let points;
    if (route && !route.viaDummies) {
      points = route.points;
    } else {
      const off = offsets.get(rel.id) || { src: 0.5, dst: 0.5 };
      points = orthogonalRoute(s, d, route ? route.points : null, direction, off.src, off.dst);
    }
    points = trimForArrow(points);
    const metrics = labelMetrics(rel);
    let labelRect = null;
    if (metrics) {
      if (route && route.label) {
        labelRect = { x: route.label.x, y: route.label.y, ...metrics };
      } else {
        // midpoint of the routed path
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
        labelRect = { x: mx - metrics.width / 2, y: my - metrics.height / 2, ...metrics };
      }
    }
    edges.push({ rel, points, labelRect });
  }

  // Crop the canvas to the content (nodes, boundary/boxes, edges,
  // labels). Automatic layouts are shifted so content starts at a fixed
  // margin below the title; manual/deployment coordinates are kept
  // verbatim (saved drag positions must not drift between renders).
  const titleH = view.description ? 72 : 52;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y, w = 0, h = 0) => {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
  };
  for (const e of resolved.elements) {
    const pos = positions.get(e.id);
    if (pos && e.type !== 'Deployment Node') {
      const st = styleFor(workspace, e);
      grow(pos.x, pos.y, st.width, st.height);
    }
  }
  if (boundaryBox) grow(boundaryBox.x, boundaryBox.y, boundaryBox.width, boundaryBox.height);
  for (const box of boxes || []) grow(box.x, box.y, box.width, box.height);
  for (const { points, labelRect } of edges) {
    for (const p of points) grow(p.x, p.y);
    if (labelRect) grow(labelRect.x, labelRect.y, labelRect.width, labelRect.height);
  }
  const hasContent = Number.isFinite(minX);
  const keepCoords = layout.manual || layout.engine === 'deployment';
  const shiftX = hasContent && !keepCoords ? 24 - minX : 0;
  const shiftY = hasContent && !keepCoords ? titleH + 16 - minY : 0;
  const width = hasContent
    ? Math.ceil(Math.max(maxX + shiftX, 24 + String(view.title || view.key).length * 11) + 24)
    : 800;
  const height = hasContent ? Math.ceil(maxY + shiftY + 24) : 500;
  const shift = (p) => ({ x: p.x + shiftX, y: p.y + shiftY });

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
    const b = shift(box);
    parts.push(`<rect x="${b.x}" y="${b.y}" width="${box.width}" height="${box.height}" rx="10" fill="#fbfbfb" stroke="#999" stroke-dasharray="7 5"/>
      <text x="${b.x + 14}" y="${b.y + 26}" class="boundary-label">${esc(box.label)}</text>
      ${box.sub ? `<text x="${b.x + 14}" y="${b.y + 44}" class="rel-tech" text-anchor="start">[Deployment Node: ${esc(box.sub)}]</text>` : ''}`);
  }
  if (boundaryBox) {
    const b = shift(boundaryBox);
    parts.push(`<rect x="${b.x}" y="${b.y}" width="${boundaryBox.width}" height="${boundaryBox.height}" rx="10" fill="none" stroke="#999" stroke-dasharray="7 5"/>
      <text x="${b.x + 14}" y="${b.y + 24}" class="boundary-label">${esc(boundaryBox.label)}</text>`);
  }

  // edges first (under nodes), labels after nodes
  const labelParts = [];
  for (const { rel, points, labelRect } of edges) {
    const st = relationshipStyleFor(workspace, rel);
    const shifted = points.map(shift);
    parts.push(`<path class="edge" data-id="${esc(rel.id)}" data-source="${esc(rel.sourceId)}" data-destination="${esc(rel.destinationId)}" d="${roundedPath(shifted)}" fill="none" stroke="${st.color}" stroke-width="${st.thickness}" opacity="${st.opacity}"${st.dashed || rel.tags?.includes('Containment') ? ' stroke-dasharray="6 4"' : ''} marker-end="url(#arrow)"/>`);
    if (labelRect) {
      const r = { ...labelRect, x: labelRect.x + shiftX, y: labelRect.y + shiftY };
      const cx = r.x + r.width / 2;
      labelParts.push(`<g class="edge-label" data-source="${esc(rel.sourceId)}" data-destination="${esc(rel.destinationId)}"><rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="4" fill="#ffffff" opacity="0.88"/>`);
      r.lines.forEach((line, i) => {
        labelParts.push(`<text x="${cx}" y="${r.y + 15 + i * 14}" class="rel-label" font-size="${st.fontSize}" opacity="${st.opacity}">${esc(line)}</text>`);
      });
      if (rel.technology) {
        labelParts.push(`<text x="${cx}" y="${r.y + r.height - 5}" class="rel-tech">[${esc(rel.technology)}]</text>`);
      }
      labelParts.push('</g>');
    }
  }
  for (const e of resolved.elements) {
    const pos = positions.get(e.id);
    if (pos && e.type !== 'Deployment Node') parts.push(nodeSvg(workspace, e, shift(pos)));
  }
  parts.push(...labelParts);
  parts.push('</svg>');
  return parts.join('\n');
}

module.exports = { layoutView, renderSvg, renderImageSvg, styleFor, relationshipStyleFor, labelMetrics, NODE_W, NODE_H };
