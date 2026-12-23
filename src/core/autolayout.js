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
  // Iterative DFS: a recursive walk overflows the stack on long chains
  // (audit S4: a 5 000-node chain never finished).
  for (const root of nodes) {
    if (state.has(root)) continue;
    const stack = [{ id: root, next: 0 }];
    state.set(root, 1);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const out = adjacency.get(frame.id) || [];
      if (frame.next >= out.length) { state.set(frame.id, 2); stack.pop(); continue; }
      const e = out[frame.next++];
      if (state.get(e.destinationId) === 1) reversed.add(e);
      else if (!state.has(e.destinationId)) {
        state.set(e.destinationId, 1);
        stack.push({ id: e.destinationId, next: 0 });
      }
    }
  }
  return edges.map(e => reversed.has(e)
    ? { ...e, sourceId: e.destinationId, destinationId: e.sourceId, reversed: true }
    : e);
}

function assignRanks(nodes, edges, fixedRanks) {
  // Longest-path ranks via Kahn topological order: O(N+E). The previous
  // relaxation loop was O(N*E) and dominated dense/chain layouts (S4).
  const rank = new Map(nodes.map(n => [n, fixedRanks?.get(n) ?? 0]));
  const fixed = new Set(fixedRanks ? [...fixedRanks.keys()] : []);
  const outgoing = new Map(nodes.map(n => [n, []]));
  const indegree = new Map(nodes.map(n => [n, 0]));
  for (const e of edges) {
    if (!outgoing.has(e.sourceId) || !indegree.has(e.destinationId)) continue;
    outgoing.get(e.sourceId).push(e.destinationId);
    indegree.set(e.destinationId, indegree.get(e.destinationId) + 1);
  }
  const queue = nodes.filter(n => indegree.get(n) === 0);
  let head = 0, processed = 0;
  while (head < queue.length) {
    const id = queue[head++]; processed++;
    for (const dst of outgoing.get(id)) {
      if (!fixed.has(dst)) {
        const want = rank.get(id) + 1;
        if (want > rank.get(dst) && want <= nodes.length) rank.set(dst, want);
      }
      indegree.set(dst, indegree.get(dst) - 1);
      if (indegree.get(dst) === 0) queue.push(dst);
    }
  }
  if (processed < nodes.length) {
    // Residual cycle (should not happen after breakCycles): bounded
    // relaxation so ranks still terminate instead of looping forever.
    for (let iter = 0; iter < nodes.length + 2; iter++) {
      let changed = false;
      for (const e of edges) {
        if (fixed.has(e.destinationId) || !rank.has(e.sourceId)) continue;
        const want = rank.get(e.sourceId) + 1;
        if (want > rank.get(e.destinationId) && want <= nodes.length) {
          rank.set(e.destinationId, want); changed = true;
        }
      }
      if (!changed) break;
    }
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
  const rawDirection = String(options.direction || 'tb').toLowerCase();
  const direction = ['tb', 'bt', 'lr', 'rl'].includes(rawDirection) ? rawDirection : 'tb';
  const horizontal = direction === 'lr' || direction === 'rl';
  const sane = (v, fallback, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const nodeW = sane(options.nodeW, 260, 40, 4000);
  const nodeH = sane(options.nodeH, 130, 30, 4000);
  // Per-node styled sizes (S25): slot/main extents honour them instead of
  // assuming every node is nodeW x nodeH.
  const sizeOf = (id) => {
    const sz = options.nodeSizes && options.nodeSizes.get(id);
    return sz ? { w: sane(sz.width, nodeW, 40, 4000), h: sane(sz.height, nodeH, 30, 4000) }
      : { w: nodeW, h: nodeH };
  };
  // upstream separations are in 300dpi units, default 300; scale to our px.
  // Non-numeric/negative separations fall back to the default (V10).
  const sep = (v) => sane(v === undefined || v === null ? 300 : v, 300, 1, 5000);
  const rankGap = Math.max(30, (sep(options.rankSeparation) / 300) * 120);
  const nodeGap = Math.max(24, (sep(options.nodeSeparation) / 300) * 80);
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
    // Bucket ranks proportionally in O(N): the previous pairwise merge
    // search was quadratic in the number of ranks (S4 chain case).
    const maxRanks = Math.max(12, Math.ceil(Math.sqrt(nodeIds.length) * 1.6));
    const unique = [...new Set(rank.values())].sort((a, b) => a - b);
    if (unique.length > maxRanks) {
      const indexOf = new Map(unique.map((r, i) => [r, i]));
      for (const id of nodeIds) {
        const i = indexOf.get(rank.get(id));
        rank.set(id, Math.min(maxRanks - 1,
          Math.floor(i * maxRanks / unique.length)));
      }
    }
  }
  let minRank = 0, maxRankSeen = 0;
  for (const r of rank.values()) { minRank = Math.min(minRank, r); maxRankSeen = Math.max(maxRankSeen, r); }
  if (minRank < 0) for (const [id, r] of rank) rank.set(id, r - minRank);
  const maxRank = Math.max(0, maxRankSeen - (minRank < 0 ? minRank : 0));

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
  const maxSweeps = layerEdges.length > 20000 ? 6
    : layerEdges.length > 5000 ? 12 : 24;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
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
  // dummy nodes (edge waypoints) need only a narrow slot, not a full
  // node width -- otherwise long edges blow up the whole diagram
  const slotOf = (id) => id.startsWith('__dummy_') ? 28
    : (horizontal ? sizeOf(id).h : sizeOf(id).w) + nodeGap;
  const layerWidth = (layer) => layer.reduce((sum, id) => sum + slotOf(id), 0);
  const crossSize = Math.max(1, ...layers.map(layerWidth), 1);
  const cross = new Map();
  layers.forEach((layer) => {
    let cursor = (crossSize - layerWidth(layer)) / 2;
    for (const id of layer) {
      cross.set(id, cursor + slotOf(id) / 2);
      cursor += slotOf(id);
    }
  });
  const separation = (a, b) => (slotOf(a) + slotOf(b)) / 2;
  for (let iter = 0; iter < (layerEdges.length > 20000 ? 4 : 12); iter++) {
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
  let minCrossVal = Infinity, maxCrossVal = -Infinity;
  for (const v of cross.values()) {
    minCrossVal = Math.min(minCrossVal, v); maxCrossVal = Math.max(maxCrossVal, v);
  }
  const minCross = minCrossVal - crossStep / 2;
  if (minCross < 0) for (const [id, v] of cross) cross.set(id, v - minCross);
  const usedCross = maxCrossVal - (minCross < 0 ? minCross : 0) + crossStep / 2;

  const positions = new Map();
  const centres = new Map();
  // Each rank's main-axis extent is its largest node (+ rank gap), so a
  // 900x600 styled node does not overlap the next rank (S25).
  const layerMain = layers.map(layer => Math.max(1,
    ...layer.filter(id => !id.startsWith('__dummy_'))
      .map(id => horizontal ? sizeOf(id).w : sizeOf(id).h),
    horizontal ? nodeW : nodeH));
  const mainStarts = [];
  {
    let cursor = margin + 40;
    for (let r = 0; r < layers.length; r++) {
      mainStarts.push(cursor);
      cursor += layerMain[r] + rankGap;
    }
  }
  const mainTotal = layers.length
    ? mainStarts[layers.length - 1] + layerMain[layers.length - 1] : margin + 40;
  layers.forEach((layer, r) => {
    const mainStart = (direction === 'bt' || direction === 'rl')
      ? mainTotal - (mainStarts[r] - (margin + 40)) - layerMain[r]
      : mainStarts[r];
    for (const id of layer) {
      const c = margin + cross.get(id);
      const sz = sizeOf(id);
      const centre = horizontal
        ? { x: mainStart + sz.w / 2, y: c }
        : { x: c, y: mainStart + sz.h / 2 };
      centres.set(id, centre);
      if (!id.startsWith('__dummy_')) {
        positions.set(id, { x: centre.x - sz.w / 2, y: centre.y - sz.h / 2 });
      }
    }
  });

  const edgePaths = new Map();
  for (const [edgeId, chain] of chains) {
    edgePaths.set(edgeId, chain.map(id => centres.get(id)).filter(Boolean));
  }
  const mainSize = mainTotal + margin;
  const crossTotal = margin * 2 + Math.max(crossSize, usedCross);
  return {
    positions,
    edgePaths,
    width: horizontal ? mainSize : crossTotal,
    height: horizontal ? crossTotal : mainSize,
  };
}

module.exports = { layeredLayout, breakCycles, assignRanks };
