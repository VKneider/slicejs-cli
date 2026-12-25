import fs from 'fs-extra';
import { fileURLToPath } from 'url';

import { GENERATED_MD_MARKER } from './renderers.js';
import {
  SLICE_MARK_PATHS,
  SLICE_SUN_ICON,
  SLICE_BRAND_TOKENS_CSS,
  SLICE_CHROME_CSS,
  DIAGRAM_PRESETS,
  getDiagramPreset
} from './theme.js';

let cachedInlineLayoutSource = null;
let cachedInlineExportersSource = null;
let cachedViewerClientSource = null;

function getInlineLayoutEngineSource() {
  if (cachedInlineLayoutSource) return cachedInlineLayoutSource;
  const layoutPath = fileURLToPath(new URL('./layoutEngine.js', import.meta.url));
  const raw = fs.readFileSync(layoutPath, 'utf8');
  cachedInlineLayoutSource = raw
    .replace(/^export\s+(?=(?:async\s+)?function\s+|const\s+|let\s+|class\s+)/gm, '')
    .replace(/<\/script>/gi, '<\\/script>');
  return cachedInlineLayoutSource;
}

function getInlineExportersSource() {
  if (cachedInlineExportersSource) return cachedInlineExportersSource;
  const expPath = fileURLToPath(new URL('./exporters.js', import.meta.url));
  const raw = fs.readFileSync(expPath, 'utf8');
  cachedInlineExportersSource = raw
    .replace(/^export\s+(?=(?:async\s+)?function\s+|const\s+|let\s+|class\s+)/gm, '')
    .replace(/<\/script>/gi, '<\\/script>');
  return cachedInlineExportersSource;
}

function getViewerClientSource() {
  if (cachedViewerClientSource) return cachedViewerClientSource;
  const clientPath = fileURLToPath(new URL('./viewerClient.js', import.meta.url));
  cachedViewerClientSource = fs.readFileSync(clientPath, 'utf8')
    .replace(/<\/script>/gi, '<\\/script>');
  return cachedViewerClientSource;
}

function safeJsonForScript(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates a self-contained, zero-CDN, offline-ready interactive HTML explorer
 * styled with the official Slice.js Deep Ocean & Petrol design system and
 * switchable `engineering` (blueprint) / `minimal` presets.
 *
 * @param {object} fullGraph Output of `buildComponentGraph()`
 * @param {object} [initialState] Optional CLI initial scope/filter overrides
 */
export function renderInteractiveHtml(fullGraph, initialState = {}) {
  const activePreset = getDiagramPreset(initialState.preset || initialState.style || 'slice-engineering');
  const stylePreset = activePreset.style;
  const initialTheme = activePreset.theme;

  const payload = {
    graph: fullGraph,
    presets: DIAGRAM_PRESETS,
    initial: {
      mode: initialState.mode || (initialState.view ? 'view' : initialState.component ? 'component' : 'all'),
      view: initialState.view || '',
      component: initialState.component || '',
      componentDirection: initialState.componentDirection || 'both',
      direction: initialState.direction === 'LR' ? 'LR' : 'TD',
      preset: activePreset.id,
      style: stylePreset,
      theme: initialTheme,
      explicitPreset: Boolean(initialState.preset || initialState.style),
      depth: Number.isFinite(Number(initialState.depth)) ? Number(initialState.depth) : 0,
      hideServices: Boolean(initialState.hideServices),
      hideVisual: Boolean(initialState.hideVisual),
      includeLazy: initialState.includeLazy !== false,
      groupBy: initialState.groupBy || (initialState.groupShells === false ? 'none' : 'shell'),
      heatmap: Boolean(initialState.heatmap),
      includeInternal: Boolean(initialState.includeInternal),
      exclude: Array.isArray(initialState.exclude) ? initialState.exclude : []
    }
  };

  const layoutSource = getInlineLayoutEngineSource();
  const exportersSource = getInlineExportersSource();
  const viewerScript = getViewerClientSource()
    .replace('/*__LAYOUT_ENGINE__*/', () => layoutSource)
    .replace('/*__EXPORTERS__*/', () => exportersSource)
    .replace('/*__PAYLOAD__*/null', () => safeJsonForScript(payload));

  const projectName = fullGraph.meta?.projectName || 'slice-app';
  const title = `${projectName} · Slice.js Component Map`;

  return `<!doctype html>
<html lang="en" data-theme="${initialTheme}" data-style="${stylePreset}" data-preset="${activePreset.id}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${SLICE_BRAND_TOKENS_CSS}
${SLICE_CHROME_CSS}

html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
}

.app { display: flex; flex-direction: column; width: 100%; height: 100%; }

.ctrl-input {
  width: 112px;
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.ctrl-input::placeholder { color: var(--text-muted); font-family: var(--font-sans); }

#scope-select {
  max-width: 174px;
  font-family: var(--font-mono);
  font-size: 11.5px;
}

#preset-select {
  max-width: 132px;
  font-size: 11.5px;
}

.search-wrap { position: relative; }
.search-dropdown {
  position: absolute;
  top: 34px;
  left: 0;
  width: 280px;
  max-height: 300px;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  box-shadow: var(--shadow-md);
  z-index: 40;
  display: none;
}
.search-dropdown.open { display: block; }
.search-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  border: 0;
  background: transparent;
  cursor: pointer;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12px;
}
.search-item:last-child { border-bottom: 0; }
.search-item:hover { background: var(--surface-raised); }

.workspace { position: relative; flex: 1; display: flex; overflow: hidden; }
.canvas-wrap { position: relative; flex: 1; overflow: hidden; cursor: grab; }
.canvas-wrap.dragging { cursor: grabbing; }
svg#diagram-svg { width: 100%; height: 100%; display: block; user-select: none; }

/* SVG Edges */
.edge-path {
  fill: none;
  stroke: var(--c-edge);
  stroke-width: 1.5;
  transition: opacity 120ms, stroke 120ms, stroke-width 120ms;
}
.edge-path.kind-route { stroke: var(--c-route); stroke-width: 2; }
.edge-path.kind-lazy-route { stroke: var(--c-shell); stroke-dasharray: 5 4; stroke-width: 1.6; }
.edge-path.kind-service { stroke: var(--c-service); stroke-dasharray: 2.5 3.5; opacity: 0.78; }
.edge-path.kind-dynamic { stroke: var(--c-dynamic); stroke-dasharray: 4 3; }
.edge-path.is-cycle { stroke: var(--c-cycle); stroke-width: 2.2; stroke-dasharray: 6 3; }

.edge-label-bg { fill: var(--surface); stroke: var(--border); stroke-width: 1; }
.edge-label-text { font-size: 10px; font-family: var(--font-mono); fill: var(--text-secondary); }

.group-rect {
  fill: var(--primary-soft);
  fill-opacity: 0.35;
  stroke: var(--c-shell);
  stroke-opacity: 0.45;
  stroke-dasharray: 5 4;
  stroke-width: 1.2;
}
.group-label { font-family: var(--font-mono); font-size: 10.5px; font-weight: 600; fill: var(--c-shell); }

/* SVG Nodes */
.node-group { cursor: pointer; transition: opacity 120ms; }
.node-box {
  fill: var(--surface);
  stroke: var(--border);
  stroke-width: 1.4;
  transition: stroke 120ms, stroke-width 120ms;
}
.node-group.kind-route .node-box { fill: var(--c-route-bg); stroke: var(--c-route); stroke-width: 1.8; }
.node-group.kind-shell .node-box { fill: var(--c-shell-bg); stroke: var(--c-shell); stroke-width: 1.6; stroke-dasharray: 6 3; }
.node-group.kind-component .node-box { fill: var(--c-comp-bg); stroke: var(--border-strong); }
.node-group.kind-visual .node-box { fill: var(--c-visual-bg); stroke: var(--border); }
.node-group.kind-service .node-box { fill: var(--c-service-bg); stroke: var(--c-service); stroke-width: 1.5; }
.node-group.kind-dynamic .node-box { fill: var(--c-dynamic-bg); stroke: var(--c-dynamic); stroke-dasharray: 4 3; }

.node-group:hover .node-box { stroke: var(--primary-bright); stroke-width: 2; }
.node-group.is-selected .node-box { stroke: var(--primary-bright); stroke-width: 2.4; }
.node-group.is-upstream .node-box { stroke: var(--c-upstream); stroke-width: 2; }
.node-group.is-downstream .node-box { stroke: var(--c-downstream); stroke-width: 2; }

.node-group.is-dimmed { opacity: 0.16; }
.edge-group.is-dimmed { opacity: 0.12; }
.edge-group.is-upstream .edge-path { stroke: var(--c-upstream); stroke-width: 2.2; opacity: 1; }
.edge-group.is-downstream .edge-path { stroke: var(--c-downstream); stroke-width: 2.2; opacity: 1; }

.node-accent { rx: 2; }
.node-title { font-size: 12.5px; font-weight: 600; fill: var(--text); }
.node-group.kind-route .node-title { font-family: var(--font-mono); font-size: 12px; font-weight: 600; fill: var(--c-route-text, var(--c-route)); }
.node-sub { font-family: var(--font-mono); font-size: 10px; fill: var(--text-muted); }
.node-badge-pill { fill: var(--surface-raised); stroke: var(--border); stroke-width: 1; }
.node-badge-text { font-family: var(--font-mono); font-size: 9.5px; font-weight: 600; fill: var(--text-secondary); }

.collapse-btn { cursor: pointer; }
.collapse-btn circle { fill: var(--surface); stroke: var(--border); stroke-width: 1.25; }
.collapse-btn:hover circle { fill: var(--primary); stroke: var(--primary); }
.collapse-btn text {
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 700;
  fill: var(--text-secondary);
  text-anchor: middle;
  dominant-baseline: central;
  pointer-events: none;
}
.collapse-btn:hover text { fill: #ffffff; }

/* =========================================================================
   MINIMAL PRESET — Clean presentation / editorial aesthetic
   ========================================================================= */
:root[data-style="minimal"] .brand-counts,
:root[data-style="minimal"] .node-accent,
:root[data-style="minimal"] .node-inner-frame,
:root[data-style="minimal"] .node-badge-pill,
:root[data-style="minimal"] .node-badge-text,
:root[data-style="minimal"] .minimap,
:root[data-style="minimal"] .legend-card {
  display: none;
}

:root[data-style="minimal"] .edge-label-group { opacity: 0; transition: opacity 120ms; }
:root[data-style="minimal"] .edge-label-group.is-upstream,
:root[data-style="minimal"] .edge-label-group.is-downstream { opacity: 1; }
.edge-label-group.is-dimmed { opacity: 0.12; }

:root[data-style="minimal"] .node-box {
  stroke-width: 1.1;
  stroke-dasharray: none;
}
:root[data-style="minimal"] .node-group.kind-route .node-box { stroke-width: 1.4; }
:root[data-style="minimal"] .node-group.kind-dynamic .node-box { stroke-dasharray: 4 3; }
:root[data-style="minimal"] .node-title { font-size: 12.5px; font-weight: 600; }
:root[data-style="minimal"] .node-sub { font-family: var(--font-sans); font-size: 10.5px; opacity: 0.78; }
:root[data-style="minimal"] .edge-path { stroke-width: 1.25; }
:root[data-style="minimal"] .edge-path.kind-route { stroke-width: 1.5; }
:root[data-style="minimal"] .group-rect { stroke-dasharray: none; fill-opacity: 0.16; stroke-opacity: 0.22; }
:root[data-style="minimal"] .collapse-btn { opacity: 0; transition: opacity 120ms; }
:root[data-style="minimal"] .node-group:hover .collapse-btn,
:root[data-style="minimal"] .node-group.is-collapsed .collapse-btn { opacity: 1; }

:root[data-preset="drawio-classic"] .node-box { filter: drop-shadow(0 2px 3px rgba(15, 23, 42, 0.10)); }
:root[data-preset="sketch-board"] .node-sketch-stroke { fill: none; stroke-linecap: round; stroke-linejoin: round; }
:root[data-preset="sketch-board"] .node-group.kind-shell .node-sketch-stroke { stroke-dasharray: 6 4; }
:root[data-preset="sketch-board"] .node-group.kind-dynamic .node-sketch-stroke { stroke-dasharray: 4 3; }
:root[data-preset="sketch-board"] .edge-path { stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.65; }

/* Floating HUD */
.hud-bottom-left {
  position: absolute;
  left: 14px;
  bottom: 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 15;
}

.zoom-bar, .legend-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow-sm);
}

.zoom-bar { display: inline-flex; align-items: center; padding: 3px; gap: 2px; width: fit-content; }
.zoom-bar button {
  height: 26px;
  min-width: 28px;
  padding: 0 7px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-secondary);
}
.zoom-bar button:hover { background: var(--surface-raised); color: var(--text); }
.zoom-pct { font-size: 11px; font-family: var(--font-mono); color: var(--text-muted); padding: 0 6px; min-width: 44px; text-align: center; }

.legend-card { padding: 7px 10px; display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; color: var(--text-secondary); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.swatch { width: 10px; height: 10px; border-radius: 2px; border: 1.5px solid currentColor; }
.swatch.pill { border-radius: 99px; }
.swatch.dashed { border-style: dashed; }

.minimap {
  position: absolute;
  right: 14px;
  bottom: 14px;
  width: 192px;
  height: 120px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow-sm);
  overflow: hidden;
  z-index: 15;
  cursor: pointer;
}
.minimap svg { width: 100%; height: 100%; display: block; }
.minimap-viewport { fill: var(--primary-soft); stroke: var(--primary-bright); stroke-width: 1.4; }

/* Inspector */
.inspector {
  width: 344px;
  max-width: 92vw;
  background: var(--surface);
  border-left: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  z-index: 18;
  transition: width 150ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 150ms;
}
.inspector.hidden { width: 0; border-left: 0; opacity: 0; pointer-events: none; }
.insp-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 14px; border-bottom: 1px solid var(--border); }
.insp-title { font-size: 15px; font-weight: 700; letter-spacing: -0.015em; margin: 5px 0 3px; word-break: break-word; }
.insp-file { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); word-break: break-all; }
.insp-body { flex: 1; overflow-y: auto; padding: 14px 14px 20px; display: flex; flex-direction: column; gap: 14px; }
.insp-section h4 {
  margin: 0 0 6px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
}

.chip-list { display: flex; flex-wrap: wrap; gap: 5px; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
  color: var(--text);
  transition: border-color 120ms, color 120ms;
}
.chip:hover { border-color: var(--primary-bright); color: var(--primary-bright); }
.chip.static { cursor: default; }
.chip.static:hover { border-color: var(--border); color: var(--text); }
.chip.emit { border-color: var(--primary); color: var(--primary-bright); background: var(--primary-soft); }
.chip.listen { border-color: var(--secondary); color: var(--secondary); background: var(--secondary-soft); }
.chip.warn { border-color: var(--warning); color: var(--warning); background: var(--warning-soft); }

.props-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.props-table th, .props-table td { padding: 5px 6px; border-bottom: 1px solid var(--border-subtle); text-align: left; vertical-align: top; }
.props-table th { color: var(--text-muted); font-family: var(--font-mono); font-size: 10.5px; font-weight: 600; }
.props-table code { font-family: var(--font-mono); font-size: 11px; color: var(--primary-bright); }

.insp-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.stats-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.stat-box { padding: 8px; border-radius: 6px; background: var(--bg); border: 1px solid var(--border-subtle); }
.stat-val { font-family: var(--font-mono); font-size: 14px; font-weight: 700; color: var(--text); }
.stat-lbl { font-family: var(--font-mono); font-size: 9.5px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; margin-top: 2px; }

.menu-wrap { position: relative; }
.dropdown-menu {
  position: absolute;
  top: 34px;
  right: 0;
  min-width: 196px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  box-shadow: var(--shadow-md);
  padding: 4px;
  display: none;
  z-index: 40;
}
.dropdown-menu.open { display: block; }
.dropdown-menu button {
  display: block;
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  color: var(--text);
}
.dropdown-menu button:hover { background: var(--surface-raised); color: var(--primary-bright); }

.filter-popover {
  position: absolute;
  top: 34px;
  left: 0;
  width: 248px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  box-shadow: var(--shadow-md);
  padding: 10px 12px;
  display: none;
  flex-direction: column;
  gap: 8px;
  z-index: 45;
}
.filter-popover.open { display: flex; }
.filter-group-title {
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  margin-top: 2px;
}
.filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--text);
  cursor: pointer;
}
.filter-row input[type="checkbox"] { accent-color: var(--primary); cursor: pointer; }
.filter-row select { height: 26px; font-size: 11.5px; padding: 0 6px; }
.filter-divider { height: 1px; background: var(--border-subtle); margin: 2px 0; }

.breadcrumb-bar {
  position: absolute;
  top: 12px;
  left: 14px;
  display: none;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 999px;
  box-shadow: var(--shadow-sm);
  font-family: var(--font-mono);
  font-size: 11.5px;
  z-index: 16;
}
.breadcrumb-bar.show { display: inline-flex; }
.crumb-btn {
  border: 0;
  background: transparent;
  padding: 2px 6px;
  border-radius: 4px;
  color: var(--text-secondary);
  cursor: pointer;
  font: inherit;
}
.crumb-btn:hover { background: var(--surface-raised); color: var(--primary-bright); }
.crumb-btn.current { color: var(--text); font-weight: 600; cursor: default; }
.crumb-sep { color: var(--text-muted); }

.toast {
  position: fixed;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%) translateY(16px);
  padding: 8px 14px;
  border-radius: 6px;
  background: var(--surface-raised);
  border: 1px solid var(--border-strong);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 500;
  box-shadow: var(--shadow-md);
  opacity: 0;
  pointer-events: none;
  transition: opacity 150ms, transform 150ms;
  z-index: 60;
}
.toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

.empty-state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 13px;
}
</style>
</head>
<body>
${GENERATED_MD_MARKER}
<div class="app">
  <header class="toolbar">
    <div class="brand">
      <svg class="brand-mark" viewBox="0 0 100 118" fill="none" role="img" aria-label="Slice.js">${SLICE_MARK_PATHS}</svg>
      <span class="brand-wordmark">Slice<span class="js">.js</span></span>
      <span class="brand-slash">/</span>
      <span class="brand-project">${escapeHtml(projectName)}</span>
      <span class="brand-counts" id="live-counts"></span>
    </div>

    <span class="sep"></span>

    <select id="scope-select" class="ctrl-select" title="Select view or scope"></select>

    <div class="search-wrap">
      <input id="search-input" class="ctrl-input" type="search" placeholder="Find (/)" autocomplete="off">
      <div id="search-dropdown" class="search-dropdown"></div>
    </div>

    <span class="sep"></span>

    <div class="menu-wrap">
      <button id="btn-filters" class="ctrl-btn" title="Filter layers, grouping, depth, and weight heatmap">
        <span>Filters</span>
      </button>
      <div id="filter-popover" class="filter-popover">
        <div class="filter-group-title">Visible layers</div>
        <label class="filter-row"><span>Services</span><input id="chk-services" type="checkbox" checked></label>
        <label class="filter-row"><span>Visual UI</span><input id="chk-visual" type="checkbox" checked></label>
        <label class="filter-row"><span>Lazy MultiRoute views</span><input id="chk-lazy" type="checkbox" checked></label>
        <label class="filter-row" id="row-tests" style="display:none"><span>Test harnesses</span><input id="chk-tests" type="checkbox"></label>
        <div class="filter-divider"></div>
        <div class="filter-group-title">Structure &amp; analysis</div>
        <div class="filter-row">
          <span>Group by</span>
          <select id="group-select" class="ctrl-select">
            <option value="shell">Lazy views</option>
            <option value="category">Category (C4)</option>
            <option value="none">Off</option>
          </select>
        </div>
        <div class="filter-row">
          <span>Max depth</span>
          <select id="depth-select" class="ctrl-select">
            <option value="0">All</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
            <option value="5">5</option>
          </select>
        </div>
        <label class="filter-row"><span>Weight heatmap (KB)</span><input id="chk-heatmap" type="checkbox"></label>
      </div>
    </div>

    <div class="seg-group" title="Layout direction">
      <button id="dir-td" type="button">TD</button>
      <button id="dir-lr" type="button">LR</button>
    </div>

    <select id="preset-select" class="ctrl-select" title="Visual &amp; export preset">
      <option value="slice-engineering">Slice Engineering</option>
      <option value="slice-minimal">Slice Minimal</option>
      <option value="drawio-classic">Draw.io Classic</option>
      <option value="sketch-board">Sketch Board</option>
      <option value="blueprint-cad">Blueprint CAD</option>
      <option value="monochrome-print">Monochrome Print</option>
    </select>

    <button id="btn-expand" class="ctrl-btn" title="Expand all collapsed subtrees" style="display:none">Expand</button>
    <button id="btn-hidden" class="ctrl-btn warn" title="View or restore hidden nodes/routes" style="display:none"></button>

    <span class="spacer"></span>

    <button id="btn-health" class="ctrl-btn" style="display:none"></button>

    <button id="btn-theme" class="ctrl-btn" title="Switch Dark / Light theme">
      ${SLICE_SUN_ICON}
      <span id="theme-label">${initialTheme === 'dark' ? 'Light' : 'Dark'}</span>
    </button>

    <div class="menu-wrap">
      <button id="btn-export" class="ctrl-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        <span>Export</span>
      </button>
      <div id="export-menu" class="dropdown-menu">
        <button type="button" data-export="copy-png">Copy PNG to clipboard</button>
        <button type="button" data-export="png">Download PNG (2×)</button>
        <button type="button" data-export="svg">Download SVG</button>
        <button type="button" data-export="drawio">Download Draw.io (.drawio)</button>
        <button type="button" data-export="excalidraw">Download Excalidraw</button>
        <button type="button" data-export="mmd">Copy Mermaid (.mmd)</button>
        <button type="button" data-export="d2">Copy D2 (.d2)</button>
        <button type="button" data-export="json">Download Graph JSON</button>
      </div>
    </div>
  </header>

  <main class="workspace">
    <div class="canvas-wrap slice-canvas-surface" id="canvas-wrap">
      <nav id="breadcrumb-bar" class="breadcrumb-bar" aria-label="Drill-down path"></nav>
      <svg id="diagram-svg" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="arrow-default" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-edge)" />
          </marker>
          <marker id="arrow-route" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-route)" />
          </marker>
          <marker id="arrow-shell" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-shell)" />
          </marker>
          <marker id="arrow-service" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-service)" />
          </marker>
          <marker id="arrow-dynamic" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-dynamic)" />
          </marker>
          <marker id="arrow-cycle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-cycle)" />
          </marker>
          <marker id="arrow-up" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-upstream)" />
          </marker>
          <marker id="arrow-down" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--c-downstream)" />
          </marker>
        </defs>
        <g id="viewport">
          <g id="layer-groups"></g>
          <g id="layer-edges"></g>
          <g id="layer-nodes"></g>
          <g id="layer-overlays"></g>
        </g>
      </svg>

      <div id="empty-state" class="empty-state" style="display:none">No nodes match the current filters.</div>

      <div class="hud-bottom-left">
        <div class="legend-card" id="legend-card">
          <span class="legend-item"><span class="swatch pill" style="color:var(--c-route);background:var(--c-route-bg)"></span>Route</span>
          <span class="legend-item"><span class="swatch dashed" style="color:var(--c-shell);background:var(--c-shell-bg)"></span>MultiRoute Shell</span>
          <span class="legend-item"><span class="swatch" style="color:var(--c-comp);background:var(--c-comp-bg)"></span>Component</span>
          <span class="legend-item"><span class="swatch" style="color:var(--c-visual);background:var(--c-visual-bg)"></span>Visual UI</span>
          <span class="legend-item"><span class="swatch" style="color:var(--c-service);background:var(--c-service-bg)"></span>Service</span>
          <span class="legend-item"><span class="swatch dashed" style="color:var(--c-dynamic);background:var(--c-dynamic-bg)"></span>Dynamic</span>
          <span class="legend-item"><span class="swatch dashed" style="color:var(--c-cycle);background:transparent"></span>Cycle</span>
        </div>
        <div class="zoom-bar">
          <button type="button" id="zoom-out" title="Zoom out (-)">−</button>
          <span class="zoom-pct" id="zoom-pct">100%</span>
          <button type="button" id="zoom-in" title="Zoom in (+)">+</button>
          <button type="button" id="zoom-fit" title="Fit to screen (0)">Fit</button>
          <button type="button" id="zoom-reset" title="Reset 100%">1:1</button>
        </div>
      </div>

      <div class="minimap" id="minimap" title="Click to pan">
        <svg id="minimap-svg" xmlns="http://www.w3.org/2000/svg"></svg>
      </div>
    </div>

    <aside class="inspector hidden" id="inspector">
      <div class="insp-header">
        <div>
          <span class="chip static" id="insp-kind"></span>
          <div class="insp-title" id="insp-title"></div>
          <div class="insp-file" id="insp-file"></div>
        </div>
        <button type="button" class="ctrl-btn" id="insp-close" title="Close (Esc)">✕</button>
      </div>
      <div class="insp-body" id="insp-body"></div>
    </aside>
  </main>
</div>

<div class="toast" id="toast"></div>

<script>
${viewerScript}
</script>
</body>
</html>
`;
}
