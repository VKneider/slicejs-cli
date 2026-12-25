(function() {
  'use strict';

  /*__LAYOUT_ENGINE__*/

  /*__EXPORTERS__*/

  const PAYLOAD = /*__PAYLOAD__*/null;
  const FULL_GRAPH = PAYLOAD.graph;
  const PRESETS = PAYLOAD.presets || {};
  const NODE_BY_ID = new Map(FULL_GRAPH.nodes.map((n) => [n.id, n]));
  const OUT_ALL = new Map();
  const IN_ALL = new Map();
  for (const n of FULL_GRAPH.nodes) { OUT_ALL.set(n.id, []); IN_ALL.set(n.id, []); }
  for (const e of FULL_GRAPH.edges) {
    if (OUT_ALL.has(e.from)) OUT_ALL.get(e.from).push(e);
    if (IN_ALL.has(e.to)) IN_ALL.get(e.to).push(e);
  }

  const state = {
    mode: PAYLOAD.initial.mode,
    view: PAYLOAD.initial.view,
    component: PAYLOAD.initial.component,
    componentDirection: PAYLOAD.initial.componentDirection,
    direction: PAYLOAD.initial.direction,
    preset: PAYLOAD.initial.preset || 'slice-engineering',
    style: PAYLOAD.initial.style === 'minimal' ? 'minimal' : 'engineering',
    depth: PAYLOAD.initial.depth,
    hideServices: PAYLOAD.initial.hideServices,
    hideVisual: PAYLOAD.initial.hideVisual,
    includeLazy: PAYLOAD.initial.includeLazy,
    groupBy: PAYLOAD.initial.groupBy || 'shell',
    heatmap: Boolean(PAYLOAD.initial.heatmap),
    showInternal: Boolean(PAYLOAD.initial.includeInternal),
    hiddenIds: new Set(Array.isArray(PAYLOAD.initial.exclude) ? PAYLOAD.initial.exclude : []),
    collapsed: new Set(),
    drillHistory: [],
    selectedId: null,
    hoveredId: null,
    showHealthDrawer: false,
    showHiddenDrawer: false,
    theme: PAYLOAD.initial.theme || 'dark'
  };

  let currentViewGraph = { nodes: [], edges: [] };
  let currentLayout = { width: 800, height: 600, nodes: [], edges: [], groups: [] };
  const transform = { x: 24, y: 24, scale: 1 };

  const el = {
    scopeSelect: document.getElementById('scope-select'),
    searchInput: document.getElementById('search-input'),
    searchDropdown: document.getElementById('search-dropdown'),
    btnFilters: document.getElementById('btn-filters'),
    filterPopover: document.getElementById('filter-popover'),
    chkServices: document.getElementById('chk-services'),
    chkVisual: document.getElementById('chk-visual'),
    chkLazy: document.getElementById('chk-lazy'),
    rowTests: document.getElementById('row-tests'),
    chkTests: document.getElementById('chk-tests'),
    groupSelect: document.getElementById('group-select'),
    depthSelect: document.getElementById('depth-select'),
    chkHeatmap: document.getElementById('chk-heatmap'),
    dirTd: document.getElementById('dir-td'),
    dirLr: document.getElementById('dir-lr'),
    presetSelect: document.getElementById('preset-select'),
    btnExpand: document.getElementById('btn-expand'),
    btnHidden: document.getElementById('btn-hidden'),
    btnHealth: document.getElementById('btn-health'),
    btnTheme: document.getElementById('btn-theme'),
    themeLabel: document.getElementById('theme-label'),
    btnExport: document.getElementById('btn-export'),
    exportMenu: document.getElementById('export-menu'),
    liveCounts: document.getElementById('live-counts'),
    breadcrumbBar: document.getElementById('breadcrumb-bar'),
    canvasWrap: document.getElementById('canvas-wrap'),
    svg: document.getElementById('diagram-svg'),
    viewport: document.getElementById('viewport'),
    layerGroups: document.getElementById('layer-groups'),
    layerEdges: document.getElementById('layer-edges'),
    layerNodes: document.getElementById('layer-nodes'),
    layerOverlays: document.getElementById('layer-overlays'),
    emptyState: document.getElementById('empty-state'),
    zoomPct: document.getElementById('zoom-pct'),
    minimap: document.getElementById('minimap'),
    minimapSvg: document.getElementById('minimap-svg'),
    inspector: document.getElementById('inspector'),
    inspKind: document.getElementById('insp-kind'),
    inspTitle: document.getElementById('insp-title'),
    inspFile: document.getElementById('insp-file'),
    inspBody: document.getElementById('insp-body'),
    inspClose: document.getElementById('insp-close'),
    toast: document.getElementById('toast')
  };

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function truncate(str, max) {
    const s = String(str ?? '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function fmtKb(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    return (bytes / 1024).toFixed(1) + ' KB';
  }

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2200);
  }

  function readHashState() {
    const raw = window.location.hash.replace(/^#/, '');
    if (!raw) return;
    const params = new URLSearchParams(raw);
    if (params.has('view')) {
      state.mode = 'view';
      state.view = params.get('view') || '';
      state.component = '';
    } else if (params.has('component')) {
      state.mode = 'component';
      state.component = params.get('component') || '';
      state.view = '';
      state.componentDirection = params.get('cdir') || 'both';
    } else if (params.get('mode') === 'all') {
      state.mode = 'all';
      state.view = '';
      state.component = '';
    }
    if (params.get('dir') === 'LR' || params.get('dir') === 'TD') state.direction = params.get('dir');
    if (params.get('preset') && PRESETS[params.get('preset')]) {
      const p = PRESETS[params.get('preset')];
      state.preset = p.id; state.style = p.style; state.theme = p.theme;
    } else if (params.get('style') === 'minimal' || params.get('style') === 'engineering') {
      state.style = params.get('style');
      state.preset = state.style === 'minimal' ? 'slice-minimal' : 'slice-engineering';
    }
    if (params.has('services')) state.hideServices = params.get('services') === '0';
    if (params.has('visual')) state.hideVisual = params.get('visual') === '0';
    if (params.has('lazy')) state.includeLazy = params.get('lazy') !== '0';
    if (params.has('groupBy')) {
      const gb = params.get('groupBy');
      if (gb === 'none' || gb === 'shell' || gb === 'category') state.groupBy = gb;
    } else if (params.has('groups')) {
      state.groupBy = params.get('groups') === '0' ? 'none' : 'shell';
    }
    if (params.has('heatmap')) state.heatmap = params.get('heatmap') === '1';
    if (params.has('tests')) state.showInternal = params.get('tests') === '1';
    if (params.has('hide')) {
      state.hiddenIds = new Set(params.get('hide').split(',').map((s) => s.trim()).filter(Boolean));
    }
    if (params.has('depth')) state.depth = Number(params.get('depth')) || 0;
    if (params.has('focus') && NODE_BY_ID.has(params.get('focus'))) {
      state.selectedId = params.get('focus');
    }
  }

  function writeHashState() {
    const params = new URLSearchParams();
    if (state.mode === 'view' && state.view) params.set('view', state.view);
    else if (state.mode === 'component' && state.component) {
      params.set('component', state.component);
      if (state.componentDirection !== 'both') params.set('cdir', state.componentDirection);
    } else {
      params.set('mode', 'all');
    }
    if (state.direction !== 'TD') params.set('dir', state.direction);
    if (state.preset !== 'slice-engineering') params.set('preset', state.preset);
    if (state.hideServices) params.set('services', '0');
    if (state.hideVisual) params.set('visual', '0');
    if (!state.includeLazy) params.set('lazy', '0');
    if (state.groupBy !== 'shell') params.set('groupBy', state.groupBy);
    if (state.heatmap) params.set('heatmap', '1');
    if (state.showInternal) params.set('tests', '1');
    if (state.hiddenIds.size > 0) params.set('hide', [...state.hiddenIds].join(','));
    if (state.depth > 0) params.set('depth', String(state.depth));
    if (state.selectedId) params.set('focus', state.selectedId);
    const nextHash = '#' + params.toString();
    if (window.location.hash !== nextHash) {
      try { history.replaceState(null, '', nextHash); } catch { /* file:// fallback */ }
    }
  }

  function resolveRouteDisplayLabel(r) {
    const shellNode = NODE_BY_ID.get(r.component);
    const lazyMatch = shellNode?.multiRouteTargets?.find((t) => t.path === r.path);
    if (lazyMatch) {
      return r.path + ' → ' + lazyMatch.component + ' (via ' + r.component + ')';
    }
    if (r.parentComponent) {
      return r.path + ' → ' + r.component + ' (via ' + r.parentComponent + ')';
    }
    return r.path + ' → ' + r.component;
  }

  function populateScopeSelect() {
    const opts = ['<option value="all">All Routes &amp; Components</option>'];
    const visibleRoutes = FULL_GRAPH.routes.filter((r) => state.showInternal || !r.isInternal);
    if (visibleRoutes.length > 0) {
      opts.push('<optgroup label="Views / Routes">');
      for (const r of visibleRoutes) {
        opts.push('<option value="view:' + esc(r.path) + '">' + esc(resolveRouteDisplayLabel(r)) + '</option>');
      }
      opts.push('</optgroup>');
    }
    const comps = FULL_GRAPH.nodes.filter((n) => n.kind !== 'route' && n.kind !== 'dynamic' && (state.showInternal || !n.isInternal));
    if (comps.length > 0) {
      opts.push('<optgroup label="Components">');
      for (const c of comps) {
        opts.push('<option value="comp:' + esc(c.id) + '">' + esc(c.name) + ' (' + esc(c.category) + ')</option>');
      }
      opts.push('</optgroup>');
    }
    el.scopeSelect.innerHTML = opts.join('');
  }

  function syncToolbarUi() {
    if (state.mode === 'view' && state.view) el.scopeSelect.value = 'view:' + state.view;
    else if (state.mode === 'component' && state.component) el.scopeSelect.value = 'comp:' + state.component;
    else el.scopeSelect.value = 'all';

    if (el.chkServices) el.chkServices.checked = !state.hideServices;
    if (el.chkVisual) el.chkVisual.checked = !state.hideVisual;
    if (el.chkLazy) el.chkLazy.checked = state.includeLazy;
    if (el.rowTests && el.chkTests) {
      const hasInternal = (FULL_GRAPH.meta.internalCount || 0) > 0;
      el.rowTests.style.display = hasInternal ? '' : 'none';
      el.chkTests.checked = state.showInternal;
    }
    if (el.groupSelect) el.groupSelect.value = state.groupBy;
    if (el.depthSelect) el.depthSelect.value = String(state.depth || 0);
    if (el.chkHeatmap) el.chkHeatmap.checked = state.heatmap;

    let activeFilterCount = 0;
    if (state.hideServices) activeFilterCount++;
    if (state.hideVisual) activeFilterCount++;
    if (!state.includeLazy) activeFilterCount++;
    if (state.showInternal) activeFilterCount++;
    if (state.groupBy !== 'shell') activeFilterCount++;
    if (state.depth > 0) activeFilterCount++;
    if (state.heatmap) activeFilterCount++;
    if (el.btnFilters) {
      el.btnFilters.classList.toggle('active', activeFilterCount > 0);
      el.btnFilters.innerHTML = activeFilterCount > 0 ? ('<span>Filters · ' + activeFilterCount + '</span>') : '<span>Filters</span>';
    }

    if (el.btnHidden) {
      el.btnHidden.style.display = state.hiddenIds.size > 0 ? '' : 'none';
      el.btnHidden.textContent = 'Hidden (' + state.hiddenIds.size + ')';
    }
    el.dirTd.classList.toggle('active', state.direction === 'TD');
    el.dirLr.classList.toggle('active', state.direction === 'LR');
    if (el.presetSelect) el.presetSelect.value = state.preset;
    document.documentElement.dataset.style = state.style;
    document.documentElement.dataset.preset = state.preset;
    document.documentElement.dataset.theme = state.theme;
    if (el.themeLabel) el.themeLabel.textContent = state.theme === 'dark' ? 'Light' : 'Dark';
    el.btnExpand.style.display = state.collapsed.size > 0 ? '' : 'none';

    const issueCount = (FULL_GRAPH.meta.cycleCount || 0) + (FULL_GRAPH.meta.dynamicBuildCount || 0) + (FULL_GRAPH.meta.orphanCount || 0);
    if (issueCount > 0) {
      el.btnHealth.style.display = '';
      el.btnHealth.textContent = 'Health (' + issueCount + ')';
      el.btnHealth.classList.toggle('danger', FULL_GRAPH.meta.cycleCount > 0);
      el.btnHealth.classList.toggle('warn', FULL_GRAPH.meta.cycleCount === 0 && issueCount > 0);
    }

    renderBreadcrumb();
  }

  function currentScopeLabel() {
    if (state.mode === 'view' && state.view) return state.view;
    if (state.mode === 'component' && state.component) return state.component;
    return 'All';
  }

  function renderBreadcrumb() {
    if (!el.breadcrumbBar) return;
    if (state.mode === 'all' && state.drillHistory.length === 0) {
      el.breadcrumbBar.classList.remove('show');
      el.breadcrumbBar.innerHTML = '';
      return;
    }
    const crumbs = [{ label: 'All', idx: -1 }];
    state.drillHistory.forEach((entry, idx) => {
      crumbs.push({ label: entry.label, idx });
    });
    const curLabel = currentScopeLabel();
    if (crumbs[crumbs.length - 1]?.label !== curLabel) {
      crumbs.push({ label: curLabel, idx: state.drillHistory.length, current: true });
    } else if (crumbs.length > 0) {
      crumbs[crumbs.length - 1].current = true;
    }
    el.breadcrumbBar.innerHTML = crumbs.map((c, i) => (
      (i > 0 ? '<span class="crumb-sep">/</span>' : '') +
      '<button type="button" class="crumb-btn' + (c.current ? ' current' : '') + '" data-crumb-idx="' + c.idx + '">' + esc(c.label) + '</button>'
    )).join('');
    el.breadcrumbBar.classList.add('show');
  }

  function drillIntoNode(nodeId) {
    const node = NODE_BY_ID.get(nodeId);
    if (!node || node.kind === 'dynamic') return;
    if (state.mode !== 'all') {
      const prevLabel = currentScopeLabel();
      const last = state.drillHistory[state.drillHistory.length - 1];
      if (!last || last.label !== prevLabel) {
        state.drillHistory.push({
          mode: state.mode,
          view: state.view,
          component: state.component,
          componentDirection: state.componentDirection,
          label: prevLabel
        });
      }
    }
    state.showHealthDrawer = false;
    state.showHiddenDrawer = false;
    state.collapsed.clear();
    if (node.kind === 'route') {
      state.mode = 'view';
      state.view = node.name;
      state.component = '';
      state.selectedId = null;
    } else {
      state.mode = 'component';
      state.component = node.id;
      state.componentDirection = 'downstream';
      state.view = '';
      state.selectedId = node.id;
    }
    showToast('Focused: ' + node.label);
    rebuildAndRender(true);
  }

  function isNodeManuallyHidden(node) {
    if (!node || state.hiddenIds.size === 0) return false;
    return state.hiddenIds.has(node.id) || (node.name && state.hiddenIds.has(node.name));
  }

  function sliceActiveGraph() {
    const maxDepth = state.depth > 0 ? state.depth : Infinity;
    const forceKeep = new Set();
    const includedNodes = new Set();
    const includedEdgeIds = new Set();

    const allowed = (node) => {
      if (!node) return false;
      if (forceKeep.has(node.id)) return true;
      if (isNodeManuallyHidden(node)) return false;
      if (!state.showInternal && node.isInternal) return false;
      if (state.hideServices && node.kind === 'service') return false;
      if (state.hideVisual && node.kind === 'visual') return false;
      return true;
    };

    if (state.mode === 'view' && state.view) {
      const route = FULL_GRAPH.routes.find((r) => r.path === state.view);
      if (route) {
        forceKeep.add(route.id);
        if (route.parentComponent) forceKeep.add(route.parentComponent);
        if (NODE_BY_ID.has(route.component)) forceKeep.add(route.component);
        const queue = [{ id: route.id, d: 0 }];
        includedNodes.add(route.id);
        while (queue.length > 0) {
          const { id, d } = queue.shift();
          if (d >= maxDepth) continue;
          if (state.collapsed.has(id) && id !== route.id) continue;
          const outEdges = OUT_ALL.get(id) || [];
          const shellHasMatchingLazy = (id === route.parentComponent || id === route.component) &&
            outEdges.some((e) => e.kind === 'lazy-route' && e.label === route.path);

          for (const e of outEdges) {
            if (e.kind === 'lazy-route') {
              if (shellHasMatchingLazy) {
                if (e.label !== route.path) continue;
              } else if (!state.includeLazy) {
                continue;
              }
            }
            if (!allowed(NODE_BY_ID.get(e.to))) continue;
            includedEdgeIds.add(e.id);
            if (!includedNodes.has(e.to)) {
              includedNodes.add(e.to);
              queue.push({ id: e.to, d: d + 1 });
            }
          }
        }
      }
    } else if (state.mode === 'component' && state.component && NODE_BY_ID.has(state.component)) {
      const targetId = state.component;
      forceKeep.add(targetId);
      includedNodes.add(targetId);

      if (state.componentDirection === 'downstream' || state.componentDirection === 'both') {
        const queue = [{ id: targetId, d: 0 }];
        const seen = new Set([targetId]);
        while (queue.length > 0) {
          const { id, d } = queue.shift();
          if (d >= maxDepth) continue;
          if (state.collapsed.has(id) && id !== targetId) continue;
          for (const e of OUT_ALL.get(id) || []) {
            if (e.kind === 'lazy-route' && !state.includeLazy) continue;
            if (!allowed(NODE_BY_ID.get(e.to))) continue;
            includedEdgeIds.add(e.id);
            includedNodes.add(e.to);
            if (!seen.has(e.to)) { seen.add(e.to); queue.push({ id: e.to, d: d + 1 }); }
          }
        }
      }

      if (state.componentDirection === 'upstream' || state.componentDirection === 'both') {
        const queue = [{ id: targetId, d: 0 }];
        const seen = new Set([targetId]);
        while (queue.length > 0) {
          const { id, d } = queue.shift();
          if (d >= maxDepth) continue;
          for (const e of IN_ALL.get(id) || []) {
            if (e.kind === 'lazy-route' && !state.includeLazy) continue;
            if (!allowed(NODE_BY_ID.get(e.from))) continue;
            includedEdgeIds.add(e.id);
            includedNodes.add(e.from);
            if (!seen.has(e.from)) { seen.add(e.from); queue.push({ id: e.from, d: d + 1 }); }
          }
        }
      }
    } else {
      const starts = FULL_GRAPH.routes.length > 0
        ? FULL_GRAPH.routes.map((r) => r.id)
        : FULL_GRAPH.nodes.filter((n) => n.kind !== 'dynamic' && n.inDegree === 0).map((n) => n.id);

      const queue = [];
      for (const id of starts) {
        if (!allowed(NODE_BY_ID.get(id))) continue;
        includedNodes.add(id);
        queue.push({ id, d: 0 });
      }
      while (queue.length > 0) {
        const { id, d } = queue.shift();
        if (d >= maxDepth) continue;
        if (state.collapsed.has(id)) continue;
        for (const e of OUT_ALL.get(id) || []) {
          if (e.kind === 'lazy-route' && !state.includeLazy) continue;
          if (!allowed(NODE_BY_ID.get(e.to))) continue;
          includedEdgeIds.add(e.id);
          if (!includedNodes.has(e.to)) {
            includedNodes.add(e.to);
            queue.push({ id: e.to, d: d + 1 });
          }
        }
      }
      // Prune route pills whose original target(s) were all filtered out (e.g. /404 -> NotFound when Visual is off)
      for (const r of FULL_GRAPH.routes) {
        if (!includedNodes.has(r.id)) continue;
        const origOut = OUT_ALL.get(r.id) || [];
        if (origOut.length === 0) continue;
        const hasVisibleOut = origOut.some((e) => includedEdgeIds.has(e.id) && includedNodes.has(e.to));
        if (!hasVisibleOut) includedNodes.delete(r.id);
      }

      if (FULL_GRAPH.routes.length === 0) {
        for (const n of FULL_GRAPH.nodes) { if (allowed(n)) includedNodes.add(n.id); }
        for (const e of FULL_GRAPH.edges) {
          if (e.kind === 'lazy-route' && !state.includeLazy) continue;
          if (includedNodes.has(e.from) && includedNodes.has(e.to)) includedEdgeIds.add(e.id);
        }
      }
    }

    const lazyOwner = new Map();
    if (state.groupBy === 'shell') {
      for (const e of FULL_GRAPH.edges) {
        if (e.kind === 'lazy-route' && includedEdgeIds.has(e.id) && !lazyOwner.has(e.to)) {
          lazyOwner.set(e.to, e.from);
        }
      }
    }

    const nodes = FULL_GRAPH.nodes
      .filter((n) => includedNodes.has(n.id))
      .map((n) => {
        const visibleOutCount = (OUT_ALL.get(n.id) || []).filter((e) => {
          if (e.kind === 'lazy-route' && !state.includeLazy) return false;
          return allowed(NODE_BY_ID.get(e.to));
        }).length;
        const owner = lazyOwner.get(n.id);
        let groupId;
        let groupLabel;
        let groupKind;
        if (state.groupBy === 'shell' && owner) {
          groupId = 'shell:' + owner;
          groupLabel = owner + ' lazy views';
          groupKind = 'shell';
        } else if (state.groupBy === 'category' && n.kind !== 'route' && n.kind !== 'dynamic' && n.category) {
          groupId = 'cat:' + n.category;
          groupLabel = n.category;
          groupKind = 'category';
        }
        return {
          ...n,
          groupId,
          groupLabel,
          groupKind,
          canCollapse: n.kind !== 'route' && visibleOutCount > 0,
          isCollapsed: state.collapsed.has(n.id),
          childCount: visibleOutCount
        };
      });

    const edges = FULL_GRAPH.edges.filter(
      (e) => includedEdgeIds.has(e.id) && includedNodes.has(e.from) && includedNodes.has(e.to)
    );

    return { nodes, edges };
  }

  function accentColorForKind(kind) {
    switch (kind) {
      case 'route': return 'var(--c-route)';
      case 'shell': return 'var(--c-shell)';
      case 'visual': return 'var(--c-visual)';
      case 'service': return 'var(--c-service)';
      case 'dynamic': return 'var(--c-dynamic)';
      default: return 'var(--c-comp)';
    }
  }

  function markerForEdge(edge, highlightRole) {
    if (highlightRole === 'upstream') return 'url(#arrow-up)';
    if (highlightRole === 'downstream') return 'url(#arrow-down)';
    if (edge.isCycle) return 'url(#arrow-cycle)';
    if (edge.kind === 'route') return 'url(#arrow-route)';
    if (edge.kind === 'lazy-route') return 'url(#arrow-shell)';
    if (edge.kind === 'service') return 'url(#arrow-service)';
    if (edge.kind === 'dynamic') return 'url(#arrow-dynamic)';
    return 'url(#arrow-default)';
  }

  function renderSvg() {
    el.layerGroups.innerHTML = '';
    el.layerEdges.innerHTML = '';
    el.layerNodes.innerHTML = '';
    if (el.layerOverlays) el.layerOverlays.innerHTML = '';

    const compCount = currentLayout.nodes.filter((n) => n.kind !== 'route' && n.kind !== 'dynamic').length;
    el.liveCounts.textContent = compCount + ' components · ' + currentLayout.edges.length + ' edges';
    el.emptyState.style.display = currentLayout.nodes.length === 0 ? '' : 'none';

    const groupsHtml = currentLayout.groups.map((g) => (
      '<g class="group-box">' +
        '<rect class="group-rect" x="' + g.x + '" y="' + g.y + '" width="' + g.width + '" height="' + g.height + '" rx="12" />' +
        '<text class="group-label" x="' + (g.x + 12) + '" y="' + (g.y + 18) + '">' + esc(g.label) + '</text>' +
      '</g>'
    )).join('');
    el.layerGroups.innerHTML = groupsHtml;

    const activePresetObj = getActivePresetObj();
    const isSketch = Boolean(activePresetObj?.sketch);
    const isDarkTheme = state.theme === 'dark';

    const edgeLabelsHtml = [];
    const edgesHtml = currentLayout.edges.map((e) => {
      const cls = 'edge-path kind-' + e.kind + (e.isCycle ? ' is-cycle' : '');
      const pathD = isSketch && Array.isArray(e.points) && e.points.length >= 2
        ? sketchPolylinePath(e.points, e.id)
        : e.svgPath;
      const labelText = e.isCycle ? 'cycle' : (e.label || '');
      if (labelText && e.labelPos) {
        const short = truncate(labelText, 24);
        const w = Math.max(36, short.length * 6.2 + 12);
        const lx = e.labelPos.x - w / 2;
        const ly = e.labelPos.y - 9;
        edgeLabelsHtml.push(
          '<g class="edge-label-group" data-edge-id="' + esc(e.id) + '">' +
            '<rect class="edge-label-bg" x="' + lx + '" y="' + ly + '" width="' + w + '" height="18" rx="4" />' +
            '<text class="edge-label-text" x="' + e.labelPos.x + '" y="' + (e.labelPos.y + 3.5) + '" text-anchor="middle">' + esc(short) + '</text>' +
          '</g>'
        );
      }
      return (
        '<g class="edge-group" data-edge-id="' + esc(e.id) + '" data-from="' + esc(e.from) + '" data-to="' + esc(e.to) + '">' +
          '<path class="' + cls + '" d="' + pathD + '" marker-end="' + markerForEdge(e, null) + '" />' +
        '</g>'
      );
    }).join('');
    el.layerEdges.innerHTML = edgesHtml;
    if (el.layerOverlays) el.layerOverlays.innerHTML = edgeLabelsHtml.join('');

    const isMinimal = state.style === 'minimal';
    const nodesHtml = currentLayout.nodes.map((n) => {
      const rx = n.kind === 'route' ? n.height / 2 : (activePresetObj?.cornerRadius ?? (isMinimal ? 10 : 7));
      const heat = state.heatmap && n.kind !== 'route' && n.kind !== 'dynamic' ? heatmapColorsFor(n.codeSize, isDarkTheme) : null;
      const accent = heat ? heat.stroke : accentColorForKind(n.kind);
      const maxTitleChars = Math.max(10, Math.floor((n.width - (heat ? 72 : (!isMinimal && n.isShared ? 56 : 30))) / 7.3));
      const maxSubChars = Math.max(16, Math.floor((n.width - 28) / 5.8));
      const titleText = truncate(n.label, maxTitleChars);
      const subBits = [n.sublabel];
      if (!isMinimal && !isSketch && !heat && n.codeSize > 0) subBits.push(fmtKb(n.codeSize));
      const subText = truncate(subBits.filter(Boolean).join(' · '), maxSubChars);

      let extraSvg = '';
      if (n.kind !== 'route' && !isSketch) {
        extraSvg += '<rect class="node-accent" x="' + (n.x + 6) + '" y="' + (n.y + 8) + '" width="4" height="' + (n.height - 16) + '" fill="' + accent + '" />';
      }
      if (n.kind === 'service' && !isSketch && !heat) {
        extraSvg += '<rect class="node-inner-frame" x="' + (n.x + 3.5) + '" y="' + (n.y + 3.5) + '" width="' + (n.width - 7) + '" height="' + (n.height - 7) + '" rx="6" fill="none" stroke="var(--c-service)" stroke-opacity="0.35" stroke-width="1" />';
      }
      if (heat && n.codeSize > 0) {
        const kbTxt = fmtKb(n.codeSize);
        const bw = Math.max(40, kbTxt.length * 6.2 + 10);
        const bx = n.x + n.width - bw - 6;
        const by = n.y + 6;
        extraSvg +=
          '<rect x="' + bx + '" y="' + by + '" width="' + bw + '" height="15" rx="7.5" fill="' + heat.badgeBg + '" />' +
          '<text x="' + (bx + bw / 2) + '" y="' + (by + 10.5) + '" text-anchor="middle" font-family="var(--font-mono)" font-size="9" font-weight="700" fill="' + heat.badgeText + '">' + esc(kbTxt) + '</text>';
      } else if (n.isShared && n.kind !== 'route') {
        const bx = n.x + n.width - 34;
        const by = n.y + 7;
        extraSvg +=
          '<rect class="node-badge-pill" x="' + bx + '" y="' + by + '" width="26" height="16" rx="8" />' +
          '<text class="node-badge-text" x="' + (bx + 13) + '" y="' + (by + 11) + '" text-anchor="middle">×' + n.inDegree + '</text>';
      }
      if (n.canCollapse) {
        const cx = state.direction === 'LR' ? n.x + n.width : n.x + n.width / 2;
        const cy = state.direction === 'LR' ? n.y + n.height / 2 : n.y + n.height;
        const sym = n.isCollapsed ? ('+' + n.childCount) : '−';
        extraSvg +=
          '<g class="collapse-btn" data-collapse-id="' + esc(n.id) + '">' +
            '<circle cx="' + cx + '" cy="' + cy + '" r="' + (n.isCollapsed ? 11 : 9) + '" />' +
            '<text x="' + cx + '" y="' + cy + '">' + esc(sym) + '</text>' +
          '</g>';
      }

      const textX = n.kind === 'route' ? n.x + n.width / 2 : (isMinimal || isSketch ? n.x + 14 : n.x + 18);
      const anchor = n.kind === 'route' ? 'middle' : 'start';
      const titleY = n.kind === 'route' ? n.y + n.height / 2 + 4.5 : n.y + 24;
      const collapsedClass = n.isCollapsed ? ' is-collapsed' : '';
      const heatBoxStyle = heat ? (' style="fill:' + heat.fill + ';stroke:' + heat.stroke + ';stroke-width:1.8"') : '';
      const heatTitleStyle = heat ? (' style="fill:' + heat.text + '"') : '';
      const boxSvg = isSketch && n.kind !== 'route'
        ? '<rect class="node-box" x="' + n.x + '" y="' + n.y + '" width="' + n.width + '" height="' + n.height + '" rx="' + rx + '" style="' + (heat ? 'fill:' + heat.fill + ';' : '') + 'stroke:none" />' +
          '<path class="node-sketch-stroke" d="' + sketchRectStrokePath(n.x, n.y, n.width, n.height, n.id, 2) + '" stroke="' + accent + '" stroke-width="1.5" />'
        : '<rect class="node-box" x="' + n.x + '" y="' + n.y + '" width="' + n.width + '" height="' + n.height + '" rx="' + rx + '"' + heatBoxStyle + ' />';

      return (
        '<g class="node-group kind-' + n.kind + collapsedClass + '" data-node-id="' + esc(n.id) + '">' +
          '<title>' + esc(n.label + (n.file ? ' (' + n.file + ')' : '') + ' · Double-click to focus · Shift+Click to hide') + '</title>' +
          boxSvg +
          extraSvg +
          '<text class="node-title" x="' + textX + '" y="' + titleY + '" text-anchor="' + anchor + '"' + heatTitleStyle + '>' + esc(titleText) + '</text>' +
          (n.kind === 'route' ? '' : '<text class="node-sub" x="' + textX + '" y="' + (n.y + 42) + '">' + esc(subText) + '</text>') +
        '</g>'
      );
    }).join('');
    el.layerNodes.innerHTML = nodesHtml;

    applyLineageHighlight();
    renderMinimap();
  }

  function computeLineage(focusId) {
    const upNodes = new Set();
    const downNodes = new Set();
    const upEdges = new Set();
    const downEdges = new Set();

    const outAdj = new Map();
    const inAdj = new Map();
    for (const e of currentLayout.edges) {
      if (!outAdj.has(e.from)) outAdj.set(e.from, []);
      outAdj.get(e.from).push(e);
      if (!inAdj.has(e.to)) inAdj.set(e.to, []);
      inAdj.get(e.to).push(e);
    }

    const qDown = [focusId];
    const seenDown = new Set([focusId]);
    while (qDown.length) {
      const curr = qDown.shift();
      for (const e of outAdj.get(curr) || []) {
        downEdges.add(e.id);
        downNodes.add(e.to);
        if (!seenDown.has(e.to)) { seenDown.add(e.to); qDown.push(e.to); }
      }
    }

    const qUp = [focusId];
    const seenUp = new Set([focusId]);
    while (qUp.length) {
      const curr = qUp.shift();
      for (const e of inAdj.get(curr) || []) {
        upEdges.add(e.id);
        upNodes.add(e.from);
        if (!seenUp.has(e.from)) { seenUp.add(e.from); qUp.push(e.from); }
      }
    }

    return { upNodes, downNodes, upEdges, downEdges };
  }

  function applyLineageHighlight() {
    const focusId = state.hoveredId || state.selectedId;
    const nodeEls = el.layerNodes.querySelectorAll('.node-group');
    const edgeEls = el.layerEdges.querySelectorAll('.edge-group');
    const labelEls = el.layerOverlays ? el.layerOverlays.querySelectorAll('.edge-label-group') : [];
    const edgeById = new Map(currentLayout.edges.map((e) => [e.id, e]));

    if (!focusId || !currentLayout.nodes.some((n) => n.id === focusId)) {
      nodeEls.forEach((g) => g.classList.remove('is-selected', 'is-upstream', 'is-downstream', 'is-dimmed'));
      edgeEls.forEach((g) => {
        g.classList.remove('is-upstream', 'is-downstream', 'is-dimmed');
        const e = edgeById.get(g.dataset.edgeId);
        if (e) g.querySelector('path')?.setAttribute('marker-end', markerForEdge(e, null));
      });
      labelEls.forEach((g) => g.classList.remove('is-upstream', 'is-downstream', 'is-dimmed'));
      return;
    }

    const { upNodes, downNodes, upEdges, downEdges } = computeLineage(focusId);

    nodeEls.forEach((g) => {
      const id = g.dataset.nodeId;
      g.classList.toggle('is-selected', id === state.selectedId || id === focusId);
      g.classList.toggle('is-upstream', id !== focusId && upNodes.has(id));
      g.classList.toggle('is-downstream', id !== focusId && downNodes.has(id));
      g.classList.toggle('is-dimmed', id !== focusId && !upNodes.has(id) && !downNodes.has(id));
    });

    edgeEls.forEach((g) => {
      const eid = g.dataset.edgeId;
      const isUp = upEdges.has(eid);
      const isDown = downEdges.has(eid);
      g.classList.toggle('is-upstream', isUp && !isDown);
      g.classList.toggle('is-downstream', isDown);
      g.classList.toggle('is-dimmed', !isUp && !isDown);
      const e = edgeById.get(eid);
      if (e) {
        const role = isDown ? 'downstream' : (isUp ? 'upstream' : null);
        g.querySelector('path')?.setAttribute('marker-end', markerForEdge(e, role));
      }
    });
    labelEls.forEach((g) => {
      const eid = g.dataset.edgeId;
      const isUp = upEdges.has(eid);
      const isDown = downEdges.has(eid);
      g.classList.toggle('is-upstream', isUp && !isDown);
      g.classList.toggle('is-downstream', isDown);
      g.classList.toggle('is-dimmed', !isUp && !isDown);
    });
  }

  function applyTransform() {
    el.viewport.setAttribute(
      'transform',
      'translate(' + transform.x + ',' + transform.y + ') scale(' + transform.scale + ')'
    );
    el.zoomPct.textContent = Math.round(transform.scale * 100) + '%';
    updateMinimapViewport();
  }

  function fitToScreen() {
    const rect = el.canvasWrap.getBoundingClientRect();
    const w = Math.max(1, currentLayout.width);
    const h = Math.max(1, currentLayout.height);
    const pad = 28;
    const scale = Math.min(1.25, Math.max(0.18, Math.min((rect.width - pad * 2) / w, (rect.height - pad * 2) / h)));
    transform.scale = scale;
    transform.x = (rect.width - w * scale) / 2;
    transform.y = Math.max(16, (rect.height - h * scale) / 2);
    applyTransform();
  }

  function centerOnNode(nodeId) {
    const node = currentLayout.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const rect = el.canvasWrap.getBoundingClientRect();
    transform.scale = Math.max(transform.scale, 0.9);
    transform.x = rect.width / 2 - (node.x + node.width / 2) * transform.scale;
    transform.y = rect.height / 2 - (node.y + node.height / 2) * transform.scale;
    applyTransform();
  }

  function renderMinimap() {
    const w = Math.max(100, currentLayout.width);
    const h = Math.max(100, currentLayout.height);
    el.minimapSvg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    const rects = currentLayout.nodes.map((n) => (
      '<rect x="' + n.x + '" y="' + n.y + '" width="' + n.width + '" height="' + n.height + '" rx="4" fill="' + accentColorForKind(n.kind) + '" fill-opacity="0.7" />'
    )).join('');
    el.minimapSvg.innerHTML = rects + '<rect id="minimap-vp" class="minimap-viewport" x="0" y="0" width="10" height="10" />';
    updateMinimapViewport();
  }

  function updateMinimapViewport() {
    const vp = document.getElementById('minimap-vp');
    if (!vp) return;
    const rect = el.canvasWrap.getBoundingClientRect();
    const vx = -transform.x / transform.scale;
    const vy = -transform.y / transform.scale;
    const vw = rect.width / transform.scale;
    const vh = rect.height / transform.scale;
    vp.setAttribute('x', String(vx));
    vp.setAttribute('y', String(vy));
    vp.setAttribute('width', String(Math.max(20, vw)));
    vp.setAttribute('height', String(Math.max(20, vh)));
  }

  function renderInspector() {
    if (state.showHiddenDrawer) {
      renderHiddenInspector();
      return;
    }
    if (state.showHealthDrawer) {
      renderHealthInspector();
      return;
    }
    const node = state.selectedId ? NODE_BY_ID.get(state.selectedId) : null;
    if (!node) {
      el.inspector.classList.add('hidden');
      return;
    }
    el.inspector.classList.remove('hidden');
    el.inspKind.textContent = node.category + (node.isMultiRouteHandler ? ' · Shell' : '');
    el.inspTitle.textContent = node.label;
    el.inspFile.textContent = node.file || '';

    const sections = [];

    sections.push(
      '<div class="stats-row">' +
        '<div class="stat-box"><div class="stat-val">' + node.inDegree + '</div><div class="stat-lbl">Used by</div></div>' +
        '<div class="stat-box"><div class="stat-val">' + node.outDegree + '</div><div class="stat-lbl">Builds</div></div>' +
        '<div class="stat-box"><div class="stat-val">' + (node.codeSize > 0 ? fmtKb(node.codeSize) : '—') + '</div><div class="stat-lbl">Code size</div></div>' +
      '</div>'
    );

    const actions = [];
    if (node.kind === 'route') {
      actions.push('<button class="ctrl-btn" data-action="scope-view" data-val="' + esc(node.name) + '">Isolate view</button>');
    } else if (node.kind !== 'dynamic') {
      actions.push('<button class="ctrl-btn" data-action="scope-comp" data-val="' + esc(node.id) + '" data-dir="both">Neighborhood</button>');
      actions.push('<button class="ctrl-btn" data-action="scope-comp" data-val="' + esc(node.id) + '" data-dir="downstream">Downstream</button>');
      actions.push('<button class="ctrl-btn" data-action="scope-comp" data-val="' + esc(node.id) + '" data-dir="upstream">Upstream</button>');
    }
    actions.push('<button class="ctrl-btn warn" data-action="hide-node" data-val="' + esc(node.id) + '">Hide from diagram</button>');
    if (node.file) {
      actions.push('<button class="ctrl-btn" data-action="copy-text" data-val="' + esc(node.file) + '">Copy path</button>');
    }
    sections.push('<div class="insp-actions">' + actions.join('') + '</div>');

    if (node.routes && node.routes.length > 0 && node.kind !== 'route') {
      sections.push(
        '<div class="insp-section"><h4>Reachable from Routes (' + node.routes.length + ')</h4>' +
        '<div class="chip-list">' +
        node.routes.map((r) => '<button class="chip" data-action="scope-view" data-val="' + esc(r) + '">' + esc(r) + '</button>').join('') +
        '</div></div>'
      );
    }

    if (node.usedBy && node.usedBy.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>Used By (' + node.usedBy.length + ')</h4>' +
        '<div class="chip-list">' +
        node.usedBy.map((id) => {
          const target = NODE_BY_ID.get(id);
          return '<button class="chip" data-action="select-node" data-val="' + esc(id) + '">' + esc(target ? target.label : id) + '</button>';
        }).join('') +
        '</div></div>'
      );
    }

    if (node.directDeps && node.directDeps.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>Builds / Uses (' + node.directDeps.length + ')</h4>' +
        '<div class="chip-list">' +
        node.directDeps.map((id) => '<button class="chip" data-action="select-node" data-val="' + esc(id) + '">' + esc(id) + '</button>').join('') +
        '</div></div>'
      );
    }

    if (node.multiRouteTargets && node.multiRouteTargets.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>MultiRoute Lazy Sub-Views (' + node.multiRouteTargets.length + ')</h4>' +
        '<div class="chip-list">' +
        node.multiRouteTargets.map((t) => '<button class="chip" data-action="select-node" data-val="' + esc(t.component) + '">' + esc(t.path + ' → ' + t.component) + '</button>').join('') +
        '</div></div>'
      );
    }

    if (node.props && node.props.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>static props (' + node.props.length + ')</h4>' +
        '<table class="props-table"><thead><tr><th>Prop</th><th>Type</th><th>Default</th></tr></thead><tbody>' +
        node.props.map((p) => (
          '<tr><td><code>' + esc(p.name) + (p.required ? '*' : '') + '</code></td>' +
          '<td><code>' + esc(p.type) + '</code></td>' +
          '<td><code>' + esc(p.default === undefined ? '—' : JSON.stringify(p.default)) + '</code></td></tr>'
        )).join('') +
        '</tbody></table></div>'
      );
    }

    const emits = node.events?.emits || [];
    const listens = node.events?.listens || [];
    if (emits.length > 0 || listens.length > 0) {
      let evHtml = '<div class="insp-section"><h4>Events</h4>';
      if (emits.length > 0) {
        evHtml += '<div class="chip-list" style="margin-bottom:6px">' +
          emits.map((e) => '<span class="chip static emit">↑ ' + esc(e) + '</span>').join('') +
          '</div>';
      }
      if (listens.length > 0) {
        evHtml += '<div class="chip-list">' +
          listens.map((e) => '<span class="chip static listen">↓ ' + esc(e) + '</span>').join('') +
          '</div>';
      }
      evHtml += '</div>';
      sections.push(evHtml);
    }

    if (node.dynamicCalls && node.dynamicCalls.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>Dynamic slice.build() Calls</h4>' +
        '<div class="chip-list">' +
        node.dynamicCalls.map((c) => '<span class="chip static warn">L' + esc(c.line || '?') + ': ' + esc(c.snippet) + '</span>').join('') +
        '</div></div>'
      );
    }

    el.inspBody.innerHTML = sections.join('');
  }

  function renderHealthInspector() {
    el.inspector.classList.remove('hidden');
    el.inspKind.textContent = 'Architecture Health';
    el.inspTitle.textContent = FULL_GRAPH.meta.projectName;
    el.inspFile.textContent = FULL_GRAPH.meta.componentCount + ' components · ' + FULL_GRAPH.meta.routeCount + ' routes';

    const sections = [];
    if (FULL_GRAPH.cycles.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>Dependency Cycles (' + FULL_GRAPH.cycles.length + ')</h4>' +
        FULL_GRAPH.cycles.map((c) => (
          '<div class="chip-list" style="margin-bottom:6px">' +
          c.map((id) => '<button class="chip warn" data-action="scope-comp" data-val="' + esc(id) + '" data-dir="both">' + esc(id) + '</button>').join(' → ') +
          '</div>'
        )).join('') +
        '</div>'
      );
    }
    const dynNodes = FULL_GRAPH.nodes.filter((n) => n.kind === 'dynamic');
    if (dynNodes.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>Dynamic Builds (' + dynNodes.length + ')</h4>' +
        '<div class="chip-list">' +
        dynNodes.map((d) => '<button class="chip warn" data-action="select-node" data-val="' + esc(d.usedBy[0] || d.id) + '">' + esc((d.usedBy[0] || '') + ' · ' + d.label) + '</button>').join('') +
        '</div></div>'
      );
    }
    if (FULL_GRAPH.orphans.length > 0) {
      sections.push(
        '<div class="insp-section"><h4>Orphan Components (' + FULL_GRAPH.orphans.length + ')</h4>' +
        '<div class="chip-list">' +
        FULL_GRAPH.orphans.map((id) => '<button class="chip" data-action="scope-comp" data-val="' + esc(id) + '" data-dir="both">' + esc(id) + '</button>').join('') +
        '</div></div>'
      );
    }
    el.inspBody.innerHTML = sections.join('') || '<p>No architecture issues detected.</p>';
  }

  function renderHiddenInspector() {
    el.inspector.classList.remove('hidden');
    el.inspKind.textContent = 'Visibility Filter';
    el.inspTitle.textContent = 'Hidden Items (' + state.hiddenIds.size + ')';
    el.inspFile.textContent = 'Excluded from canvas and all exports';
    const items = [...state.hiddenIds];
    if (!items.length) {
      el.inspBody.innerHTML = '<p>No hidden items. Shift+Click any node or use "Hide from diagram" to exclude it.</p>';
      return;
    }
    el.inspBody.innerHTML =
      '<div class="insp-actions"><button class="ctrl-btn active" data-action="restore-all">Restore all (' + items.length + ')</button></div>' +
      '<div class="insp-section"><h4>Click an item to restore</h4><div class="chip-list">' +
      items.map((id) => {
        const n = NODE_BY_ID.get(id);
        return '<button class="chip" data-action="unhide-node" data-val="' + esc(id) + '">+ ' + esc(n ? n.label : id) + '</button>';
      }).join('') +
      '</div></div>';
  }

  function buildMermaidFromCurrent() {
    const dir = state.direction === 'LR' ? 'LR' : 'TD';
    const lines = ['flowchart ' + dir];
    const ids = new Map();
    currentViewGraph.nodes.forEach((n, i) => ids.set(n.id, 'n' + i));
    for (const n of currentViewGraph.nodes) {
      const id = ids.get(n.id);
      const lbl = String(n.label).replace(/"/g, '&quot;');
      if (n.kind === 'route') lines.push('  ' + id + '(["' + lbl + '"])');
      else if (n.kind === 'shell') lines.push('  ' + id + '[["' + lbl + '"]]');
      else if (n.kind === 'service') lines.push('  ' + id + '[("' + lbl + '")]');
      else if (n.kind === 'visual') lines.push('  ' + id + '("' + lbl + '")');
      else if (n.kind === 'dynamic') lines.push('  ' + id + '{{"' + lbl + '"}}');
      else lines.push('  ' + id + '["' + lbl + '"]');
    }
    for (const e of currentViewGraph.edges) {
      const a = ids.get(e.from);
      const b = ids.get(e.to);
      if (!a || !b) continue;
      if (e.kind === 'route') lines.push('  ' + a + ' ==> ' + b);
      else if (e.kind === 'lazy-route') lines.push('  ' + a + ' -.->|"' + (e.label || 'lazy') + '"| ' + b);
      else if (e.kind === 'service') lines.push('  ' + a + ' -.-> ' + b);
      else lines.push('  ' + a + ' --> ' + b);
    }
    return lines.join('\n') + '\n';
  }

  function buildStandaloneSvgString() {
    const cs = getComputedStyle(document.documentElement);
    const vars = [
      '--bg', '--surface', '--surface-raised', '--border', '--border-subtle', '--border-strong',
      '--text', '--text-secondary', '--text-muted', '--primary', '--primary-bright', '--primary-soft',
      '--secondary', '--warning', '--danger', '--c-route', '--c-route-bg', '--c-shell', '--c-shell-bg',
      '--c-comp', '--c-comp-bg', '--c-visual', '--c-visual-bg', '--c-service', '--c-service-bg',
      '--c-dynamic', '--c-dynamic-bg', '--c-cycle', '--c-edge', '--c-upstream', '--c-downstream'
    ];
    const varCss = ':root{' + vars.map((v) => v + ':' + cs.getPropertyValue(v).trim() + ';').join('') + '}';
    const styleText = document.querySelector('style').textContent;
    const w = Math.ceil(currentLayout.width);
    const h = Math.ceil(currentLayout.height);
    const clone = el.svg.cloneNode(true);
    clone.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    clone.setAttribute('width', String(w));
    clone.setAttribute('height', String(h));
    clone.setAttribute('data-style', state.style);
    clone.setAttribute('data-theme', document.documentElement.dataset.theme || 'dark');
    const vp = clone.querySelector('#viewport');
    vp.removeAttribute('transform');
    const bgRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bgRect.setAttribute('width', String(w));
    bgRect.setAttribute('height', String(h));
    bgRect.setAttribute('fill', cs.getPropertyValue('--bg').trim() || '#ffffff');
    clone.insertBefore(bgRect, clone.firstChild);
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    styleEl.textContent = varCss + '\n' + styleText;
    clone.insertBefore(styleEl, clone.firstChild);
    return new XMLSerializer().serializeToString(clone);
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function rebuildAndRender(shouldFit = true) {
    syncToolbarUi();
    currentViewGraph = sliceActiveGraph();
    currentLayout = computeLayout(currentViewGraph, { direction: state.direction });
    renderSvg();
    renderInspector();
    writeHashState();
    if (shouldFit) fitToScreen();
  }

  // --- Event listeners ---
  el.scopeSelect.addEventListener('change', () => {
    const val = el.scopeSelect.value;
    state.showHealthDrawer = false;
    state.showHiddenDrawer = false;
    state.drillHistory = [];
    state.collapsed.clear();
    if (val === 'all') {
      state.mode = 'all'; state.view = ''; state.component = '';
    } else if (val.startsWith('view:')) {
      state.mode = 'view'; state.view = val.slice(5); state.component = '';
    } else if (val.startsWith('comp:')) {
      state.mode = 'component'; state.component = val.slice(5); state.componentDirection = 'both'; state.view = '';
      state.selectedId = state.component;
    }
    rebuildAndRender(true);
  });

  if (el.btnFilters && el.filterPopover) {
    el.btnFilters.addEventListener('click', (e) => {
      e.stopPropagation();
      el.exportMenu.classList.remove('open');
      el.filterPopover.classList.toggle('open');
    });
    el.filterPopover.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => el.filterPopover.classList.remove('open'));
  }
  if (el.chkServices) el.chkServices.addEventListener('change', () => { state.hideServices = !el.chkServices.checked; rebuildAndRender(true); });
  if (el.chkVisual) el.chkVisual.addEventListener('change', () => { state.hideVisual = !el.chkVisual.checked; rebuildAndRender(true); });
  if (el.chkLazy) el.chkLazy.addEventListener('change', () => { state.includeLazy = el.chkLazy.checked; rebuildAndRender(true); });
  if (el.chkTests) {
    el.chkTests.addEventListener('change', () => {
      state.showInternal = el.chkTests.checked;
      populateScopeSelect();
      rebuildAndRender(true);
    });
  }
  if (el.groupSelect) el.groupSelect.addEventListener('change', () => { state.groupBy = el.groupSelect.value; rebuildAndRender(true); });
  if (el.chkHeatmap) el.chkHeatmap.addEventListener('change', () => { state.heatmap = el.chkHeatmap.checked; rebuildAndRender(false); });

  if (el.breadcrumbBar) {
    el.breadcrumbBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-crumb-idx]');
      if (!btn || btn.classList.contains('current')) return;
      const idx = Number(btn.dataset.crumbIdx);
      state.collapsed.clear();
      if (idx < 0) {
        state.mode = 'all'; state.view = ''; state.component = ''; state.drillHistory = []; state.selectedId = null;
      } else {
        const target = state.drillHistory[idx];
        if (!target) return;
        state.mode = target.mode;
        state.view = target.view;
        state.component = target.component;
        state.componentDirection = target.componentDirection;
        state.drillHistory = state.drillHistory.slice(0, idx);
        state.selectedId = target.mode === 'component' ? target.component : null;
      }
      rebuildAndRender(true);
    });
  }
  if (el.btnHidden) {
    el.btnHidden.addEventListener('click', () => {
      state.showHealthDrawer = false;
      state.showHiddenDrawer = !state.showHiddenDrawer;
      renderInspector();
    });
  }
  el.depthSelect.addEventListener('change', () => { state.depth = Number(el.depthSelect.value) || 0; rebuildAndRender(true); });
  function getActivePresetObj() {
    return PRESETS[state.preset] || PRESETS['slice-engineering'];
  }

  function buildFilterSummary() {
    const compCount = currentLayout.nodes.filter((n) => n.kind !== 'route' && n.kind !== 'dynamic').length;
    const scopeText = state.mode === 'view' && state.view
      ? 'View ' + state.view
      : state.mode === 'component' && state.component
        ? 'Component ' + state.component + ' (' + state.componentDirection + ')'
        : 'All Routes';
    const parts = [scopeText, compCount + ' components', currentLayout.edges.length + ' edges', state.direction];
    if (state.hideServices) parts.push('Services: off');
    if (state.hideVisual) parts.push('Visual: off');
    if (!state.includeLazy) parts.push('Lazy: off');
    if (state.groupBy === 'category') parts.push('Grouped: Category');
    if (state.heatmap) parts.push('Heatmap: KB');
    if (state.depth > 0) parts.push('Depth <= ' + state.depth);
    if (state.collapsed.size > 0) parts.push(state.collapsed.size + ' collapsed');
    if (state.hiddenIds.size > 0) parts.push(state.hiddenIds.size + ' hidden');
    return parts.join(' · ');
  }

  el.dirTd.addEventListener('click', () => { state.direction = 'TD'; rebuildAndRender(true); });
  el.dirLr.addEventListener('click', () => { state.direction = 'LR'; rebuildAndRender(true); });
  function applyPreset(presetId) {
    const p = PRESETS[presetId] || PRESETS['slice-engineering'];
    state.preset = p.id;
    state.style = p.style;
    state.theme = p.theme;
    try {
      localStorage.setItem('slice-diagram-preset', p.id);
      localStorage.setItem('slice-diagram-theme', p.theme);
      localStorage.setItem('slice-diagram-style', p.style);
    } catch { /* file:// storage optional */ }
    rebuildAndRender(false);
  }
  if (el.presetSelect) el.presetSelect.addEventListener('change', () => applyPreset(el.presetSelect.value));
  el.btnExpand.addEventListener('click', () => { state.collapsed.clear(); rebuildAndRender(true); });
  el.btnHealth.addEventListener('click', () => {
    state.showHiddenDrawer = false;
    state.showHealthDrawer = !state.showHealthDrawer;
    renderInspector();
  });

  function applyTheme(theme) {
    const resolved = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = resolved;
    state.theme = resolved;
    if (el.themeLabel) el.themeLabel.textContent = resolved === 'dark' ? 'Light' : 'Dark';
    try { localStorage.setItem('slice-diagram-theme', resolved); } catch { /* file:// storage optional */ }
    if (state.heatmap) renderSvg();
    else renderMinimap();
  }

  el.btnTheme.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  el.btnExport.addEventListener('click', (e) => {
    e.stopPropagation();
    if (el.filterPopover) el.filterPopover.classList.remove('open');
    const rect = el.btnExport.getBoundingClientRect();
    const alignLeft = rect.right < 220;
    el.exportMenu.style.left = alignLeft ? '0' : 'auto';
    el.exportMenu.style.right = alignLeft ? 'auto' : '0';
    el.exportMenu.classList.toggle('open');
  });
  document.addEventListener('click', () => el.exportMenu.classList.remove('open'));
  el.exportMenu.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-export]');
    if (!btn) return;
    const type = btn.dataset.export;
    const baseName = (FULL_GRAPH.meta.projectName || 'slice-architecture').replace(/[^a-z0-9-_]+/gi, '-');
    const activePreset = resolvePresetForExport(getActivePresetObj(), state.theme, PRESETS);
    const exportMeta = {
      projectName: FULL_GRAPH.meta.projectName || 'slice-app',
      title: (FULL_GRAPH.meta.projectName || 'Slice App') + (state.view ? ' · ' + state.view : state.component ? ' · ' + state.component : ''),
      filterSummary: buildFilterSummary(),
      heatmap: state.heatmap,
      theme: state.theme,
      allPresets: PRESETS
    };

    if (type === 'svg') {
      const svgStr = exportStandaloneSvg(currentLayout, activePreset, exportMeta);
      downloadBlob(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }), baseName + '-' + activePreset.id + '.svg');
      showToast('SVG downloaded (' + activePreset.label + ')');
    } else if (type === 'png' || type === 'copy-png') {
      const svgStr = exportStandaloneSvg(currentLayout, activePreset, exportMeta);
      const img = new Image();
      const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
      img.onload = () => {
        const maxDim = Math.max(img.width || 1, img.height || 1);
        const scale = maxDim > 4096 ? Math.max(1, Math.min(2, 8192 / maxDim)) : 2;
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(img.width * scale);
        canvas.height = Math.ceil(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = activePreset.colors.bg || '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        canvas.toBlob(async (blob) => {
          if (!blob) return;
          if (type === 'copy-png' && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
            try {
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
              showToast('PNG copied to clipboard (' + activePreset.label + ')');
              return;
            } catch { /* fall back to download */ }
          }
          downloadBlob(blob, baseName + '-' + activePreset.id + '.png');
          showToast(type === 'copy-png' ? 'Clipboard unavailable — PNG downloaded' : 'PNG downloaded (' + activePreset.label + ')');
        }, 'image/png');
      };
      img.src = url;
    } else if (type === 'drawio') {
      const xml = exportDrawioXml(currentLayout, activePreset, exportMeta);
      downloadBlob(new Blob([xml], { type: 'application/xml;charset=utf-8' }), baseName + '-' + activePreset.id + '.drawio');
      showToast('Draw.io diagram downloaded');
    } else if (type === 'excalidraw') {
      const jsonStr = exportExcalidrawJson(currentLayout, activePreset, exportMeta);
      downloadBlob(new Blob([jsonStr], { type: 'application/json;charset=utf-8' }), baseName + '-' + activePreset.id + '.excalidraw');
      showToast('Excalidraw diagram downloaded');
    } else if (type === 'd2') {
      const d2 = exportD2(currentViewGraph, activePreset, { direction: state.direction });
      try { await navigator.clipboard.writeText(d2); showToast('D2 copied to clipboard'); }
      catch { downloadBlob(new Blob([d2], { type: 'text/plain;charset=utf-8' }), baseName + '.d2'); showToast('D2 downloaded'); }
    } else if (type === 'mmd') {
      const mmd = buildMermaidFromCurrent();
      try { await navigator.clipboard.writeText(mmd); showToast('Mermaid copied to clipboard'); }
      catch { downloadBlob(new Blob([mmd], { type: 'text/plain;charset=utf-8' }), baseName + '.mmd'); showToast('Mermaid downloaded'); }
    } else if (type === 'json') {
      downloadBlob(new Blob([JSON.stringify(currentViewGraph, null, 2)], { type: 'application/json' }), baseName + '.json');
      showToast('Graph JSON downloaded');
    }
  });

  function renderSearchDropdown(query) {
    const q = query.trim().toLowerCase();
    if (!q) { el.searchDropdown.classList.remove('open'); return; }
    const hits = FULL_GRAPH.nodes
      .filter((n) => n.label.toLowerCase().includes(q) || (n.category || '').toLowerCase().includes(q))
      .slice(0, 12);
    if (!hits.length) {
      el.searchDropdown.innerHTML = '<div style="padding:10px;color:var(--text-subtle)">No matches</div>';
    } else {
      el.searchDropdown.innerHTML = hits.map((n) => (
        '<button type="button" class="search-item" data-search-id="' + esc(n.id) + '">' +
          '<span>' + esc(n.label) + '</span>' +
          '<span style="font-size:11px;color:var(--text-subtle)">' + esc(n.category) + '</span>' +
        '</button>'
      )).join('');
    }
    el.searchDropdown.classList.add('open');
  }

  el.searchInput.addEventListener('input', () => renderSearchDropdown(el.searchInput.value));
  el.searchInput.addEventListener('focus', () => renderSearchDropdown(el.searchInput.value));
  el.searchDropdown.addEventListener('click', (e) => {
    const item = e.target.closest('[data-search-id]');
    if (!item) return;
    const id = item.dataset.searchId;
    el.searchDropdown.classList.remove('open');
    el.searchInput.value = '';
    state.showHealthDrawer = false;
    state.selectedId = id;
    if (!currentLayout.nodes.some((n) => n.id === id)) {
      const node = NODE_BY_ID.get(id);
      if (node?.kind === 'route') { state.mode = 'view'; state.view = node.name; state.component = ''; }
      else { state.mode = 'component'; state.component = id; state.componentDirection = 'both'; state.view = ''; }
      rebuildAndRender(true);
    } else {
      applyLineageHighlight();
      renderInspector();
      centerOnNode(id);
      writeHashState();
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) el.searchDropdown.classList.remove('open');
  });

  el.layerNodes.addEventListener('mouseover', (e) => {
    const g = e.target.closest('.node-group');
    const id = g ? g.dataset.nodeId : null;
    if (id !== state.hoveredId) { state.hoveredId = id; applyLineageHighlight(); }
  });
  el.layerNodes.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget || !e.relatedTarget.closest?.('.node-group')) {
      if (state.hoveredId !== null) { state.hoveredId = null; applyLineageHighlight(); }
    }
  });
  el.layerNodes.addEventListener('click', (e) => {
    const colBtn = e.target.closest('[data-collapse-id]');
    if (colBtn) {
      e.stopPropagation();
      const cid = colBtn.dataset.collapseId;
      if (state.collapsed.has(cid)) state.collapsed.delete(cid);
      else state.collapsed.add(cid);
      rebuildAndRender(false);
      return;
    }
    const g = e.target.closest('.node-group');
    if (g) {
      e.stopPropagation();
      const clickedId = g.dataset.nodeId;
      if (e.shiftKey && clickedId) {
        state.hiddenIds.add(clickedId);
        if (state.selectedId === clickedId) state.selectedId = null;
        showToast('Hidden: ' + (NODE_BY_ID.get(clickedId)?.label || clickedId));
        rebuildAndRender(false);
        return;
      }
      state.showHealthDrawer = false;
      state.showHiddenDrawer = false;
      state.selectedId = clickedId;
      applyLineageHighlight();
      renderInspector();
      writeHashState();
    }
  });
  el.layerNodes.addEventListener('dblclick', (e) => {
    if (e.target.closest('[data-collapse-id]')) return;
    const g = e.target.closest('.node-group');
    if (g && g.dataset.nodeId) {
      e.stopPropagation();
      drillIntoNode(g.dataset.nodeId);
    }
  });

  el.inspClose.addEventListener('click', () => {
    state.selectedId = null;
    state.showHealthDrawer = false;
    state.showHiddenDrawer = false;
    applyLineageHighlight();
    renderInspector();
    writeHashState();
  });
  el.inspBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const val = btn.dataset.val;
    if (action === 'hide-node') {
      state.hiddenIds.add(val);
      if (state.selectedId === val) state.selectedId = null;
      state.showHealthDrawer = false;
      state.showHiddenDrawer = false;
      showToast('Hidden: ' + (NODE_BY_ID.get(val)?.label || val));
      rebuildAndRender(false);
      return;
    }
    if (action === 'unhide-node') {
      state.hiddenIds.delete(val);
      if (state.hiddenIds.size === 0) state.showHiddenDrawer = false;
      rebuildAndRender(false);
      return;
    }
    if (action === 'restore-all') {
      state.hiddenIds.clear();
      state.showHiddenDrawer = false;
      rebuildAndRender(true);
      return;
    }
    state.showHealthDrawer = false;
    state.showHiddenDrawer = false;
    if (action === 'scope-view') {
      state.mode = 'view'; state.view = val; state.component = ''; state.collapsed.clear();
      rebuildAndRender(true);
    } else if (action === 'scope-comp') {
      state.mode = 'component'; state.component = val; state.componentDirection = btn.dataset.dir || 'both'; state.view = '';
      state.selectedId = val; state.collapsed.clear();
      rebuildAndRender(true);
    } else if (action === 'select-node') {
      state.selectedId = val;
      if (!currentLayout.nodes.some((n) => n.id === val)) {
        const target = NODE_BY_ID.get(val);
        if (target?.kind === 'route') { state.mode = 'view'; state.view = target.name; state.component = ''; }
        else { state.mode = 'component'; state.component = val; state.componentDirection = 'both'; state.view = ''; }
        rebuildAndRender(true);
      } else {
        applyLineageHighlight();
        renderInspector();
        centerOnNode(val);
        writeHashState();
      }
    } else if (action === 'copy-text') {
      try { await navigator.clipboard.writeText(val); showToast('Copied: ' + val); }
      catch { showToast(val); }
    }
  });

  let dragging = false;
  let dragMoved = false;
  let startX = 0, startY = 0, origX = 0, origY = 0;

  el.canvasWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.hud-bottom-left, .minimap')) return;
    dragging = true;
    dragMoved = false;
    startX = e.clientX; startY = e.clientY;
    origX = transform.x; origY = transform.y;
    el.canvasWrap.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.hypot(dx, dy) > 4) dragMoved = true;
    transform.x = origX + dx;
    transform.y = origY + dy;
    applyTransform();
  });
  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    el.canvasWrap.classList.remove('dragging');
    if (!dragMoved && !e.target.closest('.node-group, .hud-bottom-left, .minimap')) {
      if (state.selectedId) {
        state.selectedId = null;
        applyLineageHighlight();
        renderInspector();
        writeHashState();
      }
    }
  });

  el.canvasWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = el.canvasWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const nextScale = Math.min(2.6, Math.max(0.15, transform.scale * factor));
    const ratio = nextScale / transform.scale;
    transform.x = mx - (mx - transform.x) * ratio;
    transform.y = my - (my - transform.y) * ratio;
    transform.scale = nextScale;
    applyTransform();
  }, { passive: false });

  document.getElementById('zoom-in').addEventListener('click', () => {
    const rect = el.canvasWrap.getBoundingClientRect();
    const next = Math.min(2.6, transform.scale * 1.2);
    const ratio = next / transform.scale;
    transform.x = rect.width / 2 - (rect.width / 2 - transform.x) * ratio;
    transform.y = rect.height / 2 - (rect.height / 2 - transform.y) * ratio;
    transform.scale = next;
    applyTransform();
  });
  document.getElementById('zoom-out').addEventListener('click', () => {
    const rect = el.canvasWrap.getBoundingClientRect();
    const next = Math.max(0.15, transform.scale / 1.2);
    const ratio = next / transform.scale;
    transform.x = rect.width / 2 - (rect.width / 2 - transform.x) * ratio;
    transform.y = rect.height / 2 - (rect.height / 2 - transform.y) * ratio;
    transform.scale = next;
    applyTransform();
  });
  document.getElementById('zoom-fit').addEventListener('click', fitToScreen);
  document.getElementById('zoom-reset').addEventListener('click', () => {
    transform.scale = 1;
    applyTransform();
  });

  el.minimap.addEventListener('click', (e) => {
    const mmRect = el.minimap.getBoundingClientRect();
    const w = Math.max(100, currentLayout.width);
    const h = Math.max(100, currentLayout.height);
    const scaleX = mmRect.width / w;
    const scaleY = mmRect.height / h;
    const s = Math.min(scaleX, scaleY);
    const offX = (mmRect.width - w * s) / 2;
    const offY = (mmRect.height - h * s) / 2;
    const gx = (e.clientX - mmRect.left - offX) / s;
    const gy = (e.clientY - mmRect.top - offY) / s;
    const cRect = el.canvasWrap.getBoundingClientRect();
    transform.x = cRect.width / 2 - gx * transform.scale;
    transform.y = cRect.height / 2 - gy * transform.scale;
    applyTransform();
  });

  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') {
      if (e.key === 'Escape') { e.target.blur(); el.searchDropdown.classList.remove('open'); }
      return;
    }
    if (e.key === '/') { e.preventDefault(); el.searchInput.focus(); }
    else if (e.key === 'Escape') {
      state.selectedId = null; state.showHealthDrawer = false;
      applyLineageHighlight(); renderInspector(); writeHashState();
    } else if (e.key === '0') fitToScreen();
    else if (e.key === '+' || e.key === '=') document.getElementById('zoom-in').click();
    else if (e.key === '-') document.getElementById('zoom-out').click();
  });

  window.addEventListener('resize', () => updateMinimapViewport());

  try {
    if (!PAYLOAD.initial.explicitPreset) {
      const savedPreset = localStorage.getItem('slice-diagram-preset');
      if (savedPreset && PRESETS[savedPreset]) {
        state.preset = savedPreset;
        state.style = PRESETS[savedPreset].style;
        state.theme = PRESETS[savedPreset].theme;
      }
      const savedTheme = localStorage.getItem('slice-diagram-theme');
      if (savedTheme === 'light' || savedTheme === 'dark') state.theme = savedTheme;
    }
  } catch { /* file:// storage optional */ }
  populateScopeSelect();
  readHashState();
  rebuildAndRender(true);
})();
