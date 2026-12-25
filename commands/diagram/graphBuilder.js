import fs from 'fs-extra';
import path from 'path';

import DependencyAnalyzer from '../utils/bundling/DependencyAnalyzer.js';
import {
  extractStaticPropsFromSource,
  collectEventRegistry,
  collectEventGraph,
  buildEventManifest
} from '../types/types.js';

const toPosixRel = (projectRoot, filePath) =>
  filePath ? path.relative(projectRoot, filePath).replace(/\\/g, '/') : null;

export const routeNodeId = (routePath) => `route:${routePath}`;
export const dynamicNodeId = (componentName, line) => `dynamic:${componentName}:${line ?? 0}`;

function normalizeRouteQuery(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) {
    return raw.length > 1 ? raw.replace(/\/+$/, '') : '/';
  }
  return raw;
}

const INTERNAL_ROUTE_RE = /^\/(?:__(?:test|slice-test|harness|debug|dev)|test-harness|slice-test)(?:\/|$)/i;
const INTERNAL_COMPONENT_RE = /^(?:TestHarness|SliceTestHarness|__Test.*)$/i;
const INTERNAL_FILE_RE = /(?:^|\/)(?:__tests?__|test-harness)(?:\/|$)|\.(?:spec|test)\.m?js$/i;

export function isInternalTestRoute(routePath, componentName = '') {
  return INTERNAL_ROUTE_RE.test(String(routePath || '')) || INTERNAL_COMPONENT_RE.test(String(componentName || ''));
}

export function isInternalTestComponent(name, relFile = '') {
  return INTERNAL_COMPONENT_RE.test(String(name || '')) || INTERNAL_FILE_RE.test(String(relFile || ''));
}

function classifyComponentKind(comp) {
  if (comp.categoryType === 'Service' || comp.category === 'Service') return 'service';
  if (comp.isMultiRouteHandler || (Array.isArray(comp.multiRouteTargets) && comp.multiRouteTargets.length > 0)) {
    return 'shell';
  }
  if (comp.category === 'Visual') return 'visual';
  return 'component';
}

function normalizeStaticProps(rawProps) {
  if (!rawProps || typeof rawProps !== 'object') return [];
  return Object.entries(rawProps)
    .filter(([key]) => !key.startsWith('__'))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, meta]) => {
      const m = meta && typeof meta === 'object' ? meta : { type: String(meta || 'any') };
      const type = Array.isArray(m.type) ? m.type.join(' | ') : String(m.type || 'any');
      return {
        name,
        type,
        required: Boolean(m.required),
        default: Object.prototype.hasOwnProperty.call(m, 'default') ? m.default : undefined,
        allowedValues: Array.isArray(m.allowedValues) ? m.allowedValues : undefined
      };
    });
}

function detectCycles(nodeIds, edges) {
  const out = new Map();
  for (const id of nodeIds) out.set(id, []);
  for (const e of edges) {
    if (out.has(e.from) && out.has(e.to)) {
      out.get(e.from).push(e);
    }
  }
  for (const list of out.values()) {
    list.sort((a, b) => a.to.localeCompare(b.to) || a.id.localeCompare(b.id));
  }

  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];
  const cycles = [];
  const cycleEdgeIds = new Set();
  const seenCycleKey = new Set();

  for (const id of nodeIds) color.set(id, 0);

  const dfs = (u) => {
    color.set(u, 1);
    stack.push(u);
    for (const edge of out.get(u)) {
      const v = edge.to;
      if (v === u) {
        cycleEdgeIds.add(edge.id);
        const key = `${u}->${u}`;
        if (!seenCycleKey.has(key)) {
          seenCycleKey.add(key);
          cycles.push([u, u]);
        }
        continue;
      }
      const state = color.get(v);
      if (state === 1) {
        cycleEdgeIds.add(edge.id);
        const idx = stack.indexOf(v);
        if (idx !== -1) {
          const cycle = [...stack.slice(idx), v];
          const key = cycle.join('->');
          if (!seenCycleKey.has(key)) {
            seenCycleKey.add(key);
            cycles.push(cycle);
          }
        }
      } else if (state === 0) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };

  for (const id of [...nodeIds].sort((a, b) => a.localeCompare(b))) {
    if (color.get(id) === 0) dfs(id);
  }

  return { cycles, cycleEdgeIds };
}

/**
 * Collects per-component event emit/listen summaries from the project event graph.
 */
async function collectEventsByComponent(projectRoot) {
  const byComponent = new Map();
  try {
    const [registry, graph] = await Promise.all([
      collectEventRegistry({ projectRoot }),
      collectEventGraph({ projectRoot })
    ]);
    const manifest = buildEventManifest(registry, graph);
    for (const [eventName, info] of Object.entries(manifest.events || {})) {
      for (const site of info.emitters || []) {
        const comp = site.component || path.basename(site.file || '', '.js');
        if (!comp) continue;
        if (!byComponent.has(comp)) byComponent.set(comp, { emits: new Set(), listens: new Set() });
        byComponent.get(comp).emits.add(eventName);
      }
      for (const site of info.listeners || []) {
        const comp = site.component || path.basename(site.file || '', '.js');
        if (!comp) continue;
        if (!byComponent.has(comp)) byComponent.set(comp, { emits: new Set(), listens: new Set() });
        byComponent.get(comp).listens.add(eventName);
      }
    }
  } catch {
    /* intentional: event enrichment is optional when a project has no events */
  }
  return byComponent;
}

/**
 * Builds the full static Component Architecture Graph for a Slice.js project.
 *
 * @param {{ projectRoot: string }} options
 */
export async function buildComponentGraph({ projectRoot }) {
  let projectName = path.basename(projectRoot);
  const pkgPath = path.join(projectRoot, 'package.json');
  if (await fs.pathExists(pkgPath)) {
    try {
      const pkg = await fs.readJson(pkgPath);
      if (pkg?.name) projectName = String(pkg.name);
    } catch {
      /* intentional: fallback to folder basename */
    }
  }

  const analyzer = new DependencyAnalyzer(import.meta.url, {
    projectRoot,
    silent: true,
    includeFramework: false,
    allowMissingRoutes: true
  });
  const analysis = await analyzer.analyze();

  const eventsByComponent = await collectEventsByComponent(projectRoot);
  const moduleCache = new Map();

  // Map dynamic build calls by component basename (e.g. "OrderCard.js" -> "OrderCard")
  const dynamicByComponent = new Map();
  for (const call of analysis.dynamicBuildCalls || []) {
    const compName = path.basename(call.file || '', '.js');
    if (!compName) continue;
    if (!dynamicByComponent.has(compName)) dynamicByComponent.set(compName, []);
    dynamicByComponent.get(compName).push({
      file: call.file,
      line: call.line ?? null,
      snippet: call.snippet || '<expr>'
    });
  }

  const componentMap = new Map();
  for (const comp of analysis.components) {
    if (comp.isFramework) continue;
    componentMap.set(comp.name, comp);
  }

  // Build component nodes with static props & events enrichment
  const nodeMap = new Map();
  for (const comp of [...componentMap.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const jsFile = path.join(comp.path, `${comp.name}.js`);
    let props = [];
    if (await fs.pathExists(jsFile)) {
      try {
        const source = await fs.readFile(jsFile, 'utf8');
        const extracted = extractStaticPropsFromSource(source, jsFile, moduleCache, {
          silent: true,
          projectRoot,
          includeDefault: true
        });
        props = normalizeStaticProps(extracted);
      } catch {
        /* intentional: malformed static props should not fail diagram generation */
      }
    }

    const ev = eventsByComponent.get(comp.name);
    const dynamicCalls = (dynamicByComponent.get(comp.name) || [])
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.snippet.localeCompare(b.snippet));

    const directDeps = [...(comp.dependencies || [])]
      .filter((dep) => componentMap.has(dep))
      .sort((a, b) => a.localeCompare(b));

    const multiRouteTargets = (comp.multiRouteTargets || [])
      .filter((t) => t?.component && componentMap.has(t.component))
      .map((t) => ({ path: t.path, component: t.component }))
      .sort((a, b) => a.path.localeCompare(b.path) || a.component.localeCompare(b.component));

    const kind = classifyComponentKind(comp);
    const relFile = toPosixRel(projectRoot, jsFile);

    nodeMap.set(comp.name, {
      id: comp.name,
      name: comp.name,
      label: comp.name,
      sublabel: comp.category,
      kind,
      category: comp.category,
      categoryType: comp.categoryType,
      file: relFile,
      codeSize: comp.codeSize ?? comp.size ?? 0,
      totalSize: comp.size ?? 0,
      routes: [],
      directDeps,
      usedBy: [],
      multiRouteTargets,
      props,
      events: {
        emits: ev ? [...ev.emits].sort((a, b) => a.localeCompare(b)) : [],
        listens: ev ? [...ev.listens].sort((a, b) => a.localeCompare(b)) : []
      },
      dynamicCalls,
      isMultiRouteHandler: Boolean(comp.isMultiRouteHandler || multiRouteTargets.length > 0),
      isInternal: isInternalTestComponent(comp.name, relFile),
      inDegree: 0,
      outDegree: 0,
      isShared: false,
      isOrphan: false
    });
  }

  // Build route nodes and route entries
  const routes = [...analysis.routes]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((r) => ({
      id: routeNodeId(r.path),
      path: r.path,
      component: r.component,
      parentComponent: r.parentComponent || null,
      exists: nodeMap.has(r.component),
      isInternal: isInternalTestRoute(r.path, r.component)
    }));

  for (const r of routes) {
    nodeMap.set(r.id, {
      id: r.id,
      name: r.path,
      label: r.path,
      sublabel: r.parentComponent ? `Route via ${r.parentComponent}` : 'Route',
      kind: 'route',
      category: 'Route',
      categoryType: 'Route',
      file: 'src/routes.js',
      codeSize: 0,
      totalSize: 0,
      routes: [r.path],
      directDeps: r.parentComponent && nodeMap.has(r.parentComponent)
        ? [r.parentComponent]
        : (nodeMap.has(r.component) ? [r.component] : []),
      usedBy: [],
      multiRouteTargets: [],
      props: [],
      events: { emits: [], listens: [] },
      dynamicCalls: [],
      targetComponent: r.component,
      parentComponent: r.parentComponent,
      isMultiRouteHandler: false,
      isInternal: Boolean(r.isInternal),
      inDegree: 0,
      outDegree: 0,
      isShared: false,
      isOrphan: false
    });
  }

  // Collect edges deterministically
  const edges = [];
  const edgeKeys = new Set();
  const addEdge = (from, to, kind, label = null) => {
    if (!nodeMap.has(from) || !nodeMap.has(to)) return;
    const key = `${from}->${to}:${kind}:${label || ''}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({
      id: key,
      from,
      to,
      kind,
      label: label || undefined,
      isCycle: false
    });
  };

  // Route -> entry component (or parent shell)
  for (const r of routes) {
    if (r.parentComponent && nodeMap.has(r.parentComponent)) {
      addEdge(r.id, r.parentComponent, 'route');
      if (nodeMap.has(r.component)) {
        addEdge(r.parentComponent, r.component, 'lazy-route', r.path);
      }
    } else if (nodeMap.has(r.component)) {
      addEdge(r.id, r.component, 'route');
    }
  }

  // Component -> direct dependencies, MultiRoute lazy targets, and dynamic warning nodes
  for (const node of [...nodeMap.values()]) {
    if (node.kind === 'route') continue;

    for (const dep of node.directDeps) {
      const target = nodeMap.get(dep);
      if (!target) continue;
      const edgeKind = target.kind === 'service' ? 'service' : 'build';
      addEdge(node.id, dep, edgeKind);
    }

    for (const target of node.multiRouteTargets) {
      if (nodeMap.has(target.component)) {
        addEdge(node.id, target.component, 'lazy-route', target.path);
      }
    }

    for (const call of node.dynamicCalls) {
      const dynId = dynamicNodeId(node.id, call.line);
      if (!nodeMap.has(dynId)) {
        nodeMap.set(dynId, {
          id: dynId,
          name: call.snippet,
          label: `slice.build(${call.snippet})`,
          sublabel: call.line ? `Dynamic · line ${call.line}` : 'Dynamic build',
          kind: 'dynamic',
          category: 'Dynamic',
          categoryType: 'Dynamic',
          file: node.file,
          line: call.line,
          codeSize: 0,
          totalSize: 0,
          routes: [],
          directDeps: [],
          usedBy: [node.id],
          multiRouteTargets: [],
          props: [],
          events: { emits: [], listens: [] },
          dynamicCalls: [call],
          isMultiRouteHandler: false,
          inDegree: 0,
          outDegree: 0,
          isShared: false,
          isOrphan: false
        });
      }
      addEdge(node.id, dynId, 'dynamic', call.line ? `L${call.line}` : 'runtime');
    }
  }

  // Compute direct usedBy, inDegree, outDegree
  const usedBySets = new Map();
  for (const id of nodeMap.keys()) usedBySets.set(id, new Set());

  for (const e of edges) {
    const fromNode = nodeMap.get(e.from);
    const toNode = nodeMap.get(e.to);
    if (fromNode) fromNode.outDegree += 1;
    if (toNode) {
      toNode.inDegree += 1;
      usedBySets.get(e.to).add(e.from);
    }
  }

  for (const [id, set] of usedBySets) {
    const node = nodeMap.get(id);
    if (node) node.usedBy = [...set].sort((a, b) => a.localeCompare(b));
  }

  // Propagate reachable routes per component (BFS from each route respecting lazy route scoping)
  const routeSets = new Map();
  for (const id of nodeMap.keys()) routeSets.set(id, new Set());

  const outEdgesByNode = new Map();
  for (const id of nodeMap.keys()) outEdgesByNode.set(id, []);
  for (const e of edges) {
    outEdgesByNode.get(e.from)?.push(e);
  }

  for (const r of routes) {
    const visited = new Set([r.id]);
    const queue = [r.id];
    while (queue.length > 0) {
      const curr = queue.shift();
      const outEdges = outEdgesByNode.get(curr) || [];
      const shellHasMatchingLazy = (curr === r.parentComponent || curr === r.component) &&
        outEdges.some((e) => e.kind === 'lazy-route' && e.label === r.path);

      for (const e of outEdges) {
        // When walking from a specific route through a MultiRoute shell (nested OR flat),
        // only follow the lazy-route edge matching THIS route path.
        if (e.kind === 'lazy-route' && shellHasMatchingLazy && e.label !== r.path) {
          continue;
        }
        if (!visited.has(e.to)) {
          visited.add(e.to);
          routeSets.get(e.to)?.add(r.path);
          queue.push(e.to);
        }
      }
    }
  }

  const internalRoutePaths = new Set(routes.filter((r) => r.isInternal).map((r) => r.path));
  for (const [id, set] of routeSets) {
    const node = nodeMap.get(id);
    if (!node || node.kind === 'route') continue;
    node.routes = [...set].sort((a, b) => a.localeCompare(b));
    if (!node.isInternal && node.routes.length > 0 && node.routes.every((rp) => internalRoutePaths.has(rp))) {
      node.isInternal = true;
    }
    const componentParents = node.usedBy.filter((u) => !u.startsWith('route:'));
    node.isShared = componentParents.length >= 2 || node.routes.length >= 2;
    node.isOrphan = node.kind !== 'dynamic' && !node.isInternal && node.inDegree === 0 && node.routes.length === 0;
  }

  // Cycle detection over component-to-component edges
  const componentIds = [...nodeMap.values()]
    .filter((n) => n.kind !== 'route' && n.kind !== 'dynamic')
    .map((n) => n.id);
  const componentEdges = edges.filter((e) => e.kind === 'build' || e.kind === 'service' || e.kind === 'lazy-route');
  const { cycles, cycleEdgeIds } = detectCycles(componentIds, componentEdges);
  for (const e of edges) {
    if (cycleEdgeIds.has(e.id)) e.isCycle = true;
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  edges.sort((a, b) => a.id.localeCompare(b.id));
  const orphans = nodes.filter((n) => n.isOrphan).map((n) => n.id);
  const internalNodes = nodes.filter((n) => n.isInternal).map((n) => n.id);
  const categories = [...new Set(nodes.filter((n) => n.kind !== 'route' && n.kind !== 'dynamic').map((n) => n.category))]
    .sort((a, b) => a.localeCompare(b));

  return {
    schemaVersion: 1,
    meta: {
      projectName,
      componentCount: componentIds.length,
      routeCount: routes.length,
      edgeCount: edges.length,
      cycleCount: cycles.length,
      orphanCount: orphans.length,
      internalCount: internalNodes.length,
      dynamicBuildCount: (analysis.dynamicBuildCalls || []).length,
      categories
    },
    routes,
    nodes,
    edges,
    cycles,
    orphans,
    internalNodes
  };
}

/**
 * Resolves a `--view` query to a route entry in the graph.
 * Matches exact path, case-insensitive path, leading-slash-optional path, or root component name.
 */
export function resolveRouteMatch(graph, viewQuery) {
  const normalized = normalizeRouteQuery(viewQuery);
  if (!normalized) return null;
  const lower = normalized.toLowerCase();
  const withSlash = normalized.startsWith('/') ? lower : `/${lower}`;

  return (
    graph.routes.find((r) => r.path === normalized) ||
    graph.routes.find((r) => r.path.toLowerCase() === lower || r.path.toLowerCase() === withSlash) ||
    graph.routes.find((r) => r.component.toLowerCase() === lower) ||
    null
  );
}

/**
 * Resolves a `--component` query (exact or case-insensitive).
 */
export function resolveComponentMatch(graph, componentQuery) {
  const raw = String(componentQuery || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const candidates = graph.nodes.filter((n) => n.kind !== 'route' && n.kind !== 'dynamic');
  return (
    candidates.find((n) => n.id === raw) ||
    candidates.find((n) => n.id.toLowerCase() === lower) ||
    null
  );
}

/**
 * Slices/filters the full Component Architecture Graph to a specific scope
 * (full app, single route view, or component neighborhood) and anti-noise filters.
 */
export function filterGraph(graph, options = {}) {
  const {
    view = null,
    component = null,
    direction = 'both', // 'both' | 'downstream' | 'upstream'
    depth = Infinity,
    hideServices = false,
    hideVisual = false,
    includeLazy = true,
    includeDynamic = true,
    includeInternal = false,
    exclude = [],
    collapsedIds = []
  } = options;

  const maxDepth = Number.isFinite(Number(depth)) && Number(depth) >= 0 ? Number(depth) : Infinity;
  const collapsed = new Set(collapsedIds || []);
  const excludedSet = new Set();
  for (const raw of (exclude || [])) {
    const item = String(raw || '').trim();
    if (!item) continue;
    excludedSet.add(item);
    excludedSet.add(item.toLowerCase());
    if (item.startsWith('/')) {
      const norm = normalizeRouteQuery(item);
      excludedSet.add(routeNodeId(norm));
      excludedSet.add(routeNodeId(norm).toLowerCase());
    }
  }

  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const outMap = new Map();
  const inMap = new Map();
  for (const n of graph.nodes) {
    outMap.set(n.id, []);
    inMap.set(n.id, []);
  }
  for (const e of graph.edges) {
    outMap.get(e.from)?.push(e);
    inMap.get(e.to)?.push(e);
  }

  const isExcluded = (node) => {
    if (!node) return true;
    return excludedSet.has(node.id)
      || excludedSet.has(node.id.toLowerCase())
      || (node.name && (excludedSet.has(node.name) || excludedSet.has(node.name.toLowerCase())));
  };

  const isNodeAllowed = (node, forceKeepSet) => {
    if (!node) return false;
    if (forceKeepSet.has(node.id)) return true;
    if (isExcluded(node)) return false;
    if (!includeInternal && node.isInternal) return false;
    if (hideServices && node.kind === 'service') return false;
    if (hideVisual && node.kind === 'visual') return false;
    if (!includeDynamic && node.kind === 'dynamic') return false;
    return true;
  };

  let scope = { mode: 'all', label: 'All Routes & Components', targetId: null };
  let rootIds = [];
  const includedNodes = new Set();
  const includedEdgeIds = new Set();
  const forceKeep = new Set();

  if (view) {
    const route = resolveRouteMatch(graph, view);
    if (!route) {
      const available = graph.routes.map((r) => r.path);
      const err = new Error(
        `Route or view "${view}" not found.${available.length ? ` Available routes: ${available.join(', ')}` : ' No routes found in src/routes.js.'}`
      );
      err.code = 'diagram.view-not-found';
      err.availableRoutes = available;
      throw err;
    }

    scope = { mode: 'view', label: `View ${route.path}`, targetId: route.id, routePath: route.path, component: route.component };
    rootIds = [route.id];
    forceKeep.add(route.id);
    if (route.parentComponent) forceKeep.add(route.parentComponent);
    if (nodeMap.has(route.component)) forceKeep.add(route.component);

    // BFS downstream from the route node
    const queue = [{ id: route.id, d: 0 }];
    includedNodes.add(route.id);

    while (queue.length > 0) {
      const { id, d } = queue.shift();
      if (d >= maxDepth) continue;
      if (collapsed.has(id) && id !== route.id) continue;

      const outEdges = outMap.get(id) || [];
      const shellHasMatchingLazy = (id === route.parentComponent || id === route.component) &&
        outEdges.some((e) => e.kind === 'lazy-route' && e.label === route.path);

      for (const edge of outEdges) {
        if (edge.kind === 'lazy-route') {
          // If this route enters a MultiRoute shell (nested children OR flat MultiRoute pattern),
          // only follow the lazy-route edge for THIS route so sibling views stay out of scope.
          if (shellHasMatchingLazy) {
            if (edge.label !== route.path) continue;
          } else if (!includeLazy) {
            continue;
          }
        }
        const target = nodeMap.get(edge.to);
        if (!isNodeAllowed(target, forceKeep)) continue;

        includedEdgeIds.add(edge.id);
        if (!includedNodes.has(edge.to)) {
          includedNodes.add(edge.to);
          queue.push({ id: edge.to, d: d + 1 });
        }
      }
    }
  } else if (component) {
    const match = resolveComponentMatch(graph, component);
    if (!match) {
      const err = new Error(`Component "${component}" not found in components.js.`);
      err.code = 'diagram.component-not-found';
      throw err;
    }

    scope = { mode: 'component', label: `Component ${match.id}`, targetId: match.id, direction };
    rootIds = [match.id];
    forceKeep.add(match.id);
    includedNodes.add(match.id);

    if (direction === 'downstream' || direction === 'both') {
      const queue = [{ id: match.id, d: 0 }];
      const seen = new Set([match.id]);
      while (queue.length > 0) {
        const { id, d } = queue.shift();
        if (d >= maxDepth) continue;
        if (collapsed.has(id) && id !== match.id) continue;
        for (const edge of outMap.get(id) || []) {
          if (edge.kind === 'lazy-route' && !includeLazy) continue;
          const target = nodeMap.get(edge.to);
          if (!isNodeAllowed(target, forceKeep)) continue;
          includedEdgeIds.add(edge.id);
          includedNodes.add(edge.to);
          if (!seen.has(edge.to)) {
            seen.add(edge.to);
            queue.push({ id: edge.to, d: d + 1 });
          }
        }
      }
    }

    if (direction === 'upstream' || direction === 'both') {
      const queue = [{ id: match.id, d: 0 }];
      const seen = new Set([match.id]);
      while (queue.length > 0) {
        const { id, d } = queue.shift();
        if (d >= maxDepth) continue;
        for (const edge of inMap.get(id) || []) {
          if (edge.kind === 'lazy-route' && !includeLazy) continue;
          const source = nodeMap.get(edge.from);
          if (!isNodeAllowed(source, forceKeep)) continue;
          includedEdgeIds.add(edge.id);
          includedNodes.add(edge.from);
          if (!seen.has(edge.from)) {
            seen.add(edge.from);
            queue.push({ id: edge.from, d: d + 1 });
          }
        }
      }
    }
  } else {
    // Full app scope: start from routes (or top-level components when no routes exist)
    const starts = graph.routes.length > 0
      ? graph.routes.map((r) => r.id)
      : graph.nodes.filter((n) => n.kind !== 'dynamic' && n.inDegree === 0).map((n) => n.id);

    rootIds = [...starts];
    const queue = [];
    for (const id of starts) {
      const node = nodeMap.get(id);
      if (!isNodeAllowed(node, forceKeep)) continue;
      includedNodes.add(id);
      queue.push({ id, d: 0 });
    }

    while (queue.length > 0) {
      const { id, d } = queue.shift();
      if (d >= maxDepth) continue;
      if (collapsed.has(id)) continue;

      for (const edge of outMap.get(id) || []) {
        if (edge.kind === 'lazy-route' && !includeLazy) continue;
        const target = nodeMap.get(edge.to);
        if (!isNodeAllowed(target, forceKeep)) continue;
        includedEdgeIds.add(edge.id);
        if (!includedNodes.has(edge.to)) {
          includedNodes.add(edge.to);
          queue.push({ id: edge.to, d: d + 1 });
        }
      }
    }

    // Prune route pills whose original target(s) were all filtered out (e.g. /404 -> NotFound when Visual is hidden)
    for (const r of graph.routes) {
      if (!includedNodes.has(r.id)) continue;
      const origOut = outMap.get(r.id) || [];
      if (origOut.length === 0) continue;
      const hasVisibleOut = origOut.some((e) => includedEdgeIds.has(e.id) && includedNodes.has(e.to));
      if (!hasVisibleOut) includedNodes.delete(r.id);
    }

    // If depth is Infinity and graph had disconnected components with edges (cycles/orphans),
    // include remaining allowed nodes when no routes exist so the graph isn't blank.
    if (graph.routes.length === 0) {
      for (const n of graph.nodes) {
        if (isNodeAllowed(n, forceKeep)) includedNodes.add(n.id);
      }
      for (const e of graph.edges) {
        if (e.kind === 'lazy-route' && !includeLazy) continue;
        if (includedNodes.has(e.from) && includedNodes.has(e.to)) includedEdgeIds.add(e.id);
      }
    }
  }

  const nodes = graph.nodes
    .filter((n) => includedNodes.has(n.id))
    .map((n) => {
      const totalOut = (outMap.get(n.id) || []).filter((e) => {
        if (e.kind === 'lazy-route' && !includeLazy) return false;
        return isNodeAllowed(nodeMap.get(e.to), forceKeep);
      }).length;
      return {
        ...n,
        isCollapsed: collapsed.has(n.id),
        hiddenChildCount: collapsed.has(n.id) ? totalOut : 0
      };
    });

  const edges = graph.edges.filter(
    (e) => includedEdgeIds.has(e.id) && includedNodes.has(e.from) && includedNodes.has(e.to)
  );

  return {
    meta: graph.meta,
    scope,
    rootIds,
    nodes,
    edges
  };
}
