'use strict';
/** ELK (Eclipse Layout Kernel) layered layout + orthogonal routing,
 *  with SVG rendering for a resolved view. The pre-ELK layered layout
 *  in autolayout.js remains only as a fallback if ELK fails. */

const { layeredLayout, assignRanks } = require('./autolayout');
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
/**
 * Sanitise a styled numeric value (V10): non-finite, non-numeric or
 * non-positive values fall back to the default (so width/fontSize/
 * thickness 0 means "default", consistently), oversized values clamp.
 * Without this, style width -100 / rankSeparation "abc" produced
 * invalid SVG (negative sizes, NaN viewBox).
 */
function saneNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}
function normalizeDirection(value) {
  const d = String(value || 'tb').toLowerCase();
  return ['tb', 'bt', 'lr', 'rl'].includes(d) ? d : 'tb';
}
/**
 * Image references allowed into exported SVG (S15): inline raster data
 * URIs and plain relative paths to raster files. Remote URLs,
 * protocol-relative //host, absolute paths (/etc/passwd) and
 * data:image/svg+xml (scriptable) are rejected.
 */
function safeImageRef(value) {
  const ref = String(value || '').trim();
  if (!ref || /[\s"'<>]/.test(ref)) return null;
  if (/^data:image\/(png|jpeg|gif);base64,[A-Za-z0-9+/=]+$/i.test(ref)) return ref;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return null; // any scheme
  if (ref.startsWith('/') || ref.startsWith('\\')) return null;
  if (!/\.(png|jpe?g|gif|webp)([?#].*)?$/i.test(ref)) return null;
  return ref;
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
    if (style.width !== undefined) width = saneNum(style.width, width, 40, 4000);
    if (style.height !== undefined) height = saneNum(style.height, height, 30, 4000);
    if (style.fontSize !== undefined) fontSize = saneNum(style.fontSize, fontSize, 6, 64);
    if (style.border) border = style.border;
    if (style.stroke) stroke = safeColor(style.stroke, stroke);
    if (style.strokeWidth !== undefined) {
      const sw = Number(style.strokeWidth);
      strokeWidth = Number.isFinite(sw) && sw >= 0 ? Math.min(20, sw) : strokeWidth;
    }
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
    if (style.thickness !== undefined) thickness = saneNum(style.thickness, thickness, 0.25, 20);
    if (style.width !== undefined) thickness = saneNum(style.width, thickness, 0.25, 20);
    if (style.style) dashed = /dashed/i.test(style.style);
    if (style.dashed !== undefined) dashed = style.dashed === true || style.dashed === 'true';
    if (style.opacity !== undefined) opacity = clampOpacity(style.opacity, opacity);
    if (style.fontSize !== undefined) fontSize = saneNum(style.fontSize, fontSize, 6, 48);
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
  const tech = rel.technology ? truncateText(rel.technology, 44) : '';
  const width = Math.min(340, Math.max(40,
    ...lines.map(l => l.length * 6.4 + 12),
    tech ? (tech.length + 2) * 6.0 + 12 : 0));
  const height = lines.length * 14 + (tech ? 24 : 8);
  return { lines, technology: tech, width: Math.ceil(width), height };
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
  const direction = ELK_DIRECTIONS[normalizeDirection(auto.direction)];
  // DSL separations are in 300dpi units, default 300 (like upstream).
  // Sanitise first: "abc"/negative used to yield NaN viewBox (V10).
  const sep = (v) => saneNum(v === undefined || v === null ? 300 : v, 300, 1, 5000);
  const rankSep = Math.min(240, Math.max(70, (sep(auto.rankSeparation) / 300) * 120));
  const nodeSep = Math.min(180, Math.max(40, (sep(auto.nodeSeparation) / 300) * 75));
  const edgeSep = Math.min(120, Math.max(8, (sep(auto.edgeSeparation) / 300) * 18));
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

/**
 * ELK's layered algorithm is super-linear in edge density and blocks
 * the Electron main process for tens of seconds on dense graphs
 * (audit K4: complete 60/3540 = 52 s, dense 200/3060 = 30 s, cyclic
 * 835/2505 = 32 s) with no way to cancel it. Above this complexity
 * threshold we skip ELK entirely and use the fast layered/grid
 * fallback below, which finishes in well under a second on the same
 * inputs. A worker thread would not help the CLI and would still burn
 * the same CPU; a bounded fallback is predictable everywhere.
 */
function elkTooComplex(elements, relationships) {
  const n = elements.length, e = relationships.length;
  return n > 400 || e > 1500 || (n >= 50 && e / n > 10);
}

/** Grid layout for very large/wide views: bounded canvas, O(N). */
function gridLayoutView(workspace, resolved, view) {
  const { elements, relationships } = resolved;
  const sizes = new Map(elements.map(e => [e.id, styleFor(workspace, e)]));
  const cellW = Math.max(...elements.map(e => sizes.get(e.id).width), NODE_W) + 90;
  const cellH = Math.max(...elements.map(e => sizes.get(e.id).height), NODE_H) + 70;
  const cols = Math.max(1, Math.ceil(Math.sqrt(elements.length * cellH / cellW)));
  const positions = new Map();
  elements.forEach((e, i) => {
    positions.set(e.id, {
      x: 60 + (i % cols) * cellW,
      y: 60 + Math.floor(i / cols) * cellH,
    });
  });
  const rows = Math.ceil(elements.length / cols);
  return {
    positions, edgeRoutes: new Map(), boundaryBox: null,
    width: 120 + cols * cellW, height: 120 + rows * cellH, engine: 'grid',
  };
}

/** Pre-ELK layered layout: ELK failure + dense-graph fallback (K4). */
function fallbackLayoutView(workspace, resolved, view) {
  const { elements, relationships, boundary } = resolved;
  const sizes = new Map(elements.map(e => {
    const st = styleFor(workspace, e);
    return [e.id, { width: st.width, height: st.height }];
  }));
  let fixedRanks = null;
  if (boundary) {
    const kids = elements.filter(e => e.parentId === boundary.id);
    const kidIds = new Set(kids.map(e => e.id));
    const sendsToKid = new Set(), receivesFromKid = new Set();
    for (const r of relationships) {
      if (kidIds.has(r.destinationId)) sendsToKid.add(r.sourceId);
      if (kidIds.has(r.sourceId)) receivesFromKid.add(r.destinationId);
    }
    fixedRanks = new Map();
    for (const e of elements) {
      if (kidIds.has(e.id)) continue;
      const sends = sendsToKid.has(e.id), receives = receivesFromKid.has(e.id);
      fixedRanks.set(e.id, sends && !receives ? -1 : 99);
    }
    const kidEdges = relationships.filter(r => kidIds.has(r.sourceId) && kidIds.has(r.destinationId));
    const rank = assignRanks(kids.map(k => k.id), kidEdges, null);
    let depth = 0;
    for (const r of rank.values()) depth = Math.max(depth, r);
    for (const [id, r] of fixedRanks) if (r === 99) fixedRanks.set(id, depth + 1);
  }
  const auto = view.autoLayout || {};
  const { positions, edgePaths, width, height } = layeredLayout(
    elements.map(e => e.id),
    relationships.map(r => ({ id: r.id, sourceId: r.sourceId, destinationId: r.destinationId })),
    {
      direction: normalizeDirection(auto.direction),
      rankSeparation: auto.rankSeparation,
      nodeSeparation: auto.nodeSeparation,
      nodeW: NODE_W, nodeH: NODE_H,
      nodeSizes: sizes,
      fixedRanks,
    });
  // A star/wide layer would produce a >24 000px canvas (S29: ELK star
  // 835 -> width 279 363); re-lay as a bounded grid instead.
  if (width > 24000 || height > 24000) return gridLayoutView(workspace, resolved, view);
  let boundaryBox = null;
  if (boundary) {
    const kids = elements.filter(e => e.parentId === boundary.id);
    if (kids.length) {
      const pad = 34;
      const minX = Math.min(...kids.map(k => positions.get(k.id).x));
      const minY = Math.min(...kids.map(k => positions.get(k.id).y));
      const maxX = Math.max(...kids.map(k => positions.get(k.id).x + sizes.get(k.id).width));
      const maxY = Math.max(...kids.map(k => positions.get(k.id).y + sizes.get(k.id).height));
      boundaryBox = {
        x: minX - pad, y: minY - pad - 18,
        width: maxX - minX + pad * 2,
        height: maxY - minY + pad * 2 + 18,
        label: boundary.name,
      };
    }
  }
  const edgeRoutes = new Map();
  for (const [id, points] of edgePaths) edgeRoutes.set(id, { points, label: null, viaDummies: true });
  return { positions, edgeRoutes, boundaryBox, width, height, engine: 'fallback' };
}

/**
 * Deployment normalisation, shared by UI and export (S29): elements
 * whose parent is missing/cyclic become roots instead of vanishing,
 * and a childless deployment node renders as a regular node instead
 * of an empty box. (src/main/folder.js has an older copy for the UI
 * path; applying this twice is idempotent.)
 */
function normalizeDeploymentResolved(resolved) {
  const ids = new Set(resolved.elements.map(e => e.id));
  const parentOf = new Map(resolved.elements.map(e => [e.id, e.parentId]));
  const inCycle = new Set();
  for (const e of resolved.elements) {
    const seen = new Map();
    let cur = e.id;
    while (cur && parentOf.has(cur) && !seen.has(cur)) {
      seen.set(cur, seen.size);
      cur = parentOf.get(cur);
    }
    if (cur && seen.has(cur)) {
      for (const [id, step] of seen) if (step >= seen.get(cur)) inCycle.add(id);
    }
  }
  const hasChild = new Set(resolved.elements
    .filter(e => e.parentId && ids.has(e.parentId) && !inCycle.has(e.id))
    .map(e => e.parentId));
  const elements = resolved.elements.map(e => {
    let out = e;
    if (e.parentId && (!ids.has(e.parentId) || inCycle.has(e.id) || e.parentId === e.id)) {
      out = { ...out, parentId: null };
    }
    if (e.type === 'Deployment Node' && !hasChild.has(e.id)) {
      out = { ...out, type: 'Infrastructure Node' };
    }
    return out;
  });
  const rendered = new Set(elements
    .filter(e => !(e.type === 'Deployment Node' && hasChild.has(e.id)))
    .map(e => e.id));
  const relationships = resolved.relationships.filter(r =>
    rendered.has(r.sourceId) && rendered.has(r.destinationId));
  return { ...resolved, elements, relationships };
}

/**
 * Lay out a resolved view. Deployment views keep the nested-box layout;
 * everything else goes through ELK (async). Manual positions override
 * node positions and invalidate ELK edge routes (edges are then routed
 * orthogonally between the fixed boxes in renderSvg).
 */
async function layoutView(workspace, resolvedInput, view, manualPositions) {
  const resolved = view.type === 'deployment'
    ? normalizeDeploymentResolved(resolvedInput) : resolvedInput;
  const { elements } = resolved;
  if (!elements.length) {
    return { positions: new Map(), edgeRoutes: new Map(), width: 800, height: 500, boundaryBox: null, engine: 'empty', resolved };
  }
  let layout;
  if (view.type === 'deployment') {
    layout = { ...layoutDeployment(workspace, resolved), edgeRoutes: new Map(), engine: 'deployment' };
  } else if (elkTooComplex(elements, resolved.relationships)) {
    layout = fallbackLayoutView(workspace, resolved, view);
  } else {
    try {
      layout = await elkLayoutView(workspace, resolved, view);
    } catch (e) {
      console.error(`ELK layout failed for view '${view.key}', using fallback layout: ${e.message}`);
      layout = fallbackLayoutView(workspace, resolved, view);
    }
  }
  layout.resolved = resolved;
  if (manualPositions && typeof manualPositions === 'object') {
    let moved = false;
    for (const [id, pos] of Object.entries(manualPositions)) {
      // Guard null/non-object entries and clamp wild coordinates
      // (V10: {a:null} threw, {x:-1e9} gave a negative-height canvas).
      if (!pos || typeof pos !== 'object') continue;
      if (layout.positions.has(id) && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        layout.positions.set(id, {
          x: Math.min(24000, Math.max(-2000, pos.x)),
          y: Math.min(24000, Math.max(-2000, pos.y)),
        });
        moved = true;
      }
    }
    if (moved) {
      layout.edgeRoutes = new Map(); // routes no longer match the boxes
      layout.manual = true;
      const sizeOf = (e) => styleFor(workspace, e);
      if (layout.boundaryBox && resolved.boundary) {
        const kids = elements.filter(e => e.parentId === resolved.boundary.id && layout.positions.has(e.id));
        if (kids.length) {
          const pad = 34;
          const minX = Math.min(...kids.map(k => layout.positions.get(k.id).x));
          const minY = Math.min(...kids.map(k => layout.positions.get(k.id).y));
          const maxX = Math.max(...kids.map(k => layout.positions.get(k.id).x + sizeOf(k).width));
          const maxY = Math.max(...kids.map(k => layout.positions.get(k.id).y + sizeOf(k).height));
          layout.boundaryBox = {
            x: minX - pad, y: minY - pad - 18,
            width: maxX - minX + pad * 2,
            height: maxY - minY + pad * 2 + 18,
            label: resolved.boundary.name,
          };
        }
      }
      // A deployment instance dragged outside its box expands the box
      // (and ancestors) instead of escaping it (V10).
      if (layout.boxes && layout.boxes.length) {
        const byId = new Map(elements.map(e => [e.id, e]));
        const ancestorsOf = (e) => {
          const out = []; const seen = new Set();
          let cur = e.parentId;
          while (cur && byId.has(cur) && !seen.has(cur)) {
            seen.add(cur); out.push(cur); cur = byId.get(cur).parentId;
          }
          return out;
        };
        for (const box of layout.boxes) {
          if (!box.id) continue;
          for (const e of elements) {
            const pos = layout.positions.get(e.id);
            if (!pos || !ancestorsOf(e).includes(box.id)) continue;
            const st = sizeOf(e);
            const pad = 24;
            const right = Math.max(box.x + box.width, pos.x + st.width + pad);
            const bottom = Math.max(box.y + box.height, pos.y + st.height + pad);
            box.x = Math.min(box.x, pos.x - pad);
            box.y = Math.min(box.y, pos.y - 56);
            box.width = right - box.x;
            box.height = bottom - box.y;
          }
        }
      }
    }
  }
  return layout;
}

const DEPLOY_ROW_W = 2400; // wrap deployment children into rows (S29)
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
  const sizeOf = (e) => {
    const st = styleFor(workspace, e);
    return { w: st.width, h: st.height };
  };
  // Memoised measure with row wrapping: a flat 901-node deployment used
  // to be one 238 114px-wide row (S29); now rows cap at DEPLOY_ROW_W.
  const measureCache = new Map();
  function measure(node, depth = 0) {
    if (measureCache.has(node.id)) return measureCache.get(node.id);
    const kids = depth > 64 ? [] : (byParent.get(node.id) || []);
    let result;
    if (!kids.length) {
      result = isBox(node) ? { w: NODE_W, h: NODE_H } : sizeOf(node);
    } else {
      const rows = [[]];
      let rowW = 0;
      for (const kid of kids) {
        const m = measure(kid, depth + 1);
        if (rowW > 0 && rowW + m.w + 30 > DEPLOY_ROW_W) { rows.push([]); rowW = 0; }
        rows[rows.length - 1].push({ kid, m });
        rowW += m.w + 30;
      }
      const innerW = Math.max(...rows.map(r =>
        r.reduce((sum, x) => sum + x.m.w + 30, -30)));
      const innerH = rows.reduce((sum, r) =>
        sum + Math.max(...r.map(x => x.m.h)) + 30, -30);
      result = {
        w: Math.max(NODE_W, innerW + 60),
        h: innerH + 110,
        rows,
      };
    }
    measureCache.set(node.id, result);
    return result;
  }
  function place(node, x, y, depth = 0) {
    const m = measure(node, depth);
    if (isBox(node) && m.rows) {
      boxes.push({ id: node.id, x, y, width: m.w, height: m.h, label: node.name, sub: node.technology || '', dashed: true });
      let cy = y + 70;
      for (const row of m.rows) {
        let cx = x + 30;
        for (const { kid, m: km } of row) {
          place(kid, cx, cy, depth + 1);
          cx += km.w + 30;
        }
        cy += Math.max(...row.map(r => r.m.h)) + 30;
      }
    } else if (isBox(node)) {
      // Childless deployment node normally normalised away; keep a
      // visible box if one slips through.
      boxes.push({ id: node.id, x, y, width: m.w, height: m.h, label: node.name, sub: node.technology || '', dashed: true });
      positions.set(node.id, { x, y });
    } else {
      positions.set(node.id, { x, y });
    }
    return m;
  }
  // Roots also wrap into rows.
  let x = 60, y = 110, rowH = 0, maxX = 0;
  for (const root of byParent.get('__root') || []) {
    const m = measure(root);
    if (x > 60 && x + m.w > DEPLOY_ROW_W + 60) { x = 60; y += rowH + 60; rowH = 0; }
    place(root, x, y);
    x += m.w + 60;
    maxX = Math.max(maxX, x);
    rowH = Math.max(rowH, m.h);
  }
  return {
    positions,
    width: Math.max(800, maxX + 40),
    height: y + rowH + 110,
    boundaryBox: null, boxes,
  };
}

/**
 * Word wrap that also hard-splits words longer than the line (S26: a
 * 500-char single-word name used to overflow a 260px node) and marks
 * truncation with an ellipsis instead of silently dropping text.
 */
function wrap(text, maxChars, maxLines = 4) {
  const limit = Math.max(4, Math.floor(maxChars) || 4);
  const words = [];
  for (const w of String(text || '').split(/\s+/).filter(Boolean)) {
    if (w.length <= limit) words.push(w);
    else for (let i = 0; i < w.length; i += limit) words.push(w.slice(i, i + limit));
  }
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > limit && line) { lines.push(line); line = w; }
    else line = (line + ' ' + w).trim();
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = kept[maxLines - 1].slice(0, Math.max(1, limit - 1)) + '…';
    return kept;
  }
  return lines;
}
function truncateText(text, maxChars) {
  const t = String(text || '');
  return t.length > maxChars ? t.slice(0, Math.max(1, maxChars - 1)) + '…' : t;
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

const TERMINOLOGY_KEYS = {
  'Person': 'person', 'Software System': 'softwareSystem',
  'Container': 'container', 'Component': 'component',
  'Deployment Node': 'deploymentNode',
  'Infrastructure Node': 'infrastructureNode',
};
function typeLabelFor(workspace, element) {
  const term = workspace.terminology &&
    workspace.terminology[TERMINOLOGY_KEYS[element.type]];
  const type = term || element.type;
  return element.technology ? `[${type}: ${element.technology}]` : `[${type}]`;
}

/** Shape path for every Structurizr element shape (S27); previously
 *  only Person/Cylinder/Box/RoundedBox were drawn and the rest
 *  silently fell back to RoundedBox. Returns {svg, textTop}. */
function shapeSvg(st, element, x, y, w, h) {
  const cx = x + w / 2, cy = y + h / 2;
  const fill = st.background;
  const stroke = st.stroke || 'rgba(0,0,0,0.2)';
  const dash = st.border && /dashed/i.test(st.border) ? ' stroke-dasharray="6 4"' : '';
  const common = `fill="${fill}" stroke="${stroke}" stroke-width="${st.strokeWidth}"${dash}`;
  const shape = String(st.shape || 'RoundedBox');
  const key = shape.toLowerCase().replace(/[^a-z]/g, '');
  switch (key) {
    case 'person':
      return { textTop: y + 66, svg:
        `<circle cx="${cx}" cy="${y + 24}" r="17" ${common}/>
         <path d="M ${x + 4} ${y + h} L ${x + 4} ${y + 66} Q ${cx} ${y + 40} ${x + w - 4} ${y + 66} L ${x + w - 4} ${y + h} Z" ${common}/>` };
    case 'cylinder':
      return { textTop: y + 38, svg:
        `<path d="M ${x} ${y + 16} A ${w / 2} 16 0 0 1 ${x + w} ${y + 16} L ${x + w} ${y + h - 16} A ${w / 2} 16 0 0 1 ${x} ${y + h - 16} Z" ${common}/>
         <ellipse cx="${cx}" cy="${y + 16}" rx="${w / 2}" ry="16" fill="${fill}" stroke="rgba(0,0,0,0.25)" stroke-width="${st.strokeWidth}"${dash}/>` };
    case 'circle': {
      const r = Math.min(w, h) / 2;
      return { textTop: cy - 8, svg: `<circle cx="${cx}" cy="${cy}" r="${r}" ${common}/>` };
    }
    case 'ellipse':
      return { textTop: cy - 8, svg:
        `<ellipse cx="${cx}" cy="${cy}" rx="${w / 2}" ry="${h / 2}" ${common}/>` };
    case 'hexagon': {
      const inset = Math.min(36, w / 4);
      return { textTop: y + 34, svg:
        `<path d="M ${x + inset} ${y} L ${x + w - inset} ${y} L ${x + w} ${cy} L ${x + w - inset} ${y + h} L ${x + inset} ${y + h} L ${x} ${cy} Z" ${common}/>` };
    }
    case 'diamond':
      return { textTop: cy - 8, svg:
        `<path d="M ${cx} ${y} L ${x + w} ${cy} L ${cx} ${y + h} L ${x} ${cy} Z" ${common}/>` };
    case 'pipe':
      return { textTop: y + 34, svg:
        `<path d="M ${x + 16} ${y} A 16 ${h / 2} 0 0 1 ${x + 16} ${y + h} L ${x + w - 16} ${y + h} A 16 ${h / 2} 0 0 0 ${x + w - 16} ${y} Z" ${common}/>
         <ellipse cx="${x + w - 16}" cy="${cy}" rx="16" ry="${h / 2}" fill="${fill}" stroke="rgba(0,0,0,0.25)" stroke-width="${st.strokeWidth}"${dash}/>` };
    case 'robot':
      return { textTop: y + 52, svg:
        `<rect x="${x}" y="${y + 18}" width="${w}" height="${h - 18}" rx="14" ${common}/>
         <path d="M ${cx} ${y + 18} V ${y + 6}" stroke="${stroke}" stroke-width="${st.strokeWidth}"/>
         <circle cx="${cx}" cy="${y + 5}" r="5" ${common}/>
         <circle cx="${cx - 22}" cy="${y + 36}" r="5" fill="${st.color}"/>
         <circle cx="${cx + 22}" cy="${y + 36}" r="5" fill="${st.color}"/>` };
    case 'folder':
      return { textTop: y + 44, svg:
        `<path d="M ${x} ${y + 14} L ${x + w * 0.42} ${y + 14} L ${x + w * 0.5} ${y + 26} L ${x + w} ${y + 26} L ${x + w} ${y + h} L ${x} ${y + h} Z" ${common}/>` };
    case 'webbrowser':
      return { textTop: y + 52, svg:
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ${common}/>
         <path d="M ${x} ${y + 26} H ${x + w}" stroke="${stroke}" stroke-width="${st.strokeWidth}"/>
         <circle cx="${x + 16}" cy="${y + 13}" r="4" fill="${st.color}"/>
         <circle cx="${x + 32}" cy="${y + 13}" r="4" fill="${st.color}" opacity="0.6"/>
         <circle cx="${x + 48}" cy="${y + 13}" r="4" fill="${st.color}" opacity="0.35"/>` };
    case 'mobiledeviceportrait':
    case 'mobiledevicelandscape': {
      const portrait = key.endsWith('portrait');
      const fw = portrait ? Math.min(w, h * 0.55) : w;
      const fh = portrait ? h : Math.min(h, w * 0.55);
      const fx = x + (w - fw) / 2, fy = y + (h - fh) / 2;
      return { textTop: fy + 40, svg:
        `<rect x="${fx}" y="${fy}" width="${fw}" height="${fh}" rx="16" ${common}/>
         <rect x="${fx + fw / 2 - 18}" y="${fy + 8}" width="36" height="5" rx="2.5" fill="${st.color}" opacity="0.7"/>
         <circle cx="${fx + fw / 2}" cy="${fy + fh - 13}" r="6" fill="none" stroke="${st.color}" stroke-width="1.6"/>` };
    }
    case 'component': {
      const tabW = 26, tabH = 16;
      return { textTop: y + 34, svg:
        `<rect x="${x + 12}" y="${y}" width="${w - 12}" height="${h}" rx="6" ${common}/>
         <rect x="${x}" y="${y + h * 0.28}" width="${tabW}" height="${tabH}" ${common}/>
         <rect x="${x}" y="${y + h * 0.58}" width="${tabW}" height="${tabH}" ${common}/>` };
    }
    case 'box':
      return { textTop: y + 30, svg:
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" ${common}/>` };
    case 'roundedbox':
    default:
      // Unknown shapes draw as RoundedBox but stay identifiable via
      // data-shape on the node group instead of failing silently.
      return { textTop: y + 30, svg:
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" ${common}/>` };
  }
}

function nodeSvg(workspace, element, pos, animSteps) {
  const st = styleFor(workspace, element);
  const { x, y } = pos;
  const w = st.width, h = st.height;
  const typeLabel = truncateText(typeLabelFor(workspace, element),
    Math.max(10, Math.floor((w - 16) / 6.2)));
  const nameChars = Math.max(8, Math.floor((w - 28) / ((st.fontSize + 1) * 0.58)));
  const descChars = Math.max(10, Math.floor((w - 28) / (Math.max(9, st.fontSize - 3) * 0.55)));
  const nameLines = wrap(element.name, nameChars, 3);
  const descLines = st.showDescription ? wrap(element.description, descChars, 3) : [];
  const cx = x + w / 2;
  const shapeKey = String(st.shape || '').toLowerCase();
  const effectiveShape = /cylinder|database/i.test(st.shape) || element.tags.includes('Database')
    ? { ...st, shape: 'Cylinder' } : st;
  const { svg: shape, textTop } = shapeSvg(effectiveShape, element, x, y, w, h);
  let ty = textTop;
  const texts = [];
  // Inline font-size (S28): the stylesheet's .node-name rule used to
  // override the font-size attribute in exported SVG, so exports did
  // not match the UI (which patched sizes in afterwards).
  for (const line of nameLines) {
    texts.push(`<text x="${cx}" y="${ty}" class="node-name" style="font-size:${st.fontSize + 1}px" fill="${st.color}">${esc(line)}</text>`);
    ty += Math.max(19, st.fontSize + 4);
  }
  if (st.metadata) {
    texts.push(`<text x="${cx}" y="${ty + 2}" class="node-type" style="font-size:${Math.round(st.fontSize * 0.72)}px" fill="${st.color}">${esc(typeLabel)}</text>`);
    ty += 22;
  }
  for (const line of descLines) {
    if (ty > y + h - 6) break;
    texts.push(`<text x="${cx}" y="${ty}" class="node-desc" style="font-size:${Math.max(9, st.fontSize - 3)}px" fill="${st.color}">${esc(line)}</text>`);
    ty += 15;
  }
  const iconRef = safeImageRef(st.icon);
  const icon = iconRef
    ? `<image href="${esc(iconRef)}" x="${x + 8}" y="${y + 8}" width="30" height="30" preserveAspectRatio="xMidYMid meet"/>`
    : iconSvg(element, x + 22, y + 22, st.color);
  const badge = animSteps && animSteps.length
    ? `<g class="anim-badge" style="animation-delay:${(animSteps[0] - 1) * 0.8}s"><circle cx="${x + w - 4}" cy="${y + 4}" r="13" fill="#e67e22" stroke="#ffffff" stroke-width="2"/><text x="${x + w - 4}" y="${y + 8}" text-anchor="middle" font-size="11" font-weight="700" fill="#ffffff">${esc(animSteps.join(','))}</text></g>`
    : '';
  return `<g class="node" data-id="${esc(element.id)}" data-x="${x}" data-y="${y}" data-shape="${esc(st.shape)}"${animSteps && animSteps.length ? ` data-animation-steps="${animSteps.join(',')}"` : ''} opacity="${st.opacity}">${shape}${icon}${texts.join('')}${badge}</g>`;
}

/**
 * Orthogonal (Manhattan) routing between fixed boxes (manual layout,
 * deployment views, ELK fallback): every segment horizontal or vertical,
 * starting and ending exactly on the node borders. srcOff/dstOff spread
 * attachment points along the side (0..1) so edges sharing a node do not
 * all pile onto the centre point.
 */
function orthogonalRoute(s, d, routed, direction, srcOff = 0.5, dstOff = 0.5,
    sSize = { width: NODE_W, height: NODE_H }, dSize = { width: NODE_W, height: NODE_H }) {
  // Styled node sizes (S25): routing used to assume NODE_W/H, so edges
  // to a 900x600 node started/ended inside the box.
  const sw = saneNum(sSize && sSize.width, NODE_W, 40, 4000);
  const sh = saneNum(sSize && sSize.height, NODE_H, 30, 4000);
  const dw = saneNum(dSize && dSize.width, NODE_W, 40, 4000);
  const dh = saneNum(dSize && dSize.height, NODE_H, 30, 4000);
  const horizontal = direction === 'lr' || direction === 'rl';
  const sc = { x: s.x + sw / 2, y: s.y + sh / 2 };
  const dc = { x: d.x + dw / 2, y: d.y + dh / 2 };
  if (s === d || (s.x === d.x && s.y === d.y)) {
    return [
      { x: s.x + sw, y: sc.y - 18 },
      { x: s.x + sw + 36, y: sc.y - 18 },
      { x: s.x + sw + 36, y: sc.y + 18 },
      { x: s.x + sw + 8, y: sc.y + 18 },
    ];
  }
  const waypoints = routed && routed.length > 2 ? routed.slice(1, -1) : [];
  const points = [];
  if (horizontal) {
    const forward = dc.x >= sc.x;
    const start = { x: forward ? s.x + sw : s.x, y: s.y + sh * srcOff };
    const end = { x: forward ? d.x - 8 : d.x + dw + 8, y: d.y + dh * dstOff };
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
    const start = { x: s.x + sw * srcOff, y: forward ? s.y + sh : s.y };
    const end = { x: d.x + dw * dstOff, y: forward ? d.y - 8 : d.y + dh + 8 };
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
function portOffsets(resolved, positions, direction, sizes) {
  const horizontal = direction === 'lr' || direction === 'rl';
  const out = new Map(), into = new Map();
  const centre = (id) => {
    const p = positions.get(id);
    const sz = sizes && sizes.get(id);
    const w = sz ? sz.width : NODE_W, h = sz ? sz.height : NODE_H;
    return p ? (horizontal ? p.y + h / 2 : p.x + w / 2) : 0;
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
  const title = truncateText(view.title || view.key || '', 90);
  const content = String(view.contentLight || view.content ||
    view.imageSource || '');
  const trimmed = content.trim();
  const looksLikeRef = trimmed && !trimmed.includes('\n') &&
    (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
     /^(\/\/|\/|\.|[\w./-]+\.(png|jpe?g|gif|svg|webp)([?#].*)?$)/i.test(trimmed));
  const safeRef = looksLikeRef ? safeImageRef(trimmed) : null;
  const width = 1000;
  const descLines = view.description ? wrap(view.description, 120, 3) : [];
  const titleH = 52 + descLines.length * 16;
  let body;
  let height;
  if (safeRef) {
    height = titleH + 640;
    body = `<image href="${esc(safeRef)}" x="24" y="${titleH}" ` +
      `width="${width - 48}" height="616" preserveAspectRatio="xMidYMid meet"/>`;
  } else if (looksLikeRef) {
    // Unsafe source (remote/absolute/scriptable, S15): placeholder,
    // never embed the reference into exported SVG.
    height = titleH + 80;
    body = `<text x="24" y="${titleH + 36}" font-size="14" fill="#666">` +
      '(obrázek není vložen: nepovolený zdroj obrázku)</text>';
  } else if (trimmed) {
    const lines = content.replace(/\r\n/g, '\n').split('\n')
      .map(l => truncateText(l, 130));
    height = Math.max(200, titleH + 24 + lines.length * 18);
    body = lines.map((line, i) =>
      `<text x="24" y="${titleH + 24 + i * 18}" font-family="monospace" ` +
      `font-size="13" fill="#222" xml:space="preserve">${esc(line) || ' '}</text>`
    ).join('\n');
  } else {
    height = 200;
    body = `<text x="24" y="${titleH + 36}" font-size="14" fill="#666">` +
      '(image view bez obsahu)</text>';
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ` +
      `width="${width}" height="${height}" font-family="Segoe UI, Arial, sans-serif">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="24" y="36" font-size="20" font-weight="700" fill="#222">${esc(title)}</text>`,
    ...descLines.map((line, i) =>
      `<text x="24" y="${56 + i * 16}" font-size="12" fill="#666">${esc(line)}</text>`),
    body,
    '</svg>',
  ].filter(Boolean).join('\n');
}

/** Group boxes (S27): one dashed box per group path prefix enclosing
 *  its positioned members, outermost first. */
function groupBoxes(resolved, positions, sizes) {
  const sep = '/';
  const members = new Map(); // groupPath -> [elements]
  for (const e of resolved.elements) {
    if (!e.group || e.type === 'Deployment Node' || !positions.has(e.id)) continue;
    const parts = String(e.group).split(sep).filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join(sep);
      if (!members.has(path)) members.set(path, []);
      members.get(path).push(e);
    }
  }
  const boxes = [];
  for (const [path, els] of members) {
    const depth = path.split(sep).length;
    const pad = 18 + (members.size - depth) * 6;
    const minX = Math.min(...els.map(e => positions.get(e.id).x));
    const minY = Math.min(...els.map(e => positions.get(e.id).y));
    const maxX = Math.max(...els.map(e => positions.get(e.id).x + sizes.get(e.id).width));
    const maxY = Math.max(...els.map(e => positions.get(e.id).y + sizes.get(e.id).height));
    boxes.push({
      x: minX - pad, y: minY - pad - 16,
      width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 + 16,
      label: path.split(sep).pop(), depth,
    });
  }
  return boxes.sort((a, b) => a.depth - b.depth);
}

async function renderSvg(workspace, view, resolvedInput, manualPositions) {
  if (view && view.type === 'image') return renderImageSvg(view);
  const layout = await layoutView(workspace, resolvedInput, view, manualPositions);
  const resolved = layout.resolved || resolvedInput;
  const { positions, boundaryBox, boxes } = layout;
  const edgeRoutes = layout.edgeRoutes || new Map();
  const direction = normalizeDirection(view.autoLayout?.direction);
  const sizes = new Map(resolved.elements.map(e => {
    const st = styleFor(workspace, e);
    return [e.id, { width: st.width, height: st.height }];
  }));
  const offsets = portOffsets(resolved, positions, direction, sizes);
  const groups = view.type === 'deployment' ? [] : groupBoxes(resolved, positions, sizes);

  // Animation steps (S27): static numbered badges + CSS pulse in SVG;
  // there is no step playback UI (documented in README).
  const animByElement = new Map();
  const relById = new Map((workspace.model.relationships || [])
    .map(r => [String(r.id), r]));
  (view.animation || []).forEach((step, i) => {
    const ids = Array.isArray(step) ? step : (step.elements || []);
    for (const id of ids) {
      if (!animByElement.has(id)) animByElement.set(id, []);
      animByElement.get(id).push(i + 1);
    }
    // relationship steps badge both endpoints
    for (const rid of (Array.isArray(step) ? [] : (step.relationships || []))) {
      const rel = relById.get(String(rid));
      if (!rel) continue;
      for (const id of [rel.sourceId, rel.destinationId]) {
        if (!animByElement.has(id)) animByElement.set(id, []);
        if (!animByElement.get(id).includes(i + 1)) {
          animByElement.get(id).push(i + 1);
        }
      }
    }
  });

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
      points = orthogonalRoute(s, d, route ? route.points : null, direction,
        off.src, off.dst, sizes.get(rel.sourceId), sizes.get(rel.destinationId));
    }
    points = trimForArrow(points);
    const metrics = labelMetrics(rel);
    let labelRect = null;
    if (metrics) {
      if (route && route.label) {
        labelRect = { x: route.label.x, y: route.label.y, ...metrics };
      } else {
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

  // Title/description wrap (S26) and count toward the canvas crop.
  const titleLines = wrap(view.title || view.key || '', 90, 2);
  const descLines = view.description ? wrap(view.description, 120, 4) : [];
  const titleH = 40 + titleLines.length * 24 + descLines.length * 16;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y, w = 0, h = 0) => {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
  };
  for (const e of resolved.elements) {
    const pos = positions.get(e.id);
    if (pos && e.type !== 'Deployment Node') {
      const sz = sizes.get(e.id);
      grow(pos.x, pos.y, sz.width, sz.height);
    }
  }
  if (boundaryBox) grow(boundaryBox.x, boundaryBox.y, boundaryBox.width, boundaryBox.height);
  for (const box of boxes || []) grow(box.x, box.y, box.width, box.height);
  for (const box of groups) grow(box.x, box.y, box.width, box.height);
  for (const { points, labelRect } of edges) {
    for (const p of points) grow(p.x, p.y);
    if (labelRect) grow(labelRect.x, labelRect.y, labelRect.width, labelRect.height);
  }
  const hasContent = Number.isFinite(minX);
  const keepCoords = layout.manual || layout.engine === 'deployment';
  // Automatic layouts shift to a fixed margin. Manual/deployment
  // coordinates are kept verbatim unless they would fall outside the
  // canvas (negative/wild drag positions, V10), in which case content
  // shifts just enough to be visible and the canvas stays positive.
  const shiftX = hasContent
    ? (!keepCoords || minX < 0 ? 24 - minX : 0) : 0;
  const shiftY = hasContent
    ? (!keepCoords || minY < 0 ? titleH + 16 - minY : 0) : 0;
  const headerW = Math.max(
    ...titleLines.map(l => 24 + l.length * 11.5),
    ...descLines.map(l => 24 + l.length * 6.4), 0);
  const width = hasContent
    ? Math.ceil(Math.min(30000, Math.max(maxX + shiftX, headerW) + 24))
    : 800;
  const height = hasContent
    ? Math.ceil(Math.min(30000, Math.max(maxY + shiftY, titleH) + 24))
    : 500;
  const shift = (p) => ({ x: p.x + shiftX, y: p.y + shiftY });

  // Branding (S27): safe logo top-right, font name as font-family.
  const branding = workspace.branding || {};
  const logoRef = safeImageRef(branding.logo);
  const fontName = /^[A-Za-z0-9 ,.'-]+$/.test(String(branding.font || ''))
    ? String(branding.font).trim() : '';
  const fontFamily = fontName
    ? `${fontName}, Segoe UI, Arial, sans-serif`
    : 'Segoe UI, Arial, sans-serif';

  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="${esc(fontFamily)}">`);
  parts.push(`<style>
    .node-name{font-size:16px;font-weight:600;text-anchor:middle}
    .node-type{font-size:11px;text-anchor:middle;opacity:.85}
    .node-desc{font-size:12px;text-anchor:middle;opacity:.92}
    .rel-label{font-size:11.5px;text-anchor:middle;fill:#333}
    .rel-tech{font-size:10.5px;text-anchor:middle;fill:#666}
    .view-title{font-size:20px;font-weight:700;fill:#222}
    .boundary-label{font-size:13px;font-weight:600;fill:#444}
    .group-label{font-size:12px;font-weight:600;fill:#555}
    .node{filter:drop-shadow(0 3px 5px rgba(20,35,60,.25))}
    .node.dim,.edge.dim,.edge-label.dim{opacity:.15}
    .node.selected{filter:drop-shadow(0 0 0 #e67e22) drop-shadow(0 4px 10px rgba(230,126,34,.55))}
    .node.connected{filter:drop-shadow(0 4px 9px rgba(17,104,189,.5))}
    .edge.highlight{stroke:#e67e22 !important;stroke-width:3.5 !important}
    @keyframes anim-pulse{0%,100%{opacity:1}50%{opacity:.45}}
    .anim-badge{animation:anim-pulse 2.4s ease-in-out infinite}
  </style>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);
  parts.push(`<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#707070"/></marker></defs>`);
  titleLines.forEach((line, i) => {
    parts.push(`<text x="24" y="${36 + i * 24}" class="view-title">${esc(line)}</text>`);
  });
  descLines.forEach((line, i) => {
    parts.push(`<text x="24" y="${44 + titleLines.length * 24 + i * 16}" class="rel-tech" text-anchor="start">${esc(line)}</text>`);
  });
  if (logoRef) {
    parts.push(`<image class="branding-logo" href="${esc(logoRef)}" x="${Math.max(24, width - 184)}" y="12" width="160" height="48" preserveAspectRatio="xMaxYMid meet"/>`);
  }

  for (const box of groups) {
    const b = shift(box);
    parts.push(`<rect class="group-box" data-group="${esc(box.label)}" x="${b.x}" y="${b.y}" width="${box.width}" height="${box.height}" rx="10" fill="#f7f9fc" stroke="#8aa5c4" stroke-dasharray="3 4"/>
      <text x="${b.x + 12}" y="${b.y + 18}" class="group-label">${esc(box.label)}</text>`);
  }
  for (const box of boxes || []) {
    const b = shift(box);
    const term = workspace.terminology && workspace.terminology.deploymentNode;
    parts.push(`<rect x="${b.x}" y="${b.y}" width="${box.width}" height="${box.height}" rx="10" fill="#fbfbfb" stroke="#999" stroke-dasharray="7 5"/>
      <text x="${b.x + 14}" y="${b.y + 26}" class="boundary-label">${esc(truncateText(box.label, 80))}</text>
      ${box.sub ? `<text x="${b.x + 14}" y="${b.y + 44}" class="rel-tech" text-anchor="start">[${esc(term || 'Deployment Node')}: ${esc(truncateText(box.sub, 80))}]</text>` : ''}`);
  }
  if (boundaryBox) {
    const b = shift(boundaryBox);
    parts.push(`<rect x="${b.x}" y="${b.y}" width="${boundaryBox.width}" height="${boundaryBox.height}" rx="10" fill="none" stroke="#999" stroke-dasharray="7 5"/>
      <text x="${b.x + 14}" y="${b.y + 24}" class="boundary-label">${esc(truncateText(boundaryBox.label, 80))}</text>`);
  }

  // Unique data-id values: a relationship id colliding with an element
  // id (or duplicated ids) gets a #n suffix on later occurrences.
  const usedIds = new Set();
  const uniqueId = (id) => {
    const base = String(id);
    if (!usedIds.has(base)) { usedIds.add(base); return base; }
    let n = 2;
    while (usedIds.has(`${base}#${n}`)) n++;
    const out = `${base}#${n}`;
    usedIds.add(out);
    return out;
  };
  const nodeIds = new Map();
  for (const e of resolved.elements) {
    if (positions.has(e.id) && e.type !== 'Deployment Node') {
      nodeIds.set(e.id, uniqueId(e.id));
    }
  }

  const labelParts = [];
  for (const { rel, points, labelRect } of edges) {
    const st = relationshipStyleFor(workspace, rel);
    const shifted = points.map(shift);
    parts.push(`<path class="edge" data-id="${esc(uniqueId(rel.id))}" data-source="${esc(rel.sourceId)}" data-destination="${esc(rel.destinationId)}" d="${roundedPath(shifted)}" fill="none" stroke="${st.color}" stroke-width="${st.thickness}" opacity="${st.opacity}"${st.dashed || rel.tags?.includes('Containment') ? ' stroke-dasharray="6 4"' : ''} marker-end="url(#arrow)"/>`);
    if (labelRect) {
      const r = { ...labelRect, x: labelRect.x + shiftX, y: labelRect.y + shiftY };
      const cx = r.x + r.width / 2;
      labelParts.push(`<g class="edge-label" data-source="${esc(rel.sourceId)}" data-destination="${esc(rel.destinationId)}"><rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="4" fill="#ffffff" opacity="0.88"/>`);
      r.lines.forEach((line, i) => {
        labelParts.push(`<text x="${cx}" y="${r.y + 15 + i * 14}" class="rel-label" style="font-size:${st.fontSize}px" opacity="${st.opacity}">${esc(line)}</text>`);
      });
      if (r.technology) {
        labelParts.push(`<text x="${cx}" y="${r.y + r.height - 5}" class="rel-tech">[${esc(r.technology)}]</text>`);
      }
      labelParts.push('</g>');
    }
  }
  for (const e of resolved.elements) {
    const pos = positions.get(e.id);
    if (pos && e.type !== 'Deployment Node') {
      let svg = nodeSvg(workspace, e, shift(pos), animByElement.get(e.id));
      const uid = nodeIds.get(e.id);
      if (uid && uid !== String(e.id)) {
        svg = svg.replace(`data-id="${esc(e.id)}"`, `data-id="${esc(uid)}"`);
      }
      parts.push(svg);
    }
  }
  parts.push(...labelParts);
  parts.push('</svg>');
  return parts.join('\n');
}

module.exports = {
  layoutView, renderSvg, renderImageSvg, styleFor, relationshipStyleFor,
  labelMetrics, normalizeDeploymentResolved, safeImageRef, elkTooComplex,
  NODE_W, NODE_H,
};
