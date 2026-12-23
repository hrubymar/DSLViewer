'use strict';
/**
 * Automatic layout imitating structurizr-autolayout.
 *
 * Upstream does not lay out diagrams itself: DOTExporter writes a Graphviz
 * DOT file (compound=true, splines=polyline, rankdir from autoLayout,
 * ranksep/nodesep defaulting to 300 at 300dpi, clusters with margin=25 for
 * boundaries/groups/deployment nodes, fixed-size nodes from element styles,
 * lhead/ltail compound edges for deployment nodes), runs the external
 * Graphviz `dot -Tsvg`, and reads element positions and edge vertices back
 * from the SVG.
 *
 * Without a Graphviz binary we reproduce the same layered (Sugiyama/dot)
 * algorithm in JS: cycle breaking, longest-path rank assignment, dummy
 * nodes for long edges, barycenter crossing minimisation sweeps, and
 * coordinate assignment honouring rank/node separation. Edge routes follow
 * the dummy-node chain as polylines, like splines=polyline vertices.
 */

function breakCycles(nodes, edges) {
  const adjacency = new Map(nodes.map(n => [n, []]));
  for (const e of edges) adjacency.get(e.sourceId)?.push(e);
  const state = new Map(); // 1 = in stack, 2 = done
  const reversed = new Set();
  const visit = (id) => {
    state.set(id, 1);
    for (const e of adjacency.get(id) || []) {
      if (state.get(e.destinationId) === 1) reversed.add(e);
      else if (!state.has(e.destinationId)) visit(e.destinationId);
    }
    state.set(id, 2);
  };
  for (const n of nodes) if (!state.has(n)) visit(n);
  return edges.map(e => reversed.has(e)
    ? { ...e, sourceId: e.destinationId, destinationId: e.sourceId, reversed: true }
    : e);
}

function assignRanks(nodes, edges, fixedRanks) {
  const rank = new Map(nodes.map(n => [n, fixedRanks?.get(n) ?? 0]));
  const fixed = new Set(fixedRanks ? [...fixedRanks.keys()] : []);
  for (let iter = 0; iter < nodes.length + 2; iter++) {
    let changed = false;
    for (const e of edges) {
      if (fixed.has(e.destinationId)) continue;
      const want = rank.get(e.sourceId) + 1;
      if (want > rank.get(e.destinationId) && want <= nodes.length) {
        rank.set(e.destinationId, want);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return rank;
}

/**
 * Lay out nodes/edges. Returns { positions: Map(id->{x,y} top-left),
 * edgePaths: Map(edgeId->[points centre-to-centre]), width, height }.
 * options: { direction, rankSeparation, nodeSeparation, nodeW, nodeH,
 *            fixedRanks: Map(id->rank) for boundary containment }
 */
function layeredLayout(nodeIds, rawEdges, options = {}) {
  const direction = (options.direction || 'tb').toLowerCase();
  const horizontal = direction === 'lr' || direction === 'rl';
  const nodeW = options.nodeW || 260;
  const nodeH = options.nodeH || 130;
  // upstream separations are in 300dpi units, default 300; scale to our px
  const rankGap = Math.max(30, ((options.rankSeparation ?? 300) / 300) * 120);
  const nodeGap = Math.max(24, ((options.nodeSeparation ?? 300) / 300) * 80);
  const margin = 60;

  const ids = new Set(nodeIds);
  const edges = breakCycles(nodeIds,
    rawEdges.filter(e => ids.has(e.sourceId) && ids.has(e.destinationId) &&
      e.sourceId !== e.destinationId));
  const rank = assignRanks(nodeIds, edges, options.fixedRanks);
  // Compact very deep layouts (long dependency chains): merge adjacent
  // ranks with no direct edge between them until the diagram is closer
  // to square. Without this a 60-deep chain is one tall column with
  // huge sweeping edges, which is unreadable even though dot does it too.
  {
    const maxRanks = Math.max(12, Math.ceil(Math.sqrt(nodeIds.length) * 1.6));
    const edgePairs = new Set(edges.map(e => `${e.sourceId}->${e.destinationId}`));
    let guard = 0;
    while (guard++ < 500) {
      const ranks = [...new Set(rank.values())].sort((a, b) => a - b);
      if (ranks.length <= maxRanks) break;
      const byRank = new Map(ranks.map(r => [r, nodeIds.filter(id => rank.get(id) === r)]));
      let best = null;
      for (let i = 0; i + 1 < ranks.length; i++) {
        const a = byRank.get(ranks[i]), b = byRank.get(ranks[i + 1]);
        let links = 0;
        for (const x of a) for (const y of b) if (edgePairs.has(`${x}->${y}`)) links++;
        const score = links * 100 + a.length + b.length;
        if (!best || score < best.score) best = { from: ranks[i + 1], to: ranks[i], score };
      }
      if (!best) break;
      for (const id of nodeIds) if (rank.get(id) === best.from) rank.set(id, best.to);
      // renumber ranks densely, preserving order
      const sorted = [...new Set(rank.values())].sort((a, b) => a - b);
      const remap = new Map(sorted.map((r, i) => [r, i]));
      for (const id of nodeIds) rank.set(id, remap.get(rank.get(id)));
    }
  }
  const minRank = Math.min(0, ...rank.values());
  if (minRank < 0) for (const [id, r] of rank) rank.set(id, r - minRank);
  const maxRank = Math.max(0, ...rank.values());

  // dummy nodes for edges spanning more than one rank
  let dummySeq = 0;
  const layers = Array.from({ length: maxRank + 1 }, () => []);
  const order = new Map();
  for (const id of nodeIds) {
    order.set(id, layers[rank.get(id)].length);
    layers[rank.get(id)].push(id);
  }
  const chains = new Map(); // edgeId -> [source, dummy..., destination]
  const layerEdges = []; // {from, to} between adjacent layers (incl. dummies)
  for (const e of edges) {
    if (rank.get(e.destinationId) <= rank.get(e.sourceId)) {
      chains.set(e.id, [e.sourceId, e.destinationId]);
      continue;
    }
    const chain = [e.sourceId];
    let prev = e.sourceId;
    for (let r = rank.get(e.sourceId) + 1; r < rank.get(e.destinationId); r++) {
      const dummy = `__dummy_${dummySeq++}`;
      order.set(dummy, layers[r].length);
      layers[r].push(dummy);
      chain.push(dummy);
      layerEdges.push({ from: prev, to: dummy });
      prev = dummy;
    }
    chain.push(e.destinationId);
    layerEdges.push({ from: prev, to: e.destinationId });
    chains.set(e.id, e.reversed ? [...chain].reverse() : chain);
  }

  // barycenter crossing minimisation (dot uses median + transpose; the
  // barycenter heuristic with alternating sweeps is the classic stand-in)
  const neighbours = new Map();
  for (const { from, to } of layerEdges) {
    if (!neighbours.has(from)) neighbours.set(from, []);
    if (!neighbours.has(to)) neighbours.set(to, []);
    neighbours.get(from).push(to);
    neighbours.get(to).push(from);
  }
  const barycenter = (id) => {
    const ns = neighbours.get(id) || [];
    if (!ns.length) return order.get(id);
    return ns.reduce((sum, n) => sum + order.get(n), 0) / ns.length;
  };
  const rankOfNode = new Map();
  layers.forEach((layer, r) => layer.forEach(id => rankOfNode.set(id, r)));
  const countCrossings = () => {
    // group edges by layer pair, count inversions of target order
    const byLayer = new Map();
    for (const e of layerEdges) {
      const r = rankOfNode.get(e.from);
      if (!byLayer.has(r)) byLayer.set(r, []);
      byLayer.get(r).push(e);
    }
    let crossings = 0;
    for (const group of byLayer.values()) {
      const sorted = [...group].sort((a, b) =>
        order.get(a.from) - order.get(b.from) || order.get(a.to) - order.get(b.to));
      const targets = sorted.map(e => order.get(e.to));
      // merge-sort inversion count
      const tmp = new Array(targets.length);
      const count = (lo, hi) => {
        if (hi - lo < 2) return 0;
        const mid = (lo + hi) >> 1;
        let inv = count(lo, mid) + count(mid, hi);
        let i = lo, j = mid, k = lo;
        while (i < mid && j < hi) {
          if (targets[i] <= targets[j]) tmp[k++] = targets[i++];
          else { tmp[k++] = targets[j++]; inv += mid - i; }
        }
        while (i < mid) tmp[k++] = targets[i++];
        while (j < hi) tmp[k++] = targets[j++];
        for (let x = lo; x < hi; x++) targets[x] = tmp[x];
        return inv;
      };
      crossings += count(0, targets.length);
    }
    return crossings;
  };
  let bestCrossings = countCrossings();
  let bestLayers = layers.map(l => [...l]);
  for (let sweep = 0; sweep < 24; sweep++) {
    const down = sweep % 2 === 0;
    const range = down
      ? layers.map((_, i) => i).slice(1)
      : layers.map((_, i) => i).reverse().slice(1);
    let changed = false;
    for (const r of range) {
      const before = layers[r].join(',');
      layers[r] = layers[r]
        .map(id => ({ id, key: barycenter(id), ord: order.get(id) }))
        .sort((a, b) => a.key - b.key || a.ord - b.ord)
        .map(x => x.id);
      layers[r].forEach((id, i) => order.set(id, i));
      if (layers[r].join(',') !== before) changed = true;
    }
    const crossings = countCrossings();
    if (crossings < bestCrossings) {
      bestCrossings = crossings;
      bestLayers = layers.map(l => [...l]);
    }
    if (!changed || bestCrossings === 0) break;
  }
  for (let r = 0; r < layers.length; r++) {
    layers[r] = bestLayers[r];
    layers[r].forEach((id, i) => order.set(id, i));
  }

  // coordinate assignment: centre each layer, then pull nodes towards the
  // barycentre of their neighbours while keeping node separation
  const crossStep = (horizontal ? nodeH : nodeW) + nodeGap;
  const mainStep = (horizontal ? nodeW : nodeH) + rankGap;
  // dummy nodes (edge waypoints) need only a narrow slot, not a full
  // node width -- otherwise long edges blow up the whole diagram
  const slotOf = (id) => id.startsWith('__dummy_') ? 28 : crossStep;
  const layerWidth = (layer) => layer.reduce((sum, id) => sum + slotOf(id), 0);
  const crossSize = Math.max(1, ...layers.map(layerWidth));
  const cross = new Map();
  layers.forEach((layer) => {
    let cursor = (crossSize - layerWidth(layer)) / 2;
    for (const id of layer) {
      cross.set(id, cursor + slotOf(id) / 2);
      cursor += slotOf(id);
    }
  });
  const separation = (a, b) => (slotOf(a) + slotOf(b)) / 2;
  for (let iter = 0; iter < 12; iter++) {
    for (const layer of layers) {
      for (const id of layer) {
        const ns = neighbours.get(id) || [];
        if (!ns.length) continue;
        const target = ns.reduce((s, n) => s + cross.get(n), 0) / ns.length;
        cross.set(id, cross.get(id) + (target - cross.get(id)) * 0.5);
      }
      // enforce separation in layer order
      const sorted = [...layer].sort((a, b) => order.get(a) - order.get(b));
      for (let i = 1; i < sorted.length; i++) {
        const min = cross.get(sorted[i - 1]) + separation(sorted[i - 1], sorted[i]);
        if (cross.get(sorted[i]) < min) cross.set(sorted[i], min);
      }
      for (let i = sorted.length - 2; i >= 0; i--) {
        const max = cross.get(sorted[i + 1]) - separation(sorted[i], sorted[i + 1]);
        if (cross.get(sorted[i]) > max) cross.set(sorted[i], max);
      }
      // recentre the layer so separation enforcement cannot drift the
      // whole diagram sideways iteration after iteration
      const mean = sorted.reduce((sum, id) => sum + cross.get(id), 0) / sorted.length;
      const shift = crossSize / 2 - mean;
      for (const id of sorted) cross.set(id, cross.get(id) + shift);
    }
  }
  // final pass: cross coordinates must respect the crossing-minimised
  // order — reassign the layer's coordinate values in order sequence
  for (const layer of layers) {
    const sorted = [...layer].sort((a, b) => order.get(a) - order.get(b));
    const values = sorted.map(id => cross.get(id)).sort((a, b) => a - b);
    sorted.forEach((id, i) => cross.set(id, values[i]));
    for (let i = 1; i < sorted.length; i++) {
      const min = cross.get(sorted[i - 1]) + separation(sorted[i - 1], sorted[i]);
      if (cross.get(sorted[i]) < min) cross.set(sorted[i], min);
    }
  }
  const minCross = Math.min(...cross.values()) - crossStep / 2;
  if (minCross < 0) for (const [id, v] of cross) cross.set(id, v - minCross);
  const usedCross = Math.max(...cross.values()) + crossStep / 2;

  const positions = new Map();
  const centres = new Map();
  layers.forEach((layer, r) => {
    const mainIndex = (direction === 'bt' || direction === 'rl') ? maxRank - r : r;
    const main = margin + 40 + mainIndex * mainStep;
    for (const id of layer) {
      const c = margin + cross.get(id);
      const centre = horizontal
        ? { x: main + nodeW / 2, y: c }
        : { x: c, y: main + nodeH / 2 };
      centres.set(id, centre);
      if (!id.startsWith('__dummy_')) {
        positions.set(id, { x: centre.x - nodeW / 2, y: centre.y - nodeH / 2 });
      }
    }
  });

  const edgePaths = new Map();
  for (const [edgeId, chain] of chains) {
    edgePaths.set(edgeId, chain.map(id => centres.get(id)).filter(Boolean));
  }
  const mainSize = margin * 2 + 40 + (maxRank + 1) * mainStep;
  const crossTotal = margin * 2 + Math.max(crossSize, usedCross);
  return {
    positions,
    edgePaths,
    width: horizontal ? mainSize : crossTotal,
    height: horizontal ? crossTotal : mainSize,
  };
}

module.exports = { layeredLayout, breakCycles, assignRanks };
