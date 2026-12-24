/**
 * Zero-dependency layered DAG layout engine (Sugiyama + orthogonal channel routing).
 *
 * Pure ESM with no Node.js built-in imports so the exact same module runs inside
 * `slicejs-cli` (unit tests, deterministic layout checks) AND gets inlined into
 * the standalone offline `diagram.html` viewer for instant client-side re-layout.
 */

const DEFAULT_OPTIONS = {
  direction: 'TD', // 'TD' (top-down) | 'LR' (left-right)
  layerGap: 78,
  nodeGap: 26,
  dummyGap: 18,
  padding: 48,
  cornerRadius: 8,
  channelTrackGap: 10
};

const NODE_HEIGHT_BY_KIND = {
  route: 44,
  shell: 60,
  component: 56,
  visual: 50,
  service: 52,
  dynamic: 52
};

const MIN_WIDTH_BY_KIND = {
  route: 146,
  shell: 188,
  component: 172,
  visual: 146,
  service: 164,
  dynamic: 176
};

const MAX_NODE_WIDTH = 272;

export function estimateNodeSize(node) {
  const kind = node.kind || 'component';
  const label = String(node.label || node.name || node.id || '');
  const sizeSuffix = node.codeSize > 0
    ? (node.codeSize < 1024 ? ` · ${node.codeSize} B` : ` · ${(node.codeSize / 1024).toFixed(1)} KB`)
    : '';
  const sublabel = `${String(node.sublabel || node.category || '')}${sizeSuffix}`;
  const badgeCount = Array.isArray(node.badges) ? node.badges.length : (node.isShared ? 1 : 0);

  const titleWidth = Math.ceil(label.length * 7.6) + 52;
  const subWidth = sublabel ? Math.ceil(sublabel.length * 6.0) + 34 : 0;
  const badgeBonus = badgeCount > 0 ? Math.min(badgeCount * 24, 56) : 0;

  const minW = MIN_WIDTH_BY_KIND[kind] || 164;
  const width = typeof node.width === 'number'
    ? node.width
    : Math.max(minW, Math.min(MAX_NODE_WIDTH, Math.max(titleWidth + badgeBonus, subWidth)));
  const height = typeof node.height === 'number'
    ? node.height
    : (NODE_HEIGHT_BY_KIND[kind] || 56);

  return { width, height };
}

/**
 * Converts a polyline of points into a crisp SVG path with rounded corners.
 */
export function pointsToRoundedSvgPath(points, radius = 8) {
  if (!points || points.length === 0) return '';
  if (points.length === 1) return `M ${r1(points[0].x)} ${r1(points[0].y)}`;

  // Remove consecutive duplicate / collinear points first.
  const clean = [];
  for (const pt of points) {
    const prev = clean[clean.length - 1];
    if (prev && Math.abs(prev.x - pt.x) < 0.5 && Math.abs(prev.y - pt.y) < 0.5) continue;
    clean.push({ x: pt.x, y: pt.y });
  }
  const simplified = [];
  for (let i = 0; i < clean.length; i++) {
    if (i > 0 && i < clean.length - 1) {
      const a = clean[i - 1];
      const b = clean[i];
      const c = clean[i + 1];
      const collinearX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
      const collinearY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
      if (collinearX || collinearY) continue;
    }
    simplified.push(clean[i]);
  }

  if (simplified.length <= 2 || radius <= 0) {
    return simplified
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${r1(pt.x)} ${r1(pt.y)}`)
      .join(' ');
  }

  const parts = [`M ${r1(simplified[0].x)} ${r1(simplified[0].y)}`];
  for (let i = 1; i < simplified.length - 1; i++) {
    const prev = simplified[i - 1];
    const curr = simplified[i];
    const next = simplified[i + 1];

    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const len1 = Math.hypot(dx1, dy1);

    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len2 = Math.hypot(dx2, dy2);

    const cr = Math.min(radius, len1 * 0.45, len2 * 0.45);
    if (cr < 1) {
      parts.push(`L ${r1(curr.x)} ${r1(curr.y)}`);
      continue;
    }

    const beforeX = curr.x - (dx1 / len1) * cr;
    const beforeY = curr.y - (dy1 / len1) * cr;
    const afterX = curr.x + (dx2 / len2) * cr;
    const afterY = curr.y + (dy2 / len2) * cr;

    parts.push(`L ${r1(beforeX)} ${r1(beforeY)}`);
    parts.push(`Q ${r1(curr.x)} ${r1(curr.y)} ${r1(afterX)} ${r1(afterY)}`);
  }

  const last = simplified[simplified.length - 1];
  parts.push(`L ${r1(last.x)} ${r1(last.y)}`);
  return parts.join(' ');
}

function r1(n) {
  return Math.round(n * 10) / 10;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Greedy interval track packer: assigns non-overlapping track indices to
 * horizontal/vertical bus segments spanning [start, end].
 */
function assignTracks(segments) {
  const ordered = [...segments].sort((a, b) => (a.min - b.min) || (a.max - b.max) || a.id.localeCompare(b.id));
  const tracks = []; // each track holds end coordinate of last placed segment
  const result = new Map();
  const margin = 12;

  for (const seg of ordered) {
    let assigned = -1;
    for (let t = 0; t < tracks.length; t++) {
      if (tracks[t] + margin <= seg.min) {
        assigned = t;
        tracks[t] = seg.max;
        break;
      }
    }
    if (assigned === -1) {
      assigned = tracks.length;
      tracks.push(seg.max);
    }
    result.set(seg.id, assigned);
  }

  return { trackMap: result, trackCount: Math.max(1, tracks.length) };
}

/**
 * Computes layered orthogonal layout for a directed component graph.
 *
 * @param {{ nodes: Array<object>, edges: Array<object> }} graph
 * @param {object} [userOptions]
 */
export function computeLayout(graph, userOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
  const isLR = opts.direction === 'LR';
  const inputNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const inputEdges = Array.isArray(graph?.edges) ? graph.edges : [];

  if (inputNodes.length === 0) {
    return {
      width: opts.padding * 2,
      height: opts.padding * 2,
      direction: opts.direction,
      nodes: [],
      edges: [],
      groups: [],
      rankCount: 0
    };
  }

  // 1. Normalize nodes & deterministic ordering
  const kindPriority = { route: 0, shell: 1, component: 2, visual: 3, service: 4, dynamic: 5 };
  const nodeMap = new Map();
  for (const raw of inputNodes) {
    const size = estimateNodeSize(raw);
    nodeMap.set(raw.id, {
      ...raw,
      width: size.width,
      height: size.height,
      isDummy: false,
      rank: 0,
      order: 0,
      x: 0,
      y: 0
    });
  }

  // Deduplicate edges and drop dangling references
  const validEdges = [];
  const selfLoops = [];
  const seenEdgeKey = new Set();
  for (let i = 0; i < inputEdges.length; i++) {
    const e = inputEdges[i];
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    const edgeId = e.id || `${e.from}->${e.to}:${e.kind || 'build'}:${e.label || ''}`;
    if (seenEdgeKey.has(edgeId)) continue;
    seenEdgeKey.add(edgeId);

    if (e.from === e.to) {
      selfLoops.push({ ...e, id: edgeId, isSelfLoop: true, isCycle: true });
    } else {
      validEdges.push({ ...e, id: edgeId, isSelfLoop: false, isBackEdge: false });
    }
  }

  // Build adjacency for Phase 1 DFS cycle detection
  const rawOut = new Map();
  const rawInCount = new Map();
  for (const id of nodeMap.keys()) {
    rawOut.set(id, []);
    rawInCount.set(id, 0);
  }
  for (const e of validEdges) {
    rawOut.get(e.from).push(e);
    rawInCount.set(e.to, (rawInCount.get(e.to) || 0) + 1);
  }
  for (const list of rawOut.values()) {
    list.sort((a, b) => a.to.localeCompare(b.to) || a.id.localeCompare(b.id));
  }

  const sortedNodeIds = [...nodeMap.keys()].sort((a, b) => {
    const na = nodeMap.get(a);
    const nb = nodeMap.get(b);
    const inDiff = (rawInCount.get(a) === 0 ? 0 : 1) - (rawInCount.get(b) === 0 ? 0 : 1);
    if (inDiff !== 0) return inDiff;
    const kindDiff = (kindPriority[na.kind] ?? 9) - (kindPriority[nb.kind] ?? 9);
    if (kindDiff !== 0) return kindDiff;
    return a.localeCompare(b);
  });

  // Phase 1: Cycle breaking via 3-color DFS
  const color = new Map(); // 0 white, 1 gray, 2 black
  for (const id of sortedNodeIds) color.set(id, 0);

  const dfs = (u) => {
    color.set(u, 1);
    for (const edge of rawOut.get(u)) {
      const state = color.get(edge.to);
      if (state === 1) {
        edge.isBackEdge = true;
        edge.isCycle = true;
      } else if (state === 0) {
        dfs(edge.to);
      }
    }
    color.set(u, 2);
  };
  for (const id of sortedNodeIds) {
    if (color.get(id) === 0) dfs(id);
  }

  // Working DAG edges (back-edges excluded from layering so cycles render as return arcs)
  const dagEdges = validEdges.filter((e) => !e.isBackEdge);
  const backEdges = validEdges.filter((e) => e.isBackEdge);

  const dagOut = new Map();
  const dagIn = new Map();
  for (const id of sortedNodeIds) {
    dagOut.set(id, []);
    dagIn.set(id, []);
  }
  for (const e of dagEdges) {
    dagOut.get(e.from).push(e.to);
    dagIn.get(e.to).push(e.from);
  }

  // Phase 2: Longest-path layering (Kahn topological sort)
  const inDeg = new Map();
  const queue = [];
  for (const id of sortedNodeIds) {
    const deg = dagIn.get(id).length;
    inDeg.set(id, deg);
    if (deg === 0) queue.push(id);
  }

  const topo = [];
  while (queue.length > 0) {
    const u = queue.shift();
    topo.push(u);
    for (const v of dagOut.get(u)) {
      const nextDeg = inDeg.get(v) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }
  // Safety net if any node wasn't visited
  for (const id of sortedNodeIds) {
    if (!topo.includes(id)) topo.push(id);
  }

  for (const u of topo) {
    const node = nodeMap.get(u);
    const parents = dagIn.get(u);
    if (parents.length === 0) {
      node.rank = 0;
    } else {
      let maxParent = 0;
      for (const p of parents) {
        maxParent = Math.max(maxParent, nodeMap.get(p).rank);
      }
      node.rank = maxParent + 1;
    }
  }

  // Tighten non-route root nodes closer to their children to minimize long edges
  for (let i = topo.length - 1; i >= 0; i--) {
    const u = topo[i];
    const node = nodeMap.get(u);
    if (node.kind === 'route') continue;
    const parents = dagIn.get(u);
    const children = dagOut.get(u);
    if (parents.length === 0 && children.length > 0) {
      let minChildRank = Infinity;
      for (const c of children) {
        minChildRank = Math.min(minChildRank, nodeMap.get(c).rank);
      }
      if (Number.isFinite(minChildRank) && minChildRank > 1) {
        node.rank = minChildRank - 1;
      }
    }
  }

  // Normalize ranks to start at 0
  let minRank = Infinity;
  let maxRank = 0;
  for (const node of nodeMap.values()) {
    if (node.rank < minRank) minRank = node.rank;
    if (node.rank > maxRank) maxRank = node.rank;
  }
  if (minRank > 0 && Number.isFinite(minRank)) {
    for (const node of nodeMap.values()) node.rank -= minRank;
    maxRank -= minRank;
  }

  // Phase 3: Insert dummy waypoints for long edges (span > 1)
  const layoutNodes = new Map(nodeMap);
  const segEdges = []; // { from, to, origEdge }
  const edgeChains = new Map(); // origEdge.id -> [nodeId, ..., nodeId]

  for (const e of dagEdges) {
    const u = nodeMap.get(e.from);
    const v = nodeMap.get(e.to);
    const span = v.rank - u.rank;
    if (span <= 1) {
      segEdges.push({ from: e.from, to: e.to, origEdge: e });
      edgeChains.set(e.id, [e.from, e.to]);
    } else {
      const chain = [e.from];
      let prevId = e.from;
      for (let r = u.rank + 1; r < v.rank; r++) {
        const dummyId = `__dummy__${e.id}__r${r}`;
        layoutNodes.set(dummyId, {
          id: dummyId,
          isDummy: true,
          kind: 'dummy',
          width: 10,
          height: 10,
          rank: r,
          order: 0,
          x: 0,
          y: 0,
          origEdgeId: e.id
        });
        segEdges.push({ from: prevId, to: dummyId, origEdge: e });
        chain.push(dummyId);
        prevId = dummyId;
      }
      segEdges.push({ from: prevId, to: e.to, origEdge: e });
      chain.push(e.to);
      edgeChains.set(e.id, chain);
    }
  }

  // Build layers & segment adjacency
  const layers = Array.from({ length: maxRank + 1 }, () => []);
  for (const node of layoutNodes.values()) {
    layers[node.rank].push(node);
  }
  for (const layer of layers) {
    layer.sort((a, b) => {
      if (a.isDummy !== b.isDummy) return a.isDummy ? 1 : -1;
      const kd = (kindPriority[a.kind] ?? 9) - (kindPriority[b.kind] ?? 9);
      if (kd !== 0) return kd;
      return a.id.localeCompare(b.id);
    });
    layer.forEach((n, idx) => { n.order = idx; });
  }

  const segOut = new Map();
  const segIn = new Map();
  for (const id of layoutNodes.keys()) {
    segOut.set(id, []);
    segIn.set(id, []);
  }
  for (const s of segEdges) {
    segOut.get(s.from).push(s.to);
    segIn.get(s.to).push(s.from);
  }

  // Phase 4: Crossing minimization (6 alternating barycenter sweeps + adjacent swap)
  const countCrossingsBetween = (upperLayer, lowerLayer) => {
    const edgesBetween = [];
    for (const u of upperLayer) {
      for (const vId of segOut.get(u.id)) {
        const v = layoutNodes.get(vId);
        if (v && v.rank === u.rank + 1) {
          edgesBetween.push([u.order, v.order]);
        }
      }
    }
    let crossings = 0;
    for (let i = 0; i < edgesBetween.length; i++) {
      const [u1, v1] = edgesBetween[i];
      for (let j = i + 1; j < edgesBetween.length; j++) {
        const [u2, v2] = edgesBetween[j];
        if ((u1 < u2 && v1 > v2) || (u1 > u2 && v1 < v2)) crossings++;
      }
    }
    return crossings;
  };

  const reorderLayerByNeighbors = (layerIdx, neighborMap) => {
    const layer = layers[layerIdx];
    if (layer.length <= 1) return;
    const weights = new Map();
    for (const node of layer) {
      const neighbors = neighborMap.get(node.id) || [];
      if (neighbors.length === 0) {
        weights.set(node.id, node.order);
      } else {
        const avg = neighbors.reduce((sum, nid) => sum + (layoutNodes.get(nid)?.order ?? 0), 0) / neighbors.length;
        weights.set(node.id, avg);
      }
    }
    layer.sort((a, b) => {
      const diff = weights.get(a.id) - weights.get(b.id);
      if (Math.abs(diff) > 1e-6) return diff;
      return a.order - b.order;
    });
    layer.forEach((n, idx) => { n.order = idx; });
  };

  const refineAdjacentSwaps = (layerIdx) => {
    const layer = layers[layerIdx];
    if (layer.length <= 1 || layer.length > 40) return;
    let improved = true;
    let guard = 0;
    while (improved && guard < 4) {
      improved = false;
      guard++;
      for (let i = 0; i < layer.length - 1; i++) {
        const before =
          (layerIdx > 0 ? countCrossingsBetween(layers[layerIdx - 1], layer) : 0) +
          (layerIdx < layers.length - 1 ? countCrossingsBetween(layer, layers[layerIdx + 1]) : 0);

        // Swap i and i+1
        const tmp = layer[i];
        layer[i] = layer[i + 1];
        layer[i + 1] = tmp;
        layer[i].order = i;
        layer[i + 1].order = i + 1;

        const after =
          (layerIdx > 0 ? countCrossingsBetween(layers[layerIdx - 1], layer) : 0) +
          (layerIdx < layers.length - 1 ? countCrossingsBetween(layer, layers[layerIdx + 1]) : 0);

        if (after < before) {
          improved = true;
        } else {
          // Revert swap
          layer[i + 1] = layer[i];
          layer[i] = tmp;
          layer[i].order = i;
          layer[i + 1].order = i + 1;
        }
      }
    }
  };

  for (let sweep = 0; sweep < 6; sweep++) {
    if (sweep % 2 === 0) {
      for (let r = 1; r < layers.length; r++) {
        reorderLayerByNeighbors(r, segIn);
        refineAdjacentSwaps(r);
      }
    } else {
      for (let r = layers.length - 2; r >= 0; r--) {
        reorderLayerByNeighbors(r, segOut);
        refineAdjacentSwaps(r);
      }
    }
  }

  // Phase 5: Coordinate assignment in canonical (primary=rank, secondary=along-layer) space
  // In TD: primary = Y, secondary = X. In LR: primary = X, secondary = Y.
  const primarySize = (n) => (isLR ? n.width : n.height);
  const secondarySize = (n) => (isLR ? n.height : n.width);

  // Initial packed secondary coordinates per layer
  for (const layer of layers) {
    let cursor = 0;
    for (let i = 0; i < layer.length; i++) {
      const node = layer[i];
      const sz = secondarySize(node);
      node._sec = cursor + sz / 2;
      const nextGap = (node.isDummy || layer[i + 1]?.isDummy) ? opts.dummyGap : opts.nodeGap;
      cursor += sz + nextGap;
    }
  }

  // Median-aligned relaxation with strict non-overlap compaction
  const compactLayer = (layer, desiredMap) => {
    // Forward pass (enforce min spacing left-to-right)
    for (let i = 0; i < layer.length; i++) {
      const node = layer[i];
      let target = desiredMap.has(node.id) ? desiredMap.get(node.id) : node._sec;
      if (i > 0) {
        const prev = layer[i - 1];
        const gap = (prev.isDummy || node.isDummy) ? opts.dummyGap : opts.nodeGap;
        const minCenter = prev._sec + secondarySize(prev) / 2 + gap + secondarySize(node) / 2;
        if (target < minCenter) target = minCenter;
      }
      node._sec = target;
    }
    // Backward pass (pull right-pushed clusters softly back toward desired without overlapping)
    for (let i = layer.length - 2; i >= 0; i--) {
      const node = layer[i];
      const next = layer[i + 1];
      const gap = (node.isDummy || next.isDummy) ? opts.dummyGap : opts.nodeGap;
      const maxCenter = next._sec - secondarySize(next) / 2 - gap - secondarySize(node) / 2;
      if (desiredMap.has(node.id)) {
        const desired = desiredMap.get(node.id);
        if (desired > node._sec && desired <= maxCenter) {
          node._sec = desired;
        }
      }
      if (node._sec > maxCenter) node._sec = maxCenter;
    }
  };

  for (let pass = 0; pass < 4; pass++) {
    // Top-down alignment toward parents
    for (let r = 1; r < layers.length; r++) {
      const desired = new Map();
      for (const node of layers[r]) {
        const parents = segIn.get(node.id) || [];
        const vals = parents.map((pid) => layoutNodes.get(pid)?._sec).filter((v) => typeof v === 'number');
        const med = median(vals);
        if (med !== null) desired.set(node.id, med);
      }
      compactLayer(layers[r], desired);
    }
    // Bottom-up alignment toward children
    for (let r = layers.length - 2; r >= 0; r--) {
      const desired = new Map();
      for (const node of layers[r]) {
        const children = segOut.get(node.id) || [];
        const vals = children.map((cid) => layoutNodes.get(cid)?._sec).filter((v) => typeof v === 'number');
        const med = median(vals);
        if (med !== null) desired.set(node.id, med);
      }
      compactLayer(layers[r], desired);
    }
  }

  // Center layers relative to the widest span if a layer has no connections to pull it
  let minSecAll = Infinity;
  let maxSecAll = -Infinity;
  for (const node of layoutNodes.values()) {
    const half = secondarySize(node) / 2;
    minSecAll = Math.min(minSecAll, node._sec - half);
    maxSecAll = Math.max(maxSecAll, node._sec + half);
  }
  const secShift = opts.padding - minSecAll;
  for (const node of layoutNodes.values()) {
    node._sec += secShift;
  }

  // Pre-compute track counts per inter-layer gap so layer spacing adapts cleanly to busy channels
  const gapTrackCounts = new Array(Math.max(0, layers.length - 1)).fill(1);
  const gapTrackAssignments = new Array(Math.max(0, layers.length - 1)).fill(null);
  for (let r = 0; r < layers.length - 1; r++) {
    const segs = [];
    for (let i = 0; i < segEdges.length; i++) {
      const s = segEdges[i];
      const u = layoutNodes.get(s.from);
      const v = layoutNodes.get(s.to);
      if (u.rank === r && v.rank === r + 1) {
        const min = Math.min(u._sec, v._sec);
        const max = Math.max(u._sec, v._sec);
        segs.push({ id: `${r}:${i}`, min, max, segIndex: i });
      }
    }
    const { trackMap, trackCount } = assignTracks(segs);
    gapTrackCounts[r] = trackCount;
    gapTrackAssignments[r] = trackMap;
  }

  // Compute primary coordinate for each rank
  const rankThickness = layers.map((layer) =>
    layer.reduce((max, n) => Math.max(max, primarySize(n)), 12)
  );
  const rankPrimaryStart = [];
  let pCursor = opts.padding;
  for (let r = 0; r < layers.length; r++) {
    rankPrimaryStart.push(pCursor);
    const tracks = gapTrackCounts[r] || 1;
    const dynamicGap = Math.max(opts.layerGap, 34 + tracks * opts.channelTrackGap);
    pCursor += rankThickness[r] + (r < layers.length - 1 ? dynamicGap : 0);
  }

  // Project canonical coordinates to (x, y)
  for (const node of layoutNodes.values()) {
    const pStart = rankPrimaryStart[node.rank];
    const pCenter = pStart + rankThickness[node.rank] / 2;
    const pPos = pCenter - primarySize(node) / 2;
    const sPos = node._sec - secondarySize(node) / 2;
    if (isLR) {
      node.x = r1(pPos);
      node.y = r1(sPos);
    } else {
      node.x = r1(sPos);
      node.y = r1(pPos);
    }
  }

  // Phase 6: Port distribution on node borders + orthogonal channel routing
  const outPortIndex = new Map(); // edgeId -> { index, total }
  const inPortIndex = new Map();

  const outByNode = new Map();
  const inByNode = new Map();
  for (const s of segEdges) {
    if (!outByNode.has(s.from)) outByNode.set(s.from, []);
    outByNode.get(s.from).push(s);
    if (!inByNode.has(s.to)) inByNode.set(s.to, []);
    inByNode.get(s.to).push(s);
  }

  for (const [nodeId, list] of outByNode) {
    list.sort((a, b) => (layoutNodes.get(a.to)._sec - layoutNodes.get(b.to)._sec) || a.origEdge.id.localeCompare(b.origEdge.id));
    list.forEach((s, idx) => outPortIndex.set(`${s.from}->${s.to}:${s.origEdge.id}`, { index: idx, total: list.length }));
  }
  for (const [nodeId, list] of inByNode) {
    list.sort((a, b) => (layoutNodes.get(a.from)._sec - layoutNodes.get(b.from)._sec) || a.origEdge.id.localeCompare(b.origEdge.id));
    list.forEach((s, idx) => inPortIndex.set(`${s.from}->${s.to}:${s.origEdge.id}`, { index: idx, total: list.length }));
  }

  const getPortCoord = (node, side, portInfo) => {
    if (node.isDummy) {
      return { x: node.x + node.width / 2, y: node.y + node.height / 2 };
    }
    const { index = 0, total = 1 } = portInfo || {};
    const frac = total <= 1 ? 0.5 : 0.18 + (0.64 * index) / (total - 1);
    if (isLR) {
      const y = node.y + node.height * frac;
      const x = side === 'out' ? node.x + node.width : node.x;
      return { x: r1(x), y: r1(y) };
    }
    const x = node.x + node.width * frac;
    const y = side === 'out' ? node.y + node.height : node.y;
    return { x: r1(x), y: r1(y) };
  };

  // Map segEdge key -> index for channel lookup
  const segIndexMap = new Map();
  segEdges.forEach((s, i) => segIndexMap.set(`${s.from}->${s.to}:${s.origEdge.id}`, i));

  const routedEdges = [];
  for (const e of dagEdges) {
    const chain = edgeChains.get(e.id) || [e.from, e.to];
    const points = [];

    for (let c = 0; c < chain.length - 1; c++) {
      const u = layoutNodes.get(chain[c]);
      const v = layoutNodes.get(chain[c + 1]);
      const segKey = `${u.id}->${v.id}:${e.id}`;
      const startPt = getPortCoord(u, 'out', outPortIndex.get(segKey));
      const endPt = getPortCoord(v, 'in', inPortIndex.get(segKey));

      if (c === 0) points.push(startPt);

      const r = u.rank;
      const segIdx = segIndexMap.get(segKey);
      const trackMap = gapTrackAssignments[r];
      const track = trackMap?.get(`${r}:${segIdx}`) ?? 0;
      const trackCount = gapTrackCounts[r] || 1;

      const gapStart = rankPrimaryStart[r] + rankThickness[r];
      const gapEnd = rankPrimaryStart[r + 1];
      const gapSpan = Math.max(24, gapEnd - gapStart);
      const usableSpan = Math.max(10, gapSpan - 24);
      const trackOffset = trackCount <= 1
        ? gapSpan / 2
        : 12 + (usableSpan * track) / (trackCount - 1);
      const channelCoord = r1(gapStart + trackOffset);

      if (isLR) {
        if (Math.abs(startPt.y - endPt.y) > 1.5) {
          points.push({ x: channelCoord, y: startPt.y });
          points.push({ x: channelCoord, y: endPt.y });
        }
      } else {
        if (Math.abs(startPt.x - endPt.x) > 1.5) {
          points.push({ x: startPt.x, y: channelCoord });
          points.push({ x: endPt.x, y: channelCoord });
        }
      }
      points.push(endPt);
    }

    const midIdx = Math.floor(points.length / 2);
    const labelPt = points.length >= 2
      ? {
          x: r1((points[Math.max(0, midIdx - 1)].x + points[midIdx].x) / 2),
          y: r1((points[Math.max(0, midIdx - 1)].y + points[midIdx].y) / 2)
        }
      : points[0] || { x: 0, y: 0 };

    routedEdges.push({
      ...e,
      points,
      svgPath: pointsToRoundedSvgPath(points, opts.cornerRadius),
      labelPos: labelPt
    });
  }

  // Compute real-node bounding extents before placing outer cycle arcs
  let maxX = opts.padding;
  let maxY = opts.padding;
  const realNodes = [];
  for (const node of layoutNodes.values()) {
    if (node.isDummy) continue;
    realNodes.push(node);
    maxX = Math.max(maxX, node.x + node.width);
    maxY = Math.max(maxY, node.y + node.height);
  }

  // Route cycle back-edges via clean outer return rails
  backEdges.forEach((e, idx) => {
    const u = nodeMap.get(e.from);
    const v = nodeMap.get(e.to);
    const railOffset = 28 + idx * 18;
    let points;
    if (isLR) {
      const start = { x: r1(u.x + u.width / 2), y: r1(u.y) };
      const end = { x: r1(v.x + v.width / 2), y: r1(v.y) };
      const topRail = r1(Math.min(u.y, v.y) - railOffset);
      points = [
        start,
        { x: start.x, y: topRail },
        { x: end.x, y: topRail },
        end
      ];
    } else {
      const start = { x: r1(u.x + u.width), y: r1(u.y + u.height / 2) };
      const end = { x: r1(v.x + v.width), y: r1(v.y + v.height / 2) };
      const rightRail = r1(Math.max(u.x + u.width, v.x + v.width) + railOffset);
      points = [
        start,
        { x: rightRail, y: start.y },
        { x: rightRail, y: end.y },
        end
      ];
      maxX = Math.max(maxX, rightRail);
    }
    routedEdges.push({
      ...e,
      isCycle: true,
      points,
      svgPath: pointsToRoundedSvgPath(points, opts.cornerRadius),
      labelPos: {
        x: r1((points[1].x + points[2].x) / 2),
        y: r1((points[1].y + points[2].y) / 2)
      }
    });
  });

  // Route self-loops cleanly on the right edge of the node
  for (const e of selfLoops) {
    const u = nodeMap.get(e.from);
    const loopW = 28;
    const points = [
      { x: r1(u.x + u.width), y: r1(u.y + u.height * 0.3) },
      { x: r1(u.x + u.width + loopW), y: r1(u.y + u.height * 0.3) },
      { x: r1(u.x + u.width + loopW), y: r1(u.y + u.height * 0.72) },
      { x: r1(u.x + u.width), y: r1(u.y + u.height * 0.72) }
    ];
    maxX = Math.max(maxX, u.x + u.width + loopW);
    routedEdges.push({
      ...e,
      isCycle: true,
      points,
      svgPath: pointsToRoundedSvgPath(points, opts.cornerRadius),
      labelPos: { x: r1(u.x + u.width + loopW + 6), y: r1(u.y + u.height * 0.5) }
    });
  }

  // Phase 7: Optional compound group hulls (e.g. MultiRoute lazy sub-view groups)
  const groupBuckets = new Map();
  for (const node of realNodes) {
    if (!node.groupId) continue;
    if (!groupBuckets.has(node.groupId)) {
      groupBuckets.set(node.groupId, {
        id: node.groupId,
        label: node.groupLabel || node.groupId,
        kind: node.groupKind || 'group',
        nodes: []
      });
    }
    groupBuckets.get(node.groupId).nodes.push(node);
  }

  const groups = [];
  for (const bucket of groupBuckets.values()) {
    if (bucket.nodes.length < 2) continue;
    let gx1 = Infinity, gy1 = Infinity, gx2 = -Infinity, gy2 = -Infinity;
    for (const n of bucket.nodes) {
      gx1 = Math.min(gx1, n.x);
      gy1 = Math.min(gy1, n.y);
      gx2 = Math.max(gx2, n.x + n.width);
      gy2 = Math.max(gy2, n.y + n.height);
    }
    const padX = 16;
    const padTop = 30;
    const padBottom = 14;
    groups.push({
      id: bucket.id,
      label: bucket.label,
      kind: bucket.kind,
      x: r1(gx1 - padX),
      y: r1(gy1 - padTop),
      width: r1((gx2 - gx1) + padX * 2),
      height: r1((gy2 - gy1) + padTop + padBottom)
    });
    maxX = Math.max(maxX, gx2 + padX);
    maxY = Math.max(maxY, gy2 + padBottom);
  }

  // Shift entire canvas if any top rail went negative
  let minCanvasX = Infinity;
  let minCanvasY = Infinity;
  for (const n of realNodes) {
    minCanvasX = Math.min(minCanvasX, n.x);
    minCanvasY = Math.min(minCanvasY, n.y);
  }
  for (const g of groups) {
    minCanvasX = Math.min(minCanvasX, g.x);
    minCanvasY = Math.min(minCanvasY, g.y);
  }
  for (const e of routedEdges) {
    for (const pt of e.points) {
      minCanvasX = Math.min(minCanvasX, pt.x);
      minCanvasY = Math.min(minCanvasY, pt.y);
    }
  }

  const shiftX = minCanvasX < opts.padding ? r1(opts.padding - minCanvasX) : 0;
  const shiftY = minCanvasY < opts.padding ? r1(opts.padding - minCanvasY) : 0;
  if (shiftX !== 0 || shiftY !== 0) {
    for (const n of realNodes) {
      n.x = r1(n.x + shiftX);
      n.y = r1(n.y + shiftY);
    }
    for (const g of groups) {
      g.x = r1(g.x + shiftX);
      g.y = r1(g.y + shiftY);
    }
    for (const e of routedEdges) {
      e.points = e.points.map((pt) => ({ x: r1(pt.x + shiftX), y: r1(pt.y + shiftY) }));
      e.svgPath = pointsToRoundedSvgPath(e.points, opts.cornerRadius);
      e.labelPos = { x: r1(e.labelPos.x + shiftX), y: r1(e.labelPos.y + shiftY) };
    }
    maxX += shiftX;
    maxY += shiftY;
  }

  return {
    width: r1(maxX + opts.padding),
    height: r1(maxY + opts.padding),
    direction: opts.direction,
    nodes: realNodes.map(({ _sec, isDummy, ...rest }) => rest),
    edges: routedEdges,
    groups,
    rankCount: layers.length
  };
}
