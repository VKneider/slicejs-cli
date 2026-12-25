(function() {
  'use strict';

  /*__LAYOUT_ENGINE__*/

  /*__EXPORTERS__*/

  const PAYLOAD = /*__PAYLOAD__*/null;
  const FULL_GRAPH = PAYLOAD.graph;
  const PRESETS = PAYLOAD.presets || {};
  const NODE_BY_ID = new Map(FULL_GRAPH.nodes.map((n) => [n.id, n]));

  const state = {
    namespace: PAYLOAD.initial.namespace || '',
    direction: PAYLOAD.initial.direction === 'TD' ? 'TD' : 'LR',
    preset: PAYLOAD.initial.preset || 'slice-engineering',
    style: PAYLOAD.initial.style === 'minimal' ? 'minimal' : 'engineering',
    showDynamic: true,
    selectedId: null,
    hoveredId: null,
    showDriftDrawer: false,
    theme: PAYLOAD.initial.theme || 'dark'
  };

  let currentViewGraph = { nodes: [], edges: [] };
  let currentLayout = { width: 800, height: 480, nodes: [], edges: [], groups: [] };
  const transform = { x: 24, y: 24, scale: 1 };

  const el = {
    nsSelect: document.getElementById('ns-select'),
    searchInput: document.getElementById('search-input'),
    searchDropdown: document.getElementById('search-dropdown'),
    dirLr: document.getElementById('dir-lr'),
    dirTd: document.getElementById('dir-td'),
    presetSelect: document.getElementById('preset-select'),
    btnDynamic: document.getElementById('btn-dynamic'),
    btnDrift: document.getElementById('btn-drift'),
    btnTheme: document.getElementById('btn-theme'),
    themeLabel: document.getElementById('theme-label'),
    btnExport: document.getElementById('btn-export'),
    exportMenu: document.getElementById('export-menu'),
    liveCounts: document.getElementById('live-counts'),
    canvasWrap: document.getElementById('canvas-wrap'),
    svg: document.getElementById('diagram-svg'),
    viewport: document.getElementById('viewport'),
    layerGroups: document.getElementById('layer-groups'),
    layerEdges: document.getElementById('layer-edges'),
    layerNodes: document.getElementById('layer-nodes'),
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
    if (params.has('ns')) state.namespace = params.get('ns') || '';
    if (params.get('dir') === 'TD' || params.get('dir') === 'LR') state.direction = params.get('dir');
    if (params.get('preset') && PRESETS[params.get('preset')]) {
      const p = PRESETS[params.get('preset')];
      state.preset = p.id; state.style = p.style; state.theme = p.theme;
    } else if (params.get('style') === 'minimal' || params.get('style') === 'engineering') {
      state.style = params.get('style');
      state.preset = state.style === 'minimal' ? 'slice-minimal' : 'slice-engineering';
    }
    if (params.has('focus') && NODE_BY_ID.has(params.get('focus'))) state.selectedId = params.get('focus');
  }

  function writeHashState() {
    const params = new URLSearchParams();
    if (state.namespace) params.set('ns', state.namespace);
    if (state.direction !== 'LR') params.set('dir', state.direction);
    if (state.preset !== 'slice-engineering') params.set('preset', state.preset);
    if (state.selectedId) params.set('focus', state.selectedId);
    const nextHash = params.toString() ? '#' + params.toString() : '';
    if (window.location.hash !== nextHash) {
      try { history.replaceState(null, '', nextHash || window.location.pathname); } catch { /* file:// fallback */ }
    }
  }

  function populateNamespaceSelect() {
    const opts = ['<option value="">All namespaces (' + FULL_GRAPH.namespaces.length + ')</option>'];
    for (const ns of FULL_GRAPH.namespaces) {
      opts.push('<option value="' + esc(ns.name) + '">' + esc(ns.name) + ' (' + ns.eventCount + ')</option>');
    }
    el.nsSelect.innerHTML = opts.join('');
  }

  function syncToolbarUi() {
    el.nsSelect.value = state.namespace;
    el.dirLr.classList.toggle('active', state.direction === 'LR');
    el.dirTd.classList.toggle('active', state.direction === 'TD');
    if (el.presetSelect) el.presetSelect.value = state.preset;
    document.documentElement.dataset.style = state.style;
    document.documentElement.dataset.preset = state.preset;
    document.documentElement.dataset.theme = state.theme;
    if (el.themeLabel) el.themeLabel.textContent = state.theme === 'dark' ? 'Light' : 'Dark';
    if (el.btnDynamic) el.btnDynamic.classList.toggle('active', state.showDynamic);

    const d = FULL_GRAPH.drift || {};
    const driftCount =
      (d.declaredNotEmitted?.length || 0) +
      (d.usedNotDeclared?.length || 0) +
      (d.invalidNames?.length || 0) +
      (d.dynamicCount || 0);
    if (driftCount > 0 && el.btnDrift) {
      el.btnDrift.style.display = '';
      el.btnDrift.textContent = 'Drift (' + driftCount + ')';
      el.btnDrift.classList.toggle('warn', true);
    }
  }

  function sliceActiveGraph() {
    const ns = state.namespace;
    const edges = FULL_GRAPH.edges.filter((e) => {
      if (!state.showDynamic && e.kind === 'dynamic') return false;
      if (ns && e.namespace !== ns) return false;
      return true;
    });

    const usedNodeIds = new Set();
    for (const e of edges) {
      usedNodeIds.add(e.from);
      usedNodeIds.add(e.to);
    }
    // Also include isolated events (declared with 0 emitters & 0 listeners) matching namespace
    for (const n of FULL_GRAPH.nodes) {
      if (n.kind === 'event' && (!ns || n.namespace === ns)) {
        usedNodeIds.add(n.id);
      }
    }

    const nodes = FULL_GRAPH.nodes
      .filter((n) => {
        if (!state.showDynamic && n.kind === 'dynamic') return false;
        return usedNodeIds.has(n.id);
      })
      .map((n) => ({
        ...n,
        groupId: !ns && n.kind === 'event' && n.namespace ? 'ns:' + n.namespace : undefined,
        groupLabel: !ns && n.kind === 'event' && n.namespace ? n.namespace : undefined
      }));

    return { nodes, edges };
  }

  function accentColorForKind(kind) {
    switch (kind) {
      case 'event': return 'var(--c-route)';
      case 'emitter': return 'var(--c-shell)';
      case 'listener': return 'var(--c-service)';
      case 'both': return 'var(--c-visual)';
      case 'dynamic': return 'var(--c-dynamic)';
      default: return 'var(--c-comp)';
    }
  }

  function markerForEdge(edge, highlightRole) {
    if (highlightRole === 'upstream') return 'url(#arrow-up)';
    if (highlightRole === 'downstream') return 'url(#arrow-down)';
    if (edge.isCycle) return 'url(#arrow-cycle)';
    if (edge.kind === 'emit') return 'url(#arrow-shell)';
    if (edge.kind === 'listen') return 'url(#arrow-service)';
    if (edge.kind === 'dynamic') return 'url(#arrow-dynamic)';
    return 'url(#arrow-default)';
  }

  function renderSvg() {
    el.layerGroups.innerHTML = '';
    el.layerEdges.innerHTML = '';
    el.layerNodes.innerHTML = '';

    const eventCount = currentLayout.nodes.filter((n) => n.kind === 'event').length;
    el.liveCounts.textContent = eventCount + ' events · ' + currentLayout.edges.length + ' links';
    el.emptyState.style.display = currentLayout.nodes.length === 0 ? '' : 'none';

    el.layerGroups.innerHTML = currentLayout.groups.map((g) => (
      '<g class="group-box">' +
        '<rect class="group-rect" x="' + g.x + '" y="' + g.y + '" width="' + g.width + '" height="' + g.height + '" rx="10" />' +
        '<text class="group-label" x="' + (g.x + 10) + '" y="' + (g.y + 17) + '">' + esc(g.label) + '</text>' +
      '</g>'
    )).join('');

    const activePresetObj = getActivePresetObj();
    const isSketch = Boolean(activePresetObj?.sketch);

    el.layerEdges.innerHTML = currentLayout.edges.map((e) => {
      const cls = 'edge-path kind-' + e.kind + (e.isCycle ? ' is-cycle' : '');
      const pathD = isSketch && Array.isArray(e.points) && e.points.length >= 2
        ? sketchPolylinePath(e.points, e.id)
        : e.svgPath;
      return (
        '<g class="edge-group" data-edge-id="' + esc(e.id) + '" data-from="' + esc(e.from) + '" data-to="' + esc(e.to) + '">' +
          '<path class="' + cls + '" d="' + pathD + '" marker-end="' + markerForEdge(e, null) + '" />' +
        '</g>'
      );
    }).join('');

    const isMinimal = state.style === 'minimal';
    el.layerNodes.innerHTML = currentLayout.nodes.map((n) => {
      const rx = n.kind === 'event' ? n.height / 2 : (activePresetObj?.cornerRadius ?? (isMinimal ? 9 : 6));
      const accent = accentColorForKind(n.kind);
      const maxTitleChars = Math.max(12, Math.floor((n.width - 28) / 7.2));
      const maxSubChars = Math.max(16, Math.floor((n.width - 26) / 5.8));
      const titleText = truncate(n.label, maxTitleChars);
      const subText = truncate(n.sublabel || '', maxSubChars);

      let extraSvg = '';
      if (n.kind !== 'event' && !isSketch) {
        extraSvg += '<rect class="node-accent" x="' + (n.x + 6) + '" y="' + (n.y + 8) + '" width="4" height="' + (n.height - 16) + '" fill="' + accent + '" />';
      }
      if (!isMinimal && n.kind === 'event' && n.declared === false) {
        const bx = n.x + n.width - 24;
        const by = n.y + 6;
        extraSvg +=
          '<rect class="node-badge-pill warn-pill" x="' + bx + '" y="' + by + '" width="16" height="16" rx="8" />' +
          '<text class="node-badge-text" x="' + (bx + 8) + '" y="' + (by + 11) + '" text-anchor="middle">!</text>';
      }

      const textX = n.kind === 'event' ? n.x + n.width / 2 : (isMinimal || isSketch ? n.x + 14 : n.x + 18);
      const anchor = n.kind === 'event' ? 'middle' : 'start';
      const titleY = n.kind === 'event' ? n.y + n.height / 2 + 4 : n.y + 23;
      const boxSvg = isSketch && n.kind !== 'event'
        ? '<rect class="node-box" x="' + n.x + '" y="' + n.y + '" width="' + n.width + '" height="' + n.height + '" rx="' + rx + '" style="stroke:none" />' +
          '<path class="node-sketch-stroke" d="' + sketchRectStrokePath(n.x, n.y, n.width, n.height, n.id, 2) + '" stroke="' + accent + '" stroke-width="1.5" />'
        : '<rect class="node-box" x="' + n.x + '" y="' + n.y + '" width="' + n.width + '" height="' + n.height + '" rx="' + rx + '" />';

      return (
        '<g class="node-group kind-' + n.kind + ' ' + n.kind + '" data-node-id="' + esc(n.id) + '">' +
          '<title>' + esc(n.label + (n.sublabel ? ' — ' + n.sublabel : '')) + '</title>' +
          boxSvg +
          extraSvg +
          '<text class="node-title" x="' + textX + '" y="' + titleY + '" text-anchor="' + anchor + '">' + esc(titleText) + '</text>' +
          (n.kind === 'event' ? '' : '<text class="node-sub" x="' + textX + '" y="' + (n.y + 40) + '">' + esc(subText) + '</text>') +
        '</g>'
      );
    }).join('');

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
    const edgeById = new Map(currentLayout.edges.map((e) => [e.id, e]));

    if (!focusId || !currentLayout.nodes.some((n) => n.id === focusId)) {
      nodeEls.forEach((g) => g.classList.remove('is-selected', 'is-upstream', 'is-downstream', 'is-dimmed'));
      edgeEls.forEach((g) => {
        g.classList.remove('is-upstream', 'is-downstream', 'is-dimmed');
        const e = edgeById.get(g.dataset.edgeId);
        if (e) g.querySelector('path')?.setAttribute('marker-end', markerForEdge(e, null));
      });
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
    if (state.showDriftDrawer) {
      renderDriftInspector();
      return;
    }
    const node = state.selectedId ? NODE_BY_ID.get(state.selectedId) : null;
    if (!node) {
      el.inspector.classList.add('hidden');
      return;
    }
    el.inspector.classList.remove('hidden');
    el.inspKind.textContent = node.kind === 'event'
      ? ('Event · ' + (node.namespace || 'global'))
      : ('Component · ' + node.kind);
    el.inspTitle.textContent = node.label;
    el.inspFile.textContent = node.declared === false ? 'Not declared in register()' : (node.file || '');

    const sections = [];
    if (node.kind === 'event') {
      sections.push(
        '<div class="stats-row">' +
          '<div class="stat-box"><div class="stat-val">' + (node.emitters?.length || 0) + '</div><div class="stat-lbl">Emitters</div></div>' +
          '<div class="stat-box"><div class="stat-val">' + (node.listeners?.length || 0) + '</div><div class="stat-lbl">Listeners</div></div>' +
          '<div class="stat-box"><div class="stat-val">' + (node.declared ? 'Yes' : 'No') + '</div><div class="stat-lbl">Declared</div></div>' +
        '</div>'
      );
      if (node.payload && node.payload.length > 0) {
        sections.push(
          '<div class="insp-section"><h4>Payload Schema</h4>' +
          '<table class="props-table"><thead><tr><th>Field</th><th>Type</th></tr></thead><tbody>' +
          node.payload.map((f) => '<tr><td><code>' + esc(f.name) + '</code></td><td><code>' + esc(f.type) + '</code></td></tr>').join('') +
          '</tbody></table></div>'
        );
      }
      if (node.emitters?.length) {
        sections.push(
          '<div class="insp-section"><h4>Emit Sites (' + node.emitters.length + ')</h4>' +
          '<div class="chip-list">' +
          node.emitters.map((s) => '<button class="chip emit" data-select="' + esc('c:' + s.component) + '">↑ ' + esc(s.component + ':' + (s.line || '?')) + '</button>').join('') +
          '</div></div>'
        );
      }
      if (node.listeners?.length) {
        sections.push(
          '<div class="insp-section"><h4>Subscribe Sites (' + node.listeners.length + ')</h4>' +
          '<div class="chip-list">' +
          node.listeners.map((s) => '<button class="chip listen" data-select="' + esc('c:' + s.component) + '">↓ ' + esc(s.component + ':' + (s.line || '?')) + '</button>').join('') +
          '</div></div>'
        );
      }
    } else {
      if (node.emits?.length) {
        sections.push(
          '<div class="insp-section"><h4>Emits (' + node.emits.length + ')</h4>' +
          '<div class="chip-list">' +
          node.emits.map((ev) => '<button class="chip emit" data-select="' + esc('e:' + ev) + '">↑ ' + esc(ev) + '</button>').join('') +
          '</div></div>'
        );
      }
      if (node.listens?.length) {
        sections.push(
          '<div class="insp-section"><h4>Listens (' + node.listens.length + ')</h4>' +
          '<div class="chip-list">' +
          node.listens.map((ev) => '<button class="chip listen" data-select="' + esc('e:' + ev) + '">↓ ' + esc(ev) + '</button>').join('') +
          '</div></div>'
        );
      }
    }

    el.inspBody.innerHTML = sections.join('');
  }

  function renderDriftInspector() {
    el.inspector.classList.remove('hidden');
    el.inspKind.textContent = 'Event Drift & Health';
    el.inspTitle.textContent = 'Static Audit';
    el.inspFile.textContent = FULL_GRAPH.meta.declaredCount + ' declared · ' + FULL_GRAPH.meta.eventCount + ' total';

    const d = FULL_GRAPH.drift || {};
    const sections = [];
    if (d.declaredNotEmitted?.length) {
      sections.push(
        '<div class="insp-section"><h4>Declared, Never Emitted (' + d.declaredNotEmitted.length + ')</h4>' +
        '<div class="chip-list">' +
        d.declaredNotEmitted.map((n) => '<button class="chip warn" data-select="' + esc('e:' + n) + '">' + esc(n) + '</button>').join('') +
        '</div></div>'
      );
    }
    if (d.usedNotDeclared?.length) {
      sections.push(
        '<div class="insp-section"><h4>Used, Not Declared (' + d.usedNotDeclared.length + ')</h4>' +
        '<div class="chip-list">' +
        d.usedNotDeclared.map((n) => '<button class="chip warn" data-select="' + esc('e:' + n) + '">' + esc(n) + '</button>').join('') +
        '</div></div>'
      );
    }
    if (d.invalidNames?.length) {
      sections.push(
        '<div class="insp-section"><h4>Invalid Event Names (' + d.invalidNames.length + ')</h4>' +
        '<div class="chip-list">' +
        d.invalidNames.map((n) => '<span class="chip static warn">' + esc(n) + '</span>').join('') +
        '</div></div>'
      );
    }
    el.inspBody.innerHTML = sections.join('') || '<p>No event drift detected.</p>';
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
    bgRect.setAttribute('fill', cs.getPropertyValue('--bg').trim() || '#09141b');
    clone.insertBefore(bgRect, clone.firstChild);
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    styleEl.textContent = varCss + '\n' + styleText;
    clone.insertBefore(styleEl, clone.firstChild);
    return new XMLSerializer().serializeToString(clone);
  }

  function buildMermaidFromCurrent() {
    const dir = state.direction === 'TD' ? 'TD' : 'LR';
    const lines = ['flowchart ' + dir];
    const ids = new Map();
    currentViewGraph.nodes.forEach((n, i) => ids.set(n.id, 'n' + i));
    for (const n of currentViewGraph.nodes) {
      const id = ids.get(n.id);
      const lbl = String(n.label).replace(/"/g, '&quot;');
      if (n.kind === 'event') lines.push('  ' + id + '(["' + lbl + '"])');
      else if (n.kind === 'dynamic') lines.push('  ' + id + '{{"' + lbl + '"}}');
      else lines.push('  ' + id + '["' + lbl + '"]');
    }
    for (const e of currentViewGraph.edges) {
      const a = ids.get(e.from);
      const b = ids.get(e.to);
      if (!a || !b) continue;
      if (e.kind === 'emit') lines.push('  ' + a + ' --> ' + b);
      else lines.push('  ' + a + ' -.-> ' + b);
    }
    return lines.join('\n') + '\n';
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

  function applyTheme(theme) {
    const resolved = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = resolved;
    state.theme = resolved;
    if (el.themeLabel) el.themeLabel.textContent = resolved === 'dark' ? 'Light' : 'Dark';
    try { localStorage.setItem('slice-diagram-theme', resolved); } catch { /* file:// storage optional */ }
    renderMinimap();
  }

  function getActivePresetObj() {
    return PRESETS[state.preset] || PRESETS['slice-engineering'];
  }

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

  el.nsSelect.addEventListener('change', () => { state.namespace = el.nsSelect.value; state.showDriftDrawer = false; rebuildAndRender(true); });
  el.dirLr.addEventListener('click', () => { state.direction = 'LR'; rebuildAndRender(true); });
  el.dirTd.addEventListener('click', () => { state.direction = 'TD'; rebuildAndRender(true); });
  if (el.presetSelect) el.presetSelect.addEventListener('change', () => applyPreset(el.presetSelect.value));
  if (el.btnDynamic) el.btnDynamic.addEventListener('click', () => { state.showDynamic = !state.showDynamic; rebuildAndRender(true); });
  if (el.btnDrift) el.btnDrift.addEventListener('click', () => { state.showDriftDrawer = !state.showDriftDrawer; renderInspector(); });
  el.btnTheme.addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));

  el.btnExport.addEventListener('click', (e) => {
    e.stopPropagation();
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
    const activePreset = resolvePresetForExport(getActivePresetObj(), state.theme, PRESETS);
    const eventCount = currentLayout.nodes.filter((n) => n.kind === 'event').length;
    const filterSummary = [
      state.namespace ? 'Namespace: ' + state.namespace : 'All namespaces',
      eventCount + ' events',
      currentLayout.edges.length + ' links',
      state.direction,
      !state.showDynamic ? 'Dynamic: off' : ''
    ].filter(Boolean).join(' · ');
    const baseName = 'slice-events' + (state.namespace ? '-' + state.namespace : '') + '-' + activePreset.id;
    const exportMeta = {
      title: 'Slice.js Events' + (state.namespace ? ' · ' + state.namespace : ''),
      filterSummary,
      theme: state.theme,
      allPresets: PRESETS
    };

    if (type === 'svg') {
      downloadBlob(new Blob([exportStandaloneSvg(currentLayout, activePreset, exportMeta)], { type: 'image/svg+xml;charset=utf-8' }), baseName + '.svg');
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
          downloadBlob(blob, baseName + '.png');
          showToast(type === 'copy-png' ? 'Clipboard unavailable — PNG downloaded' : 'PNG downloaded (' + activePreset.label + ')');
        }, 'image/png');
      };
      img.src = url;
    } else if (type === 'drawio') {
      downloadBlob(new Blob([exportDrawioXml(currentLayout, activePreset, exportMeta)], { type: 'application/xml;charset=utf-8' }), baseName + '.drawio');
      showToast('Draw.io diagram downloaded');
    } else if (type === 'excalidraw') {
      downloadBlob(new Blob([exportExcalidrawJson(currentLayout, activePreset, exportMeta)], { type: 'application/json;charset=utf-8' }), baseName + '.excalidraw');
      showToast('Excalidraw diagram downloaded');
    } else if (type === 'd2') {
      const d2 = exportD2(currentViewGraph, activePreset, { direction: state.direction });
      try { await navigator.clipboard.writeText(d2); showToast('D2 copied'); }
      catch { downloadBlob(new Blob([d2], { type: 'text/plain;charset=utf-8' }), baseName + '.d2'); showToast('D2 downloaded'); }
    } else if (type === 'mmd') {
      const mmd = buildMermaidFromCurrent();
      try { await navigator.clipboard.writeText(mmd); showToast('Mermaid copied'); }
      catch { downloadBlob(new Blob([mmd], { type: 'text/plain;charset=utf-8' }), baseName + '.mmd'); showToast('Mermaid downloaded'); }
    } else if (type === 'json') {
      downloadBlob(new Blob([JSON.stringify(currentViewGraph, null, 2)], { type: 'application/json' }), baseName + '.json');
      showToast('JSON downloaded');
    }
  });

  function renderSearchDropdown(query) {
    const q = query.trim().toLowerCase();
    if (!q) { el.searchDropdown.classList.remove('open'); return; }
    const hits = FULL_GRAPH.nodes.filter((n) => n.label.toLowerCase().includes(q)).slice(0, 12);
    el.searchDropdown.innerHTML = hits.length
      ? hits.map((n) => '<button type="button" class="search-item" data-search-id="' + esc(n.id) + '"><span>' + esc(n.label) + '</span><span style="font-size:11px;color:var(--text-muted)">' + esc(n.kind) + '</span></button>').join('')
      : '<div style="padding:10px;color:var(--text-muted)">No matches</div>';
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
    state.showDriftDrawer = false;
    state.selectedId = id;
    if (!currentLayout.nodes.some((n) => n.id === id)) {
      state.namespace = '';
      rebuildAndRender(true);
    }
    applyLineageHighlight();
    renderInspector();
    centerOnNode(id);
    writeHashState();
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search-wrap')) el.searchDropdown.classList.remove('open'); });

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
    const g = e.target.closest('.node-group');
    if (g) {
      e.stopPropagation();
      state.showDriftDrawer = false;
      state.selectedId = g.dataset.nodeId;
      applyLineageHighlight();
      renderInspector();
      writeHashState();
    }
  });

  el.inspClose.addEventListener('click', () => {
    state.selectedId = null; state.showDriftDrawer = false;
    applyLineageHighlight(); renderInspector(); writeHashState();
  });
  el.inspBody.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-select]');
    if (!btn) return;
    const id = btn.dataset.select;
    state.showDriftDrawer = false;
    state.selectedId = id;
    if (!currentLayout.nodes.some((n) => n.id === id)) { state.namespace = ''; rebuildAndRender(true); }
    applyLineageHighlight(); renderInspector(); centerOnNode(id); writeHashState();
  });

  let dragging = false, dragMoved = false, startX = 0, startY = 0, origX = 0, origY = 0;
  el.canvasWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.hud-bottom-left, .minimap')) return;
    dragging = true; dragMoved = false;
    startX = e.clientX; startY = e.clientY;
    origX = transform.x; origY = transform.y;
    el.canvasWrap.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX; const dy = e.clientY - startY;
    if (Math.hypot(dx, dy) > 4) dragMoved = true;
    transform.x = origX + dx; transform.y = origY + dy;
    applyTransform();
  });
  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    el.canvasWrap.classList.remove('dragging');
    if (!dragMoved && !e.target.closest('.node-group, .hud-bottom-left, .minimap')) {
      if (state.selectedId) { state.selectedId = null; applyLineageHighlight(); renderInspector(); writeHashState(); }
    }
  });
  el.canvasWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = el.canvasWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left; const my = e.clientY - rect.top;
    const next = Math.min(2.6, Math.max(0.15, transform.scale * (e.deltaY < 0 ? 1.12 : 0.89)));
    const ratio = next / transform.scale;
    transform.x = mx - (mx - transform.x) * ratio;
    transform.y = my - (my - transform.y) * ratio;
    transform.scale = next;
    applyTransform();
  }, { passive: false });

  document.getElementById('zoom-in').addEventListener('click', () => { transform.scale = Math.min(2.6, transform.scale * 1.2); applyTransform(); });
  document.getElementById('zoom-out').addEventListener('click', () => { transform.scale = Math.max(0.15, transform.scale / 1.2); applyTransform(); });
  document.getElementById('zoom-fit').addEventListener('click', fitToScreen);
  document.getElementById('zoom-reset').addEventListener('click', () => { transform.scale = 1; applyTransform(); });

  el.minimap.addEventListener('click', (e) => {
    const mmRect = el.minimap.getBoundingClientRect();
    const w = Math.max(100, currentLayout.width); const h = Math.max(100, currentLayout.height);
    const s = Math.min(mmRect.width / w, mmRect.height / h);
    const gx = (e.clientX - mmRect.left - (mmRect.width - w * s) / 2) / s;
    const gy = (e.clientY - mmRect.top - (mmRect.height - h * s) / 2) / s;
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
    else if (e.key === 'Escape') { state.selectedId = null; state.showDriftDrawer = false; applyLineageHighlight(); renderInspector(); writeHashState(); }
    else if (e.key === '0') fitToScreen();
    else if (e.key === '+' || e.key === '=') { transform.scale = Math.min(2.6, transform.scale * 1.2); applyTransform(); }
    else if (e.key === '-') { transform.scale = Math.max(0.15, transform.scale / 1.2); applyTransform(); }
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

  populateNamespaceSelect();
  readHashState();
  rebuildAndRender(true);
})();
