/**
 * Zero-dependency layered DAG layout engine (Sugiyama + orthogonal channel routing
 * + weakly-connected component 2D shelf packing + dense-layer sub-row folding).
 *
 * Pure ESM with no Node.js built-in imports so the exact same module runs inside
 * `slicejs-cli` (unit tests, deterministic layout checks) AND gets inlined into
 * the standalone offline `diagram.html` viewer for instant client-side re-layout.
 */

const DEFAULT_OPTIONS = {
  direction: 'TD', // 'TD' (top-down) | 'LR' (left-right)
  layerGap: 76,
  nodeGap: 26,
  dummyGap: 10,
  padding: 48,
  cornerRadius: 8,
  channelTrackGap: 10,
  maxNodesPerLayer: 'auto', // 'auto' | number (0 or Infinity disables folding)
  subRowGap: 36,
  foldedColGap: 34,
  componentGap: 56
};

const NODE_HEIGHT_BY_KIND = {
  route: 44,
  shell: 60,
  component: 56,
  visual: 50,
  service: 52,
  dynamic: 52,
  event: 42,
  emitter: 54,
  listener: 54,
  both: 54
};

const MIN_WIDTH_BY_KIND = {
  route: 146,
  shell: 188,
  component: 172,
  visual: 146,
  service: 164,
  dynamic: 176,
  event: 152,
  emitter: 168,
  listener: 168,
  both: 168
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
  const tracks = [];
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
 * Splits a graph into weakly connected components (ignoring edge direction)
 * so isolated routes / disconnected islands never stretch the main diagram horizontally.
 */
function splitWeaklyConnectedComponents(nodes, edges) {
  const adj = new Map();
  const nodeById = new Map();
  const groupMembers = new Map();
  for (const n of nodes) {
    adj.set(n.id, new Set());
    nodeById.set(n.id, n);
    if (n.groupId) {
      if (!groupMembers.has(n.groupId)) groupMembers.set(n.groupId, []);
      groupMembers.get(n.groupId).push(n.id);
    }
  }
  for (const e of edges) {
    if (!adj.has(e.from) || !adj.has(e.to)) continue;
    adj.get(e.from).add(e.to);
    adj.get(e.to).add(e.from);
  }
  // Keep members of the same compound group together in one component
  for (const members of groupMembers.values()) {
    for (let i = 1; i < members.length; i++) {
      adj.get(members[0]).add(members[i]);
      adj.get(members[i]).add(members[0]);
    }
  }

  const visited = new Set();
  const components = [];

  for (const n of nodes) {
    if (visited.has(n.id)) continue;
    const compNodeIds = new Set();
    const queue = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const curr = queue.shift();
      compNodeIds.add(curr);
      for (const next of adj.get(curr) || []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const compNodes = [...compNodeIds].map((id) => nodeById.get(id)).sort((a, b) => a.id.localeCompare(b.id));
    const compEdges = edges.filter((e) => compNodeIds.has(e.from) && compNodeIds.has(e.to));
    components.push({ nodes: compNodes, edges: compEdges });
  }

  return components;
}

/**
 * Translates an entire laid-out block by (dx, dy).
 */
function translateBlock(block, dx, dy, cornerRadius) {
  if (dx === 0 && dy === 0) return block;
  return {
    ...block,
    nodes: block.nodes.map((n) => ({ ...n, x: r1(n.x + dx), y: r1(n.y + dy) })),
    groups: (block.groups || []).map((g) => ({ ...g, x: r1(g.x + dx), y: r1(g.y + dy) })),
    edges: block.edges.map((e) => {
      const pts = (e.points || []).map((pt) => ({ x: r1(pt.x + dx), y: r1(pt.y + dy) }));
      return {
        ...e,
        points: pts,
        svgPath: pointsToRoundedSvgPath(pts, cornerRadius),
        labelPos: e.labelPos ? { x: r1(e.labelPos.x + dx), y: r1(e.labelPos.y + dy) } : e.labelPos
      };
    })
  };
}

/**
 * Arranges isolated singleton nodes (degree 0) into a tidy compact 2D grid block.
 */
function layoutSingletonGrid(singletonNodes, opts) {
  const sized = singletonNodes
    .map((raw) => {
      const sz = estimateNodeSize(raw);
      return { ...raw, width: sz.width, height: sz.height };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const cols = Math.min(6, Math.max(1, Math.ceil(Math.sqrt(sized.length * 1.5))));
  const rows = Math.ceil(sized.length / cols);
  const colWidths = new Array(cols).fill(0);
  const rowHeights = new Array(rows).fill(0);

  sized.forEach((n, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    colWidths[c] = Math.max(colWidths[c], n.width);
    rowHeights[r] = Math.max(rowHeights[r], n.height);
  });

  const colX = [];
  let cx = 0;
  for (let c = 0; c < cols; c++) {
    colX.push(cx);
    cx += colWidths[c] + opts.nodeGap;
  }
  const rowY = [];
  let ry = 0;
  for (let r = 0; r < rows; r++) {
    rowY.push(ry);
    ry += rowHeights[r] + opts.nodeGap;
  }

  const placed = sized.map((n, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    return {
      ...n,
      rank: 0,
      order: i,
      x: r1(colX[c] + (colWidths[c] - n.width) / 2),
      y: r1(rowY[r] + (rowHeights[r] - n.height) / 2)
    };
  });

  return {
    width: r1(Math.max(0, cx - opts.nodeGap)),
    height: r1(Math.max(0, ry - opts.nodeGap)),
    nodes: placed,
    edges: [],
    groups: [],
    rankCount: 1
  };
}

/**
 * Resolves the maximum nodes per band before folding a wide Sugiyama layer into
 * aligned sub-rows. Keeps diagrams at a clean, legible aspect ratio (~1.2:1–2.0:1).
 */
function resolveMaxNodesPerLayer(realNodeCount, opts) {
  if (opts.maxNodesPerLayer === 0 || opts.maxNodesPerLayer === Infinity || opts.maxNodesPerLayer === false) {
    return Infinity;
  }
  if (typeof opts.maxNodesPerLayer === 'number' && opts.maxNodesPerLayer > 0) {
    return opts.maxNodesPerLayer;
  }
  // Auto: small views stay unfolded; medium/large graphs cap per-row width cleanly.
  if (realNodeCount <= 8) return 8;
  const factor = opts.direction === 'LR' ? 1.05 : 1.15;
  return Math.max(4, Math.min(6, Math.ceil(Math.sqrt(realNodeCount * factor))));
}

/**
 * Computes layered orthogonal layout for a single connected component.
 * Returns tightly-bounded coordinates starting at (0, 0) (outer padding added by caller).
 */
function computeSingleComponentLayout(inputNodes, inputEdges, opts) {
  const isLR = opts.direction === 'LR';
  const kindPriority = {
    route: 0, shell: 1, emitter: 1, component: 2, event: 2,
    visual: 3, listener: 3, both: 3, service: 4, dynamic: 5
  };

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
  const color = new Map();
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
  const segEdges = [];
  const edgeChains = new Map();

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
          width: 4,
          height: 4,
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

  const layers = Array.from({ length: maxRank + 1 }, () => []);
  for (const node of layoutNodes.values()) {
    layers[node.rank].push(node);
  }
  for (const layer of layers) {
    layer.sort((a, b) => {
      if (a.isDummy !== b.isDummy) return a.isDummy ? 1 : -1;
      if (a.groupKind === 'category' || b.groupKind === 'category') {
        const gd = String(a.groupId || '').localeCompare(String(b.groupId || ''));
        if (gd !== 0) return gd;
      }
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
    const hasCatGroups = layer.some((n) => !n.isDummy && n.groupKind === 'category');
    if (hasCatGroups) {
      // Keep members of the same category group contiguous while ordering groups by mean barycenter
      const groupAvg = new Map();
      const groupCounts = new Map();
      for (const node of layer) {
        const gKey = node.isDummy ? '__dummy__' : (node.groupId || '__none__');
        groupAvg.set(gKey, (groupAvg.get(gKey) || 0) + weights.get(node.id));
        groupCounts.set(gKey, (groupCounts.get(gKey) || 0) + 1);
      }
      for (const [k, sum] of groupAvg) groupAvg.set(k, sum / groupCounts.get(k));
      layer.sort((a, b) => {
        if (a.isDummy !== b.isDummy) return a.isDummy ? 1 : -1;
        const ga = a.isDummy ? '__dummy__' : (a.groupId || '__none__');
        const gb = b.isDummy ? '__dummy__' : (b.groupId || '__none__');
        if (ga !== gb) {
          const gDiff = (groupAvg.get(ga) ?? 0) - (groupAvg.get(gb) ?? 0);
          if (Math.abs(gDiff) > 1e-6) return gDiff;
          return ga.localeCompare(gb);
        }
        const diff = weights.get(a.id) - weights.get(b.id);
        if (Math.abs(diff) > 1e-6) return diff;
        return a.order - b.order;
      });
    } else {
      layer.sort((a, b) => {
        const diff = weights.get(a.id) - weights.get(b.id);
        if (Math.abs(diff) > 1e-6) return diff;
        return a.order - b.order;
      });
    }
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

  // Phase 5: Coordinate assignment with dense-layer aligned-column sub-row folding
  // In TD: primary = Y, secondary = X. In LR: primary = X, secondary = Y.
  const primarySize = (n) => (isLR ? n.width : n.height);
  const secondarySize = (n) => (isLR ? n.height : n.width);
  const maxPerLayer = resolveMaxNodesPerLayer(nodeMap.size, opts);

  const layerFoldInfo = layers.map((layer) => {
    const reals = layer.filter((n) => !n.isDummy);
    const dummies = layer.filter((n) => n.isDummy);
    if (reals.length <= maxPerLayer) {
      return { folded: false, reals, dummies, bandCount: 1, bandOffsets: [0], bandSizes: [layer.reduce((m, n) => Math.max(m, primarySize(n)), 12)] };
    }
    const bandCount = Math.ceil(reals.length / maxPerLayer);
    const perBand = Math.ceil(reals.length / bandCount);
    const colWidths = new Array(perBand).fill(0);
    const bandSizes = new Array(bandCount).fill(0);

    reals.forEach((n, idx) => {
      const col = idx % perBand;
      const band = Math.floor(idx / perBand);
      n._foldCol = col;
      n._foldBand = band;
      n._foldBandCount = bandCount;
      colWidths[col] = Math.max(colWidths[col], secondarySize(n));
      bandSizes[band] = Math.max(bandSizes[band], primarySize(n));
    });

    const colGap = opts.foldedColGap;
    const colStarts = [];
    const colCenters = [];
    let cCursor = 0;
    for (let c = 0; c < perBand; c++) {
      colStarts.push(cCursor);
      colCenters.push(cCursor + colWidths[c] / 2);
      cCursor += colWidths[c] + colGap;
    }
    const gridSpan = Math.max(0, cCursor - colGap);

    // Inter-column vertical alleys (TD) / horizontal alleys (LR):
    // alley[0] = left outer margin, alley[c] = gap between col c-1 and col c, alley[perBand] = right outer margin
    const alleys = [];
    alleys.push(-colGap * 0.5);
    for (let c = 1; c < perBand; c++) {
      alleys.push(colStarts[c] - colGap / 2);
    }
    alleys.push(gridSpan + colGap * 0.5);

    const bandOffsets = [];
    let pOff = 0;
    for (let b = 0; b < bandCount; b++) {
      bandOffsets.push(pOff);
      pOff += bandSizes[b] + (b < bandCount - 1 ? opts.subRowGap : 0);
    }

    return {
      folded: true,
      reals,
      dummies,
      bandCount,
      perBand,
      colWidths,
      colStarts,
      colCenters,
      alleys,
      gridSpan,
      bandSizes,
      bandOffsets,
      totalPrimary: pOff
    };
  });

  // Initial secondary coordinates per layer
  for (let r = 0; r < layers.length; r++) {
    const info = layerFoldInfo[r];
    if (!info.folded) {
      let cursor = 0;
      const layer = layers[r];
      for (let i = 0; i < layer.length; i++) {
        const node = layer[i];
        const sz = secondarySize(node);
        node._sec = cursor + sz / 2;
        const nextGap = (node.isDummy || layer[i + 1]?.isDummy) ? opts.dummyGap : opts.nodeGap;
        cursor += sz + nextGap;
      }
    } else {
      for (const n of info.reals) {
        n._sec = info.colCenters[n._foldCol];
      }
      // Place long-edge bypass dummies cleanly in a compact right bus corridor
      let dCursor = info.gridSpan + opts.foldedColGap + 8;
      for (const d of info.dummies) {
        d._sec = dCursor + secondarySize(d) / 2;
        dCursor += secondarySize(d) + 8;
      }
    }
  }

  // Median-aligned relaxation for unfolded layers + center-alignment for folded layers
  const compactLayer = (layer, desiredMap) => {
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

  const shiftFoldedLayer = (info, delta) => {
    if (!delta || Math.abs(delta) < 0.5) return;
    for (const n of info.reals) n._sec += delta;
    for (const d of info.dummies) d._sec += delta;
    for (let i = 0; i < info.alleys.length; i++) info.alleys[i] += delta;
    for (let i = 0; i < info.colStarts.length; i++) info.colStarts[i] += delta;
    for (let i = 0; i < info.colCenters.length; i++) info.colCenters[i] += delta;
  };

  for (let pass = 0; pass < 4; pass++) {
    for (let r = 1; r < layers.length; r++) {
      const info = layerFoldInfo[r];
      if (!info.folded) {
        const desired = new Map();
        for (const node of layers[r]) {
          const parents = segIn.get(node.id) || [];
          const vals = parents
            .map((pid) => layoutNodes.get(pid))
            .filter((p) => p && (!p.isDummy || node.isDummy) && typeof p._sec === 'number')
            .map((p) => p._sec);
          const fallbackVals = vals.length ? vals : parents.map((pid) => layoutNodes.get(pid)?._sec).filter((v) => typeof v === 'number');
          const med = median(fallbackVals);
          if (med !== null) desired.set(node.id, med);
        }
        compactLayer(layers[r], desired);
      } else {
        const parentVals = [];
        for (const node of info.reals) {
          for (const pid of segIn.get(node.id) || []) {
            const p = layoutNodes.get(pid);
            if (p && typeof p._sec === 'number') parentVals.push(p._sec);
          }
        }
        const med = median(parentVals);
        if (med !== null && info.colStarts.length > 0) {
          const curCenter = info.colStarts[0] + info.gridSpan / 2;
          shiftFoldedLayer(info, med - curCenter);
        }
      }
    }
    for (let r = layers.length - 2; r >= 0; r--) {
      const info = layerFoldInfo[r];
      if (!info.folded) {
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
  }

  // Normalize secondary coordinates to start near 0 (leaving room for left alley if folded)
  let minSecAll = Infinity;
  for (const node of layoutNodes.values()) {
    minSecAll = Math.min(minSecAll, node._sec - secondarySize(node) / 2);
  }
  for (const info of layerFoldInfo) {
    if (info.folded && info.alleys.length > 0) {
      minSecAll = Math.min(minSecAll, info.alleys[0]);
    }
  }
  const secShift = -minSecAll;
  if (secShift !== 0 && Number.isFinite(secShift)) {
    for (const node of layoutNodes.values()) node._sec += secShift;
    for (const info of layerFoldInfo) {
      if (info.folded) {
        for (let i = 0; i < info.alleys.length; i++) info.alleys[i] += secShift;
        for (let i = 0; i < info.colStarts.length; i++) info.colStarts[i] += secShift;
        for (let i = 0; i < info.colCenters.length; i++) info.colCenters[i] += secShift;
      }
    }
  }

  // Pre-compute track counts per inter-layer gap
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

  // Compute primary coordinate for each rank (accounting for folded layer totalPrimary)
  const rankThickness = layerFoldInfo.map((info) =>
    info.folded ? info.totalPrimary : info.bandSizes[0]
  );
  const rankPrimaryStart = [];
  let pCursor = 0;
  for (let r = 0; r < layers.length; r++) {
    rankPrimaryStart.push(pCursor);
    const tracks = gapTrackCounts[r] || 1;
    const dynamicGap = Math.max(opts.layerGap, 34 + Math.min(tracks, 12) * opts.channelTrackGap);
    pCursor += rankThickness[r] + (r < layers.length - 1 ? dynamicGap : 0);
  }

  // Project canonical coordinates to (x, y)
  for (const node of layoutNodes.values()) {
    const info = layerFoldInfo[node.rank];
    let pPos;
    if (info.folded && !node.isDummy) {
      const band = node._foldBand || 0;
      const bandStart = rankPrimaryStart[node.rank] + info.bandOffsets[band];
      const bandCenter = bandStart + info.bandSizes[band] / 2;
      pPos = bandCenter - primarySize(node) / 2;
    } else {
      const pStart = rankPrimaryStart[node.rank];
      const pCenter = pStart + rankThickness[node.rank] / 2;
      pPos = pCenter - primarySize(node) / 2;
    }
    const sPos = node._sec - secondarySize(node) / 2;
    if (isLR) {
      node.x = r1(pPos);
      node.y = r1(sPos);
    } else {
      node.x = r1(sPos);
      node.y = r1(pPos);
    }
  }

  // Phase 6: Port distribution on node borders + collision-free orthogonal routing
  const outPortIndex = new Map();
  const inPortIndex = new Map();
  const outByNode = new Map();
  const inByNode = new Map();

  for (const s of segEdges) {
    if (!outByNode.has(s.from)) outByNode.set(s.from, []);
    outByNode.get(s.from).push(s);
    if (!inByNode.has(s.to)) inByNode.set(s.to, []);
    inByNode.get(s.to).push(s);
  }

  for (const list of outByNode.values()) {
    list.sort((a, b) => (layoutNodes.get(a.to)._sec - layoutNodes.get(b.to)._sec) || a.origEdge.id.localeCompare(b.origEdge.id));
    list.forEach((s, idx) => outPortIndex.set(`${s.from}->${s.to}:${s.origEdge.id}`, { index: idx, total: list.length }));
  }
  for (const list of inByNode.values()) {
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

  // Helper to convert canonical (primary, secondary) to (x, y)
  const toXY = (p, s) => (isLR ? { x: r1(p), y: r1(s) } : { x: r1(s), y: r1(p) });

  // Choose the empty alley adjacent to `node`'s column closest to `peerSec`
  const pickAlley = (info, col, peerSec, slotIndex = 0) => {
    const leftAlley = info.alleys[col];
    const rightAlley = info.alleys[col + 1];
    const base = Math.abs(peerSec - leftAlley) <= Math.abs(peerSec - rightAlley) ? leftAlley : rightAlley;
    // Slight deterministic micro-offset so multiple edges using the same alley stay distinguishable
    const jitter = ((slotIndex % 5) - 2) * 3;
    return r1(base + jitter);
  };

  const segIndexMap = new Map();
  segEdges.forEach((s, i) => segIndexMap.set(`${s.from}->${s.to}:${s.origEdge.id}`, i));

  // Track slot usage inside alleys & sub-row gutters to minimize collinear overlap
  const alleyUseCount = new Map();
  const nextAlleySlot = (key) => {
    const c = alleyUseCount.get(key) || 0;
    alleyUseCount.set(key, c + 1);
    return c;
  };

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

      const uInfo = layerFoldInfo[u.rank];
      const vInfo = layerFoldInfo[v.rank];
      const uNeedsAlleyOut = uInfo.folded && !u.isDummy && (u._foldBand || 0) < uInfo.bandCount - 1;
      const vNeedsAlleyIn = vInfo.folded && !v.isDummy && (v._foldBand || 0) > 0;

      const startSec = isLR ? startPt.y : startPt.x;
      const endSec = isLR ? endPt.y : endPt.x;

      let leaveSec = startSec;
      if (uNeedsAlleyOut) {
        const b = u._foldBand;
        const slot = nextAlleySlot(`out:${u.rank}:${b}:${u._foldCol}`);
        const gutterP = r1(rankPrimaryStart[u.rank] + infoBandEnd(uInfo, b) + 12 + ((slot % 3) * 5));
        const alleyS = pickAlley(uInfo, u._foldCol, endSec, slot);
        points.push(toXY(gutterP, startSec));
        points.push(toXY(gutterP, alleyS));
        leaveSec = alleyS;
      }

      if (vNeedsAlleyIn) {
        const b = v._foldBand;
        const slot = nextAlleySlot(`in:${v.rank}:${b}:${v._foldCol}`);
        const alleyS = pickAlley(vInfo, v._foldCol, leaveSec, slot);
        const gutterP = r1(rankPrimaryStart[v.rank] + vInfo.bandOffsets[b] - opts.subRowGap + 12 + ((slot % 3) * 5));
        points.push(toXY(channelCoord, leaveSec));
        points.push(toXY(channelCoord, alleyS));
        points.push(toXY(gutterP, alleyS));
        points.push(toXY(gutterP, endSec));
      } else {
        if (Math.abs(leaveSec - endSec) > 1.5 || uNeedsAlleyOut) {
          points.push(toXY(channelCoord, leaveSec));
          points.push(toXY(channelCoord, endSec));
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

  // Real-node list computed before edge label placement so labels avoid colliding with cards
  const realNodes = [];
  let maxX = 0;
  let maxY = 0;
  for (const node of layoutNodes.values()) {
    if (node.isDummy) continue;
    realNodes.push(node);
    maxX = Math.max(maxX, node.x + node.width);
    maxY = Math.max(maxY, node.y + node.height);
  }

  const placedLabelRects = [];
  const rectsOverlap = (a, b) => (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y);
  const pickFreeLabelPos = (points, labelText) => {
    if (!points || points.length < 2) return points?.[0] || { x: 0, y: 0 };
    const estW = Math.max(44, Math.min(156, String(labelText || '').length * 6.4 + 18));
    const estH = 22;

    // Collect candidate points: prefer horizontal channel segments, then longer vertical segments
    const candidates = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      const dx = Math.abs(b.x - a.x);
      const dy = Math.abs(b.y - a.y);
      const len = Math.hypot(dx, dy);
      if (len < 16) continue;
      const isHoriz = dy < 1.5;
      const basePriority = isHoriz ? 0 : 1;
      for (const t of [0.5, 0.32, 0.68]) {
        const px = r1(a.x + (b.x - a.x) * t);
        const py = r1(a.y + (b.y - a.y) * t);
        const rect = { x: px - estW / 2 - 4, y: py - estH / 2 - 4, w: estW + 8, h: estH + 8 };
        let nodeHits = 0;
        for (const n of realNodes) {
          if (rectsOverlap(rect, { x: n.x - 4, y: n.y - 4, w: n.width + 8, h: n.height + 8 })) {
            nodeHits++;
          }
        }
        let labelHits = 0;
        for (const prev of placedLabelRects) {
          if (rectsOverlap(rect, prev)) labelHits++;
        }
        const score = nodeHits * 1000 + labelHits * 200 + basePriority * 20 - Math.min(len, 180) * 0.05;
        candidates.push({ x: px, y: py, rect, score });
      }
    }

    if (!candidates.length) {
      const midIdx = Math.floor(points.length / 2);
      return {
        x: r1((points[Math.max(0, midIdx - 1)].x + points[midIdx].x) / 2),
        y: r1((points[Math.max(0, midIdx - 1)].y + points[midIdx].y) / 2)
      };
    }

    candidates.sort((a, b) => a.score - b.score);
    const best = candidates[0];
    if (labelText) placedLabelRects.push(best.rect);
    return { x: best.x, y: best.y };
  };

  for (const e of routedEdges) {
    if (e.label || e.isCycle) {
      e.labelPos = pickFreeLabelPos(e.points, e.isCycle ? 'cycle' : e.label);
    }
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
      points = [start, { x: start.x, y: topRail }, { x: end.x, y: topRail }, end];
    } else {
      const start = { x: r1(u.x + u.width), y: r1(u.y + u.height / 2) };
      const end = { x: r1(v.x + v.width), y: r1(v.y + v.height / 2) };
      const rightRail = r1(Math.max(u.x + u.width, v.x + v.width) + railOffset);
      points = [start, { x: rightRail, y: start.y }, { x: rightRail, y: end.y }, end];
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

  // Phase 7: Optional compound group hulls (shell lazy groups or C4 category hulls)
  // For category groups, bucket by (groupId, rank) so a hull never swallows unrelated nodes across distant layers.
  const groupBuckets = new Map();
  for (const node of realNodes) {
    if (!node.groupId) continue;
    const bucketKey = node.groupKind === 'category'
      ? `${node.groupId}::r${node.rank}`
      : node.groupId;
    if (!groupBuckets.has(bucketKey)) {
      groupBuckets.set(bucketKey, {
        id: bucketKey,
        label: node.groupLabel || node.groupId,
        kind: node.groupKind || 'group',
        nodes: []
      });
    }
    groupBuckets.get(bucketKey).nodes.push(node);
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
    // Safety check: for category hulls, skip if an unrelated node sits inside the rectangle
    if (bucket.kind === 'category') {
      const memberSet = new Set(bucket.nodes.map((n) => n.id));
      const intruded = realNodes.some((other) => (
        !memberSet.has(other.id)
        && other.x < gx2 && other.x + other.width > gx1
        && other.y < gy2 && other.y + other.height > gy1
      ));
      if (intruded) continue;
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

  // Normalize component block so its minX = 0 and minY = 0
  let minCanvasX = Infinity;
  let minCanvasY = Infinity;
  for (const n of realNodes) {
    minCanvasX = Math.min(minCanvasX, n.x);
    minCanvasY = Math.min(minCanvasY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  for (const g of groups) {
    minCanvasX = Math.min(minCanvasX, g.x);
    minCanvasY = Math.min(minCanvasY, g.y);
    maxX = Math.max(maxX, g.x + g.width);
    maxY = Math.max(maxY, g.y + g.height);
  }
  for (const e of routedEdges) {
    for (const pt of e.points) {
      minCanvasX = Math.min(minCanvasX, pt.x);
      minCanvasY = Math.min(minCanvasY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }

  const shiftX = Number.isFinite(minCanvasX) ? r1(-minCanvasX) : 0;
  const shiftY = Number.isFinite(minCanvasY) ? r1(-minCanvasY) : 0;
  const cleanNodes = realNodes.map((n) => {
    const { _sec, _foldCol, _foldBand, _foldBandCount, isDummy, ...rest } = n;
    return { ...rest, x: r1(rest.x + shiftX), y: r1(rest.y + shiftY) };
  });
  const cleanGroups = groups.map((g) => ({ ...g, x: r1(g.x + shiftX), y: r1(g.y + shiftY) }));
  const cleanEdges = routedEdges.map((e) => {
    const pts = e.points.map((pt) => ({ x: r1(pt.x + shiftX), y: r1(pt.y + shiftY) }));
    return {
      ...e,
      points: pts,
      svgPath: pointsToRoundedSvgPath(pts, opts.cornerRadius),
      labelPos: { x: r1(e.labelPos.x + shiftX), y: r1(e.labelPos.y + shiftY) }
    };
  });

  return {
    width: r1(maxX + shiftX),
    height: r1(maxY + shiftY),
    nodes: cleanNodes,
    edges: cleanEdges,
    groups: cleanGroups,
    rankCount: layers.length
  };
}

function infoBandEnd(info, bandIdx) {
  return info.bandOffsets[bandIdx] + info.bandSizes[bandIdx];
}

/**
 * Computes layered orthogonal layout for a directed component or event graph.
 * Automatically decomposes disconnected components into a readable 2D shelf
 * and folds overly wide layers into aligned sub-rows with collision-free alleys.
 *
 * @param {{ nodes: Array<object>, edges: Array<object> }} graph
 * @param {object} [userOptions]
 */
export function computeLayout(graph, userOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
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

  const wccs = splitWeaklyConnectedComponents(inputNodes, inputEdges);

  // Fast path: single connected component
  if (wccs.length === 1) {
    const single = computeSingleComponentLayout(wccs[0].nodes, wccs[0].edges, opts);
    const shifted = translateBlock(single, opts.padding, opts.padding, opts.cornerRadius);
    return {
      width: r1(single.width + opts.padding * 2),
      height: r1(single.height + opts.padding * 2),
      direction: opts.direction,
      nodes: shifted.nodes,
      edges: shifted.edges,
      groups: shifted.groups,
      rankCount: single.rankCount
    };
  }

  // Separate multi-node components from isolated singletons
  const multiComps = [];
  const singletons = [];
  for (const comp of wccs) {
    if (comp.nodes.length === 1 && comp.edges.length === 0) {
      singletons.push(comp.nodes[0]);
    } else {
      multiComps.push(comp);
    }
  }

  // Lay out multi-node components largest-first
  multiComps.sort((a, b) => (b.nodes.length - a.nodes.length) || a.nodes[0].id.localeCompare(b.nodes[0].id));
  const blocks = multiComps.map((comp) => computeSingleComponentLayout(comp.nodes, comp.edges, opts));

  if (singletons.length > 0) {
    blocks.push(layoutSingletonGrid(singletons, opts));
  }

  // 2D shelf packing targeting a comfortable aspect ratio (never ultra-wide)
  const mainWidth = blocks[0]?.width || 800;
  const maxShelfWidth = Math.max(mainWidth, 1480);
  const gap = opts.componentGap;

  let cursorX = opts.padding;
  let cursorY = opts.padding;
  let shelfHeight = 0;
  let totalMaxX = opts.padding;
  let totalMaxY = opts.padding;
  let maxRankCount = 0;

  const allNodes = [];
  const allEdges = [];
  const allGroups = [];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    // Wrap to a new shelf below if placing beside would exceed target width
    if (cursorX > opts.padding && (cursorX + b.width - opts.padding) > maxShelfWidth) {
      cursorX = opts.padding;
      cursorY += shelfHeight + gap;
      shelfHeight = 0;
    }

    const placed = translateBlock(b, cursorX, cursorY, opts.cornerRadius);
    allNodes.push(...placed.nodes);
    allEdges.push(...placed.edges);
    allGroups.push(...placed.groups);

    totalMaxX = Math.max(totalMaxX, cursorX + b.width);
    totalMaxY = Math.max(totalMaxY, cursorY + b.height);
    shelfHeight = Math.max(shelfHeight, b.height);
    maxRankCount = Math.max(maxRankCount, b.rankCount || 1);

    cursorX += b.width + gap;
  }

  return {
    width: r1(totalMaxX + opts.padding),
    height: r1(totalMaxY + opts.padding),
    direction: opts.direction,
    nodes: allNodes,
    edges: allEdges,
    groups: allGroups,
    rankCount: maxRankCount
  };
}
