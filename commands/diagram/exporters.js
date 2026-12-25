/**
 * Zero-dependency diagram exporters (Draw.io XML, Excalidraw v2 JSON,
 * Standalone Publication SVG, and D2 declarative syntax).
 *
 * Pure ESM with no Node.js built-in imports so the exact same exporters run
 * in Node CLI (`slice diagram --format drawio|excalidraw|svg|d2 --preset ...`)
 * AND inline inside the standalone offline HTML viewers.
 */

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hashInt(str) {
  let h = 2166136261;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0) || 1;
}

function nodeColorsFor(preset, kind) {
  const c = preset.colors;
  return c[kind] || c.component || { fill: c.surface, stroke: c.border, text: c.text };
}

function edgeColorFor(preset, edge) {
  const c = preset.colors;
  if (edge.isCycle) return c.cycle;
  if (edge.kind === 'route') return c.route.stroke;
  if (edge.kind === 'lazy-route' || edge.kind === 'emit') return c.shell.stroke;
  if (edge.kind === 'service' || edge.kind === 'listen') return c.service.stroke;
  if (edge.kind === 'dynamic') return c.dynamic.stroke;
  return c.edge;
}

function isDashedEdge(edge) {
  return Boolean(
    edge.isCycle ||
    edge.kind === 'lazy-route' ||
    edge.kind === 'service' ||
    edge.kind === 'listen' ||
    edge.kind === 'dynamic'
  );
}

function formatKbShort(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Computes bundle-weight heatmap tier & colors from a component's codeSize (bytes).
 * Tiers: <5 KB (cool), 5-15 KB (moderate), 15-40 KB (warm), >=40 KB (heavy).
 */
export function heatmapColorsFor(codeSize, isDark = true) {
  const bytes = Number(codeSize) || 0;
  if (bytes <= 0) return null;
  if (bytes >= 40 * 1024) {
    return isDark
      ? { tier: 'heavy', label: '>=40 KB', fill: '#3b1518', stroke: '#f87171', text: '#fecaca', badgeBg: '#991b1b', badgeText: '#fef2f2' }
      : { tier: 'heavy', label: '>=40 KB', fill: '#fee2e2', stroke: '#dc2626', text: '#7f1d1d', badgeBg: '#dc2626', badgeText: '#ffffff' };
  }
  if (bytes >= 15 * 1024) {
    return isDark
      ? { tier: 'warm', label: '15–40 KB', fill: '#33220d', stroke: '#fbbf24', text: '#fde68a', badgeBg: '#92400e', badgeText: '#fef3c7' }
      : { tier: 'warm', label: '15–40 KB', fill: '#fef3c7', stroke: '#d97706', text: '#78350f', badgeBg: '#d97706', badgeText: '#ffffff' };
  }
  if (bytes >= 5 * 1024) {
    return isDark
      ? { tier: 'medium', label: '5–15 KB', fill: '#0e2938', stroke: '#38bdf8', text: '#e0f2fe', badgeBg: '#0369a1', badgeText: '#f0f9ff' }
      : { tier: 'medium', label: '5–15 KB', fill: '#e0f2fe', stroke: '#0284c7', text: '#0c4a6e', badgeBg: '#0284c7', badgeText: '#ffffff' };
  }
  return isDark
    ? { tier: 'light', label: '<5 KB', fill: '#0c2620', stroke: '#34d399', text: '#d1fae5', badgeBg: '#065f46', badgeText: '#ecfdf5' }
    : { tier: 'light', label: '<5 KB', fill: '#dcfce7', stroke: '#16a34a', text: '#14532d', badgeBg: '#16a34a', badgeText: '#ffffff' };
}

function truncateLabel(text, maxChars) {
  const s = String(text ?? '');
  return s.length > maxChars ? `${s.slice(0, Math.max(1, maxChars - 1))}…` : s;
}

/**
 * Theme-aware preset resolver (zero imports so it works identically in Node CLI
 * and when inlined into the standalone browser viewers).
 */
export function resolvePresetForExport(preset, theme, allPresets = null) {
  if (!preset) return preset;
  const targetTheme = theme === 'light' ? 'light' : (theme === 'dark' ? 'dark' : preset.theme);
  if (preset.theme === targetTheme) return preset;

  const lightPalette = allPresets?.['slice-minimal']?.colors || {
    bg: '#f6fafc',
    gridMinor: 'rgba(14, 116, 144, 0.065)',
    gridMajor: 'rgba(14, 116, 144, 0.13)',
    surface: '#ffffff',
    surfaceRaised: '#ebf3f7',
    border: '#c8dce6',
    text: '#0f212d',
    textMuted: '#4a6577',
    edge: '#8da9ba',
    route: { fill: '#e3f4f9', stroke: '#0e7490', text: '#0e7490' },
    shell: { fill: '#edf7fc', stroke: '#0284c7', text: '#0f212d', dashed: true },
    component: { fill: '#ffffff', stroke: '#0e7490', text: '#0f212d' },
    visual: { fill: '#f3f7fa', stroke: '#9ab4c4', text: '#2c4454' },
    service: { fill: '#e8f7f4', stroke: '#0f766e', text: '#0f212d', double: true },
    dynamic: { fill: '#fef7e6', stroke: '#d97706', text: '#92400e', dashed: true },
    event: { fill: '#e3f4f9', stroke: '#0e7490', text: '#0e7490' },
    emitter: { fill: '#edf7fc', stroke: '#0284c7', text: '#0f212d' },
    listener: { fill: '#e8f7f4', stroke: '#0f766e', text: '#0f212d' },
    both: { fill: '#f3f7fa', stroke: '#5c7a8c', text: '#0f212d' },
    cycle: '#dc2626'
  };

  const darkPalette = allPresets?.['slice-engineering']?.colors || {
    bg: '#09141b',
    gridMinor: 'rgba(56, 198, 244, 0.06)',
    gridMajor: 'rgba(56, 198, 244, 0.12)',
    surface: '#10202b',
    surfaceRaised: '#182d3c',
    border: '#244054',
    text: '#ecf5f9',
    textMuted: '#8ba8ba',
    edge: '#4b6c82',
    route: { fill: '#0d2736', stroke: '#38c6f4', text: '#38c6f4' },
    shell: { fill: '#112a3a', stroke: '#22a6d4', text: '#ecf5f9', dashed: false },
    component: { fill: '#10202b', stroke: '#22a6d4', text: '#ecf5f9' },
    visual: { fill: '#0d1b24', stroke: '#6e94aa', text: '#cfe2ed' },
    service: { fill: '#0c2627', stroke: '#14b8a6', text: '#ecf5f9', double: false },
    dynamic: { fill: '#261e0f', stroke: '#f59e0b', text: '#fcd34d', dashed: true },
    event: { fill: '#0d2736', stroke: '#38c6f4', text: '#38c6f4' },
    emitter: { fill: '#112a3a', stroke: '#22a6d4', text: '#ecf5f9' },
    listener: { fill: '#0c2627', stroke: '#14b8a6', text: '#ecf5f9' },
    both: { fill: '#0d1b24', stroke: '#6e94aa', text: '#ecf5f9' },
    cycle: '#ef4444'
  };

  if (preset.id === 'slice-engineering' && targetTheme === 'light') {
    return {
      ...preset,
      theme: 'light',
      colors: {
        ...lightPalette,
        gridMinor: 'rgba(14, 116, 144, 0.065)',
        gridMajor: 'rgba(14, 116, 144, 0.13)',
        shell: { ...lightPalette.shell, dashed: true },
        service: { ...lightPalette.service, double: true }
      }
    };
  }
  if (preset.id === 'slice-minimal' && targetTheme === 'dark') {
    return {
      ...preset,
      theme: 'dark',
      colors: {
        ...darkPalette,
        gridMinor: 'transparent',
        gridMajor: 'transparent',
        shell: { ...darkPalette.shell, dashed: false },
        service: { ...darkPalette.service, double: false }
      }
    };
  }
  return preset;
}

/**
 * Deterministic PRNG + organic hand-drawn SVG path generators for the
 * Excalidraw-inspired `sketch-board` preset (zero dependencies).
 */
function createSeededRng(seedStr) {
  let s = hashInt(seedStr);
  return () => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function r1Svg(n) {
  return Math.round(n * 10) / 10;
}

function sketchLineSegment(x1, y1, x2, y2, rng, rough = 1.35) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 6) return `M ${r1Svg(x1)} ${r1Svg(y1)} L ${r1Svg(x2)} ${r1Svg(y2)}`;
  const nx = -dy / len;
  const ny = dx / len;
  const amp = Math.min(2.4, Math.max(0.6, len * 0.012)) * rough;
  const j = () => (rng() - 0.5) * 1.4 * rough;
  const mx = (x1 + x2) / 2 + nx * (rng() - 0.5) * 2 * amp;
  const my = (y1 + y2) / 2 + ny * (rng() - 0.5) * 2 * amp;
  return `M ${r1Svg(x1 + j())} ${r1Svg(y1 + j())} Q ${r1Svg(mx)} ${r1Svg(my)} ${r1Svg(x2 + j())} ${r1Svg(y2 + j())}`;
}

export function sketchRectStrokePath(x, y, w, h, seed, passes = 2) {
  const rng = createSeededRng(`rect:${seed}`);
  const parts = [];
  for (let p = 0; p < passes; p++) {
    const rough = p === 0 ? 1.15 : 0.75;
    parts.push(
      sketchLineSegment(x, y, x + w, y, rng, rough),
      sketchLineSegment(x + w, y, x + w, y + h, rng, rough),
      sketchLineSegment(x + w, y + h, x, y + h, rng, rough),
      sketchLineSegment(x, y + h, x, y, rng, rough)
    );
  }
  return parts.join(' ');
}

export function sketchPolylinePath(points, seed) {
  if (!Array.isArray(points) || points.length < 2) return '';
  const rng = createSeededRng(`edge:${seed}`);
  const parts = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const bow = Math.min(2.0, Math.max(0.5, len * 0.01)) * (rng() - 0.5) * 2;
    const mx = (a.x + b.x) / 2 + nx * bow;
    const my = (a.y + b.y) / 2 + ny * bow;
    if (i === 0) parts.push(`M ${r1Svg(a.x)} ${r1Svg(a.y)}`);
    parts.push(`Q ${r1Svg(mx)} ${r1Svg(my)} ${r1Svg(b.x)} ${r1Svg(b.y)}`);
  }
  return parts.join(' ');
}

// ============================================================================
// 1. Draw.io / diagrams.net Native XML (.drawio)
// ============================================================================

export function exportDrawioXml(layout, preset, meta = {}) {
  const c = preset.colors;
  const diagramName = meta.title || meta.projectName || 'Slice Architecture';
  const pageWidth = Math.max(850, Math.ceil(layout.width + 40));
  const pageHeight = Math.max(600, Math.ceil(layout.height + 40));
  const sketchFrag = preset.sketch ? 'sketch=1;curveFitting=1;jiggle=2;' : '';
  const roundedFlag = preset.cornerRadius > 2 ? 'rounded=1;' : 'rounded=0;';
  const fontName = preset.id === 'blueprint-cad' ? 'Courier New' : (preset.sketch ? 'Comic Sans MS' : 'Helvetica');

  const cells = [
    '        <mxCell id="0" />',
    '        <mxCell id="1" parent="0" />'
  ];

  // Compound group frames first so nodes sit above them
  (layout.groups || []).forEach((g, idx) => {
    const gid = `grp-${idx + 1}`;
    const style = [
      'rounded=1;whiteSpace=wrap;html=1;container=0;dashed=1;dashPattern=6 4;',
      `fillColor=${c.shell.fill};fillOpacity=30;strokeColor=${c.shell.stroke};strokeOpacity=55;`,
      `fontColor=${c.shell.stroke};fontFamily=${fontName};fontSize=11;fontStyle=1;verticalAlign=top;align=left;spacingLeft=10;spacingTop=6;`,
      sketchFrag
    ].join('');
    cells.push(
      `        <mxCell id="${gid}" value="${escapeXml(g.label)}" style="${style}" vertex="1" parent="1">` +
      `<mxGeometry x="${g.x}" y="${g.y}" width="${g.width}" height="${g.height}" as="geometry" />` +
      `</mxCell>`
    );
  });

  // Node vertices
  const cellIdByNode = new Map();
  layout.nodes.forEach((n, idx) => {
    const cid = `node-${idx + 1}`;
    cellIdByNode.set(n.id, cid);
    const nc = nodeColorsFor(preset, n.kind);
    const isPill = n.kind === 'route' || n.kind === 'event';
    const isDynamic = n.kind === 'dynamic';
    const isService = n.kind === 'service';

    let shapeStyle = `${roundedFlag}arcSize=${isPill ? 50 : 14};`;
    if (isDynamic) shapeStyle = 'shape=hexagon;perimeter=hexagonPerimeter2;size=0.12;';
    else if (isService && nc.double) shapeStyle = `${roundedFlag}arcSize=12;strokeWidth=2;`;

    const dashedStyle = nc.dashed ? 'dashed=1;dashPattern=6 3;' : '';
    const strokeW = isPill ? 2 : (preset.style === 'minimal' ? 1 : 1.5);
    const style = [
      shapeStyle,
      'whiteSpace=wrap;html=1;',
      `fillColor=${nc.fill};strokeColor=${nc.stroke};strokeWidth=${strokeW};fontColor=${nc.text};`,
      `fontFamily=${fontName};fontSize=12;`,
      dashedStyle,
      sketchFrag
    ].join('');

    const showMeta = preset.style === 'engineering' && !isPill;
    const sizeTxt = showMeta && n.codeSize > 0 ? ` · ${formatKbShort(n.codeSize)}` : '';
    const subLine = !isPill && n.sublabel
      ? `<br><font style="font-size:10px" color="${c.textMuted}">${escapeXml(n.sublabel + sizeTxt)}</font>`
      : '';
    const htmlVal = `<b>${escapeXml(n.label)}</b>${subLine}`;

    cells.push(
      `        <mxCell id="${cid}" value="${escapeXml(htmlVal)}" style="${style}" vertex="1" parent="1">` +
      `<mxGeometry x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" as="geometry" />` +
      `</mxCell>`
    );
  });

  // Orthogonal edges with Sugiyama intermediate waypoints
  layout.edges.forEach((e, idx) => {
    const src = cellIdByNode.get(e.from);
    const tgt = cellIdByNode.get(e.to);
    if (!src || !tgt) return;

    const eid = `edge-${idx + 1}`;
    const color = edgeColorFor(preset, e);
    const dashed = isDashedEdge(e) ? 'dashed=1;dashPattern=5 4;' : '';
    const strokeW = e.isCycle ? 2.2 : (e.kind === 'route' ? 2 : 1.4);
    const edgeRounded = preset.cornerRadius > 2 ? 'rounded=1;' : 'rounded=0;';
    const style = [
      `edgeStyle=orthogonalEdgeStyle;${edgeRounded}orthogonalLoop=1;jettySize=auto;html=1;`,
      `strokeColor=${color};strokeWidth=${strokeW};endArrow=block;endFill=1;`,
      `fontColor=${c.textMuted};fontFamily=${fontName};fontSize=10;labelBackgroundColor=${c.surface};`,
      dashed,
      sketchFrag
    ].join('');

    const label = e.isCycle ? 'cycle' : (preset.style === 'engineering' ? (e.label || '') : '');
    const innerPts = Array.isArray(e.points) && e.points.length > 2 ? e.points.slice(1, -1) : [];
    const pointsXml = innerPts.length > 0
      ? `<Array as="points">${innerPts.map((pt) => `<mxPoint x="${pt.x}" y="${pt.y}" />`).join('')}</Array>`
      : '';

    cells.push(
      `        <mxCell id="${eid}" value="${escapeXml(label)}" style="${style}" edge="1" parent="1" source="${src}" target="${tgt}">` +
      `<mxGeometry relative="1" as="geometry">${pointsXml}</mxGeometry>` +
      `</mxCell>`
    );
  });

  return [
    `<mxfile host="app.diagrams.net" agent="slicejs-cli" version="24.0.0">`,
    `  <diagram id="slice-diagram" name="${escapeXml(diagramName)}">`,
    `    <mxGraphModel dx="1200" dy="800" grid="${preset.grid ? '1' : '0'}" gridSize="12" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${pageWidth}" pageHeight="${pageHeight}" background="${c.bg}" math="0" shadow="0">`,
    `      <root>`,
    ...cells,
    `      </root>`,
    `    </mxGraphModel>`,
    `  </diagram>`,
    `</mxfile>`,
    ''
  ].join('\n');
}

// ============================================================================
// 2. Excalidraw v2 Native JSON (.excalidraw)
// ============================================================================

export function exportExcalidrawJson(layout, preset, meta = {}) {
  const c = preset.colors;
  const elements = [];
  const shapeByNodeId = new Map();
  const boundMap = new Map(); // shapeId -> Array<{ id, type }>

  const baseFields = (id, strokeColor, backgroundColor, strokeWidth, strokeStyle) => ({
    id,
    angle: 0,
    strokeColor,
    backgroundColor,
    fillStyle: preset.sketch ? 'hachure' : 'solid',
    strokeWidth,
    strokeStyle,
    roughness: preset.roughness,
    opacity: 100,
    groupIds: [],
    frameId: null,
    seed: hashInt(id),
    version: 1,
    versionNonce: hashInt(id + ':nonce'),
    isDeleted: false,
    boundElements: [],
    updated: 1,
    link: null,
    locked: false
  });

  // Compound groups first
  (layout.groups || []).forEach((g, idx) => {
    const gid = `grp_${idx + 1}`;
    elements.push({
      ...baseFields(gid, c.shell.stroke, 'transparent', 1, 'dashed'),
      type: 'rectangle',
      x: g.x,
      y: g.y,
      width: g.width,
      height: g.height,
      roundness: { type: 3 },
      boundElements: null
    });
    const lblId = `grplbl_${idx + 1}`;
    elements.push({
      ...baseFields(lblId, c.shell.stroke, 'transparent', 1, 'solid'),
      type: 'text',
      x: g.x + 10,
      y: g.y + 6,
      width: Math.max(80, g.label.length * 7),
      height: 18,
      text: g.label,
      originalText: g.label,
      fontSize: 12,
      fontFamily: preset.excalidrawFont,
      textAlign: 'left',
      verticalAlign: 'top',
      containerId: null,
      lineHeight: 1.25,
      boundElements: null
    });
  });

  // Pre-build shapes + bound text labels
  layout.nodes.forEach((n, idx) => {
    const shapeId = `node_${idx + 1}`;
    const textId = `txt_${idx + 1}`;
    const nc = nodeColorsFor(preset, n.kind);
    const isPill = n.kind === 'route' || n.kind === 'event';
    const isDynamic = n.kind === 'dynamic';

    const shape = {
      ...baseFields(
        shapeId,
        nc.stroke,
        nc.fill,
        isPill ? 2 : 1.5,
        nc.dashed ? 'dashed' : 'solid'
      ),
      type: isDynamic ? 'diamond' : 'rectangle',
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      roundness: isDynamic ? null : (preset.cornerRadius > 2 ? { type: 3 } : null),
      boundElements: [{ id: textId, type: 'text' }]
    };

    const showMeta = preset.style === 'engineering' && !isPill;
    const sizeTxt = showMeta && n.codeSize > 0 ? ` · ${formatKbShort(n.codeSize)}` : '';
    const displayText = !isPill && n.sublabel ? `${n.label}\n${n.sublabel}${sizeTxt}` : n.label;
    const lineCount = displayText.split('\n').length;
    const textH = lineCount * 18;
    const textW = Math.max(40, n.width - 16);

    const textEl = {
      ...baseFields(textId, nc.text, 'transparent', 1, 'solid'),
      type: 'text',
      x: n.x + 8,
      y: n.y + Math.max(4, (n.height - textH) / 2),
      width: textW,
      height: textH,
      text: displayText,
      originalText: displayText,
      fontSize: 14,
      fontFamily: preset.excalidrawFont,
      textAlign: 'center',
      verticalAlign: 'middle',
      containerId: shapeId,
      lineHeight: 1.25,
      boundElements: null
    };

    shapeByNodeId.set(n.id, shape);
    boundMap.set(shapeId, shape.boundElements);
    elements.push(shape, textEl);
  });

  // Arrows with exact Sugiyama relative points & two-way bindings
  layout.edges.forEach((e, idx) => {
    const srcShape = shapeByNodeId.get(e.from);
    const tgtShape = shapeByNodeId.get(e.to);
    if (!srcShape || !tgtShape) return;

    const pts = Array.isArray(e.points) && e.points.length >= 2
      ? e.points
      : [
          { x: srcShape.x + srcShape.width / 2, y: srcShape.y + srcShape.height },
          { x: tgtShape.x + tgtShape.width / 2, y: tgtShape.y }
        ];

    const origin = pts[0];
    const relPoints = pts.map((pt) => [
      Math.round((pt.x - origin.x) * 10) / 10,
      Math.round((pt.y - origin.y) * 10) / 10
    ]);
    const xs = relPoints.map((p) => p[0]);
    const ys = relPoints.map((p) => p[1]);
    const arrowW = Math.max(1, Math.max(...xs) - Math.min(...xs));
    const arrowH = Math.max(1, Math.max(...ys) - Math.min(...ys));

    const arrowId = `edge_${idx + 1}`;
    const color = edgeColorFor(preset, e);
    const arrowEl = {
      ...baseFields(arrowId, color, 'transparent', e.isCycle ? 2 : 1.5, isDashedEdge(e) ? 'dashed' : 'solid'),
      type: 'arrow',
      x: origin.x,
      y: origin.y,
      width: arrowW,
      height: arrowH,
      roundness: preset.cornerRadius > 2 ? { type: 2 } : null,
      points: relPoints,
      lastCommittedPoint: null,
      startBinding: { elementId: srcShape.id, focus: 0, gap: 4 },
      endBinding: { elementId: tgtShape.id, focus: 0, gap: 4 },
      startArrowhead: null,
      endArrowhead: 'arrow',
      boundElements: null
    };

    boundMap.get(srcShape.id)?.push({ id: arrowId, type: 'arrow' });
    boundMap.get(tgtShape.id)?.push({ id: arrowId, type: 'arrow' });

    const label = e.isCycle ? 'cycle' : (preset.style === 'engineering' ? (e.label || '') : '');
    if (label && e.labelPos) {
      const lblId = `elbl_${idx + 1}`;
      arrowEl.boundElements = [{ id: lblId, type: 'text' }];
      elements.push(arrowEl, {
        ...baseFields(lblId, c.textMuted, c.surface, 1, 'solid'),
        type: 'text',
        x: e.labelPos.x - 36,
        y: e.labelPos.y - 8,
        width: 72,
        height: 16,
        text: label,
        originalText: label,
        fontSize: 11,
        fontFamily: 3,
        textAlign: 'center',
        verticalAlign: 'middle',
        containerId: arrowId,
        lineHeight: 1.2,
        boundElements: null
      });
    } else {
      elements.push(arrowEl);
    }
  });

  return `${JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'slicejs-cli',
    elements,
    appState: {
      gridSize: preset.grid ? 20 : null,
      viewBackgroundColor: c.bg,
      name: meta.title || meta.projectName || 'Slice Architecture'
    },
    files: {}
  }, null, 2)}\n`;
}

// ============================================================================
// 3. Standalone Publication SVG (.svg) — works directly in Node CLI & Browser
// ============================================================================

export function exportStandaloneSvg(layout, preset, meta = {}) {
  const activePreset = resolvePresetForExport(preset, meta.theme, meta.allPresets);
  const c = activePreset.colors;
  const hasSubtitle = Boolean(meta.filterSummary);
  const headerH = meta.title ? (hasSubtitle ? 58 : 44) : 0;

  // Build legend items only for kinds actually present in the exported layout
  const presentKinds = new Set((layout.nodes || []).map((n) => n.kind));
  const legendDefs = [
    { kind: 'route', label: 'Route', pill: true },
    { kind: 'shell', label: 'MultiRoute Shell', dashed: true },
    { kind: 'component', label: 'Component' },
    { kind: 'visual', label: 'Visual UI' },
    { kind: 'service', label: 'Service', double: true },
    { kind: 'dynamic', label: 'Dynamic', dashed: true },
    { kind: 'event', label: 'Event', pill: true },
    { kind: 'emitter', label: 'Emitter' },
    { kind: 'listener', label: 'Listener' },
    { kind: 'both', label: 'Emitter + Listener' }
  ].filter((item) => presentKinds.has(item.kind));
  const showLegend = legendDefs.length > 0 && meta.legend !== false;
  const footerH = showLegend ? 42 : 0;

  const w = Math.max(460, Math.ceil(layout.width));
  const h = Math.max(200, Math.ceil(layout.height + headerH + footerH));
  const isMinimal = activePreset.style === 'minimal';
  const isSketch = Boolean(activePreset.sketch);
  const isBlueprint = activePreset.id === 'blueprint-cad';
  const hasShadow = Boolean(activePreset.shadow);
  const heatmapOn = Boolean(meta.heatmap);
  const isDarkTheme = activePreset.theme === 'dark';

  // Unique arrow marker per color used in edges
  const usedColors = new Map();
  const markerIdFor = (color) => {
    if (!usedColors.has(color)) usedColors.set(color, `arr-${usedColors.size}`);
    return `url(#${usedColors.get(color)})`;
  };
  for (const e of layout.edges) markerIdFor(edgeColorFor(activePreset, e));

  const markersSvg = [...usedColors.entries()].map(([color, id]) => (
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
    (isSketch
      ? `<path d="M 1.5 1.8 L 8.8 5 L 1.5 8.2" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />`
      : `<path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${color}" />`) +
    `</marker>`
  )).join('\n    ');

  const shadowDef = hasShadow
    ? `<filter id="card-shadow" x="-8%" y="-12%" width="118%" height="132%"><feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#0f172a" flood-opacity="0.12" /></filter>`
    : '';

  const gridStep = activePreset.id === 'drawio-classic' ? 16 : 24;
  const gridMajorStep = gridStep * 5;
  const gridDefs = activePreset.grid
    ? `<pattern id="grid-minor" width="${gridStep}" height="${gridStep}" patternUnits="userSpaceOnUse"><path d="M ${gridStep} 0 L 0 0 0 ${gridStep}" fill="none" stroke="${c.gridMinor}" stroke-width="1" /></pattern>
    <pattern id="grid-major" width="${gridMajorStep}" height="${gridMajorStep}" patternUnits="userSpaceOnUse"><rect width="${gridMajorStep}" height="${gridMajorStep}" fill="url(#grid-minor)" /><path d="M ${gridMajorStep} 0 L 0 0 0 ${gridMajorStep}" fill="none" stroke="${c.gridMajor}" stroke-width="1" /></pattern>`
    : '';

  const gridRect = activePreset.grid ? `<rect width="${w}" height="${h}" fill="url(#grid-major)" />` : '';

  const blueprintFrame = isBlueprint
    ? `<rect x="10" y="10" width="${w - 20}" height="${h - 20}" fill="none" stroke="${c.border}" stroke-width="1" stroke-opacity="0.7" />` +
      `<path d="M 10 24 L 10 10 L 24 10 M ${w - 24} 10 L ${w - 10} 10 L ${w - 10} 24 M 10 ${h - 24} L 10 ${h - 10} L 24 ${h - 10} M ${w - 24} ${h - 10} L ${w - 10} ${h - 10} L ${w - 10} ${h - 24}" fill="none" stroke="${c.route.stroke}" stroke-width="1.8" />`
    : '';

  const headerSvg = meta.title
    ? `<g transform="translate(22, 16)">
      <text x="0" y="14" font-family='${activePreset.fontFamily}' font-size="14" font-weight="700" fill="${c.text}">${escapeXml(meta.title)}</text>
      ${hasSubtitle ? `<text x="0" y="31" font-family='${activePreset.monoFont}' font-size="10.5" fill="${c.textMuted}">${escapeXml(meta.filterSummary)}</text>` : ''}
      <text x="${w - 44}" y="14" text-anchor="end" font-family='${activePreset.monoFont}' font-size="10.5" fill="${c.textMuted}">Slice.js · ${escapeXml(activePreset.label)}</text>
      <line x1="0" y1="${headerH - 18}" x2="${w - 44}" y2="${headerH - 18}" stroke="${c.border}" stroke-opacity="0.55" stroke-width="1" />
    </g>`
    : '';

  const groupsSvg = (layout.groups || []).map((g) => (
    `<rect x="${g.x}" y="${g.y}" width="${g.width}" height="${g.height}" rx="${Math.max(4, activePreset.cornerRadius)}" fill="${c.shell.fill}" fill-opacity="0.22" stroke="${c.shell.stroke}" stroke-opacity="0.45" ${isMinimal ? '' : 'stroke-dasharray="5 4"'} stroke-width="1.1" />` +
    `<text x="${g.x + 10}" y="${g.y + 17}" font-family='${activePreset.monoFont}' font-size="10.5" font-weight="600" fill="${c.shell.stroke}">${escapeXml(g.label)}</text>`
  )).join('\n    ');

  const edgeLabelsSvg = [];
  const edgesSvg = layout.edges.map((e) => {
    const color = edgeColorFor(activePreset, e);
    const dash = isDashedEdge(e) ? ' stroke-dasharray="5 4"' : '';
    const sw = e.isCycle ? 2.2 : (e.kind === 'route' ? 1.9 : (isSketch ? 1.65 : (isMinimal ? 1.25 : 1.5)));
    const pathD = isSketch && Array.isArray(e.points) && e.points.length >= 2
      ? sketchPolylinePath(e.points, e.id)
      : e.svgPath;
    const text = e.isCycle ? 'cycle' : (!isMinimal ? (e.label || '') : '');
    if (text && e.labelPos) {
      const short = truncateLabel(text, 24);
      const lw = Math.max(36, short.length * 6.2 + 12);
      edgeLabelsSvg.push(
        `<rect x="${e.labelPos.x - lw / 2}" y="${e.labelPos.y - 9}" width="${lw}" height="18" rx="4" fill="${c.surface}" stroke="${c.border}" stroke-width="1" />` +
        `<text x="${e.labelPos.x}" y="${e.labelPos.y + 3.5}" text-anchor="middle" font-family='${activePreset.monoFont}' font-size="10" fill="${c.textMuted}">${escapeXml(short)}</text>`
      );
    }
    return `<path d="${pathD}" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash} marker-end="${markerIdFor(color)}" />`;
  }).join('\n    ');

  const nodesSvg = layout.nodes.map((n) => {
    const isPill = n.kind === 'route' || n.kind === 'event';
    const heat = heatmapOn && !isPill && n.kind !== 'dynamic' ? heatmapColorsFor(n.codeSize, isDarkTheme) : null;
    const nc = heat || nodeColorsFor(activePreset, n.kind);
    const rx = isPill ? n.height / 2 : activePreset.cornerRadius;
    const sw = isPill ? 1.8 : (heat ? 1.8 : (isSketch ? 1.5 : (isMinimal ? 1.1 : 1.4)));
    const dash = nc.dashed && !isMinimal ? ' stroke-dasharray="6 3"' : (n.kind === 'dynamic' ? ' stroke-dasharray="4 3"' : '');
    const accent = !isPill && !isMinimal && !isSketch
      ? `<rect x="${n.x + 6}" y="${n.y + 8}" width="4" height="${n.height - 16}" rx="2" fill="${nc.stroke}" />`
      : '';
    const innerFrame = !isMinimal && !isSketch && nc.double
      ? `<rect x="${n.x + 3.5}" y="${n.y + 3.5}" width="${n.width - 7}" height="${n.height - 7}" rx="${Math.max(2, rx - 2)}" fill="none" stroke="${nc.stroke}" stroke-opacity="0.4" stroke-width="1" />`
      : '';
    const heatBadge = heat && n.codeSize > 0
      ? (() => {
          const kbTxt = formatKbShort(n.codeSize);
          const bw = Math.max(40, kbTxt.length * 6.2 + 10);
          const bx = n.x + n.width - bw - 6;
          const by = n.y + 6;
          return `<rect x="${bx}" y="${by}" width="${bw}" height="15" rx="7.5" fill="${heat.badgeBg}" />` +
            `<text x="${bx + bw / 2}" y="${by + 10.5}" text-anchor="middle" font-family='${activePreset.monoFont}' font-size="9" font-weight="700" fill="${heat.badgeText}">${escapeXml(kbTxt)}</text>`;
        })()
      : '';
    const textX = isPill ? n.x + n.width / 2 : (isMinimal || isSketch ? n.x + 14 : n.x + 18);
    const anchor = isPill ? 'middle' : 'start';
    const titleY = isPill ? n.y + n.height / 2 + 4.5 : n.y + 24;
    const titleFont = isPill ? activePreset.monoFont : activePreset.fontFamily;
    const maxTitleChars = Math.max(10, Math.floor((n.width - (heatBadge ? 72 : 28)) / 7.4));
    const maxSubChars = Math.max(16, Math.floor((n.width - 26) / 6.0));
    const titleStr = truncateLabel(n.label, maxTitleChars);
    const sizeTxt = !isMinimal && !isSketch && !heat && n.codeSize > 0 ? ` · ${formatKbShort(n.codeSize)}` : '';
    const subStr = n.sublabel ? truncateLabel(`${n.sublabel}${sizeTxt}`, maxSubChars) : '';
    const sub = !isPill && subStr
      ? `<text x="${textX}" y="${n.y + 42}" font-family='${isMinimal || isSketch ? activePreset.fontFamily : activePreset.monoFont}' font-size="10" fill="${c.textMuted}">${escapeXml(subStr)}</text>`
      : '';

    const filterAttr = hasShadow ? ' filter="url(#card-shadow)"' : '';
    const boxMarkup = isSketch && !isPill
      ? `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="${rx}" fill="${nc.fill}" stroke="none" />` +
        `<path d="${sketchRectStrokePath(n.x, n.y, n.width, n.height, n.id, 2)}" fill="none" stroke="${nc.stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash} />`
      : `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="${rx}" fill="${nc.fill}" stroke="${nc.stroke}" stroke-width="${sw}"${dash}${filterAttr} />`;

    return `<g>` +
      `${boxMarkup}${accent}${innerFrame}${heatBadge}` +
      `<text x="${textX}" y="${titleY}" text-anchor="${anchor}" font-family='${titleFont}' font-size="12.5" font-weight="600" fill="${nc.text}">${escapeXml(titleStr)}</text>` +
      `${sub}</g>`;
  }).join('\n    ');

  let footerSvg = '';
  if (showLegend) {
    const fy = h - footerH + 14;
    let lx = 22;
    const items = heatmapOn
      ? [
          { label: '< 5 KB', nc: heatmapColorsFor(1024, isDarkTheme) },
          { label: '5–15 KB', nc: heatmapColorsFor(8 * 1024, isDarkTheme) },
          { label: '15–40 KB', nc: heatmapColorsFor(20 * 1024, isDarkTheme) },
          { label: '>= 40 KB', nc: heatmapColorsFor(50 * 1024, isDarkTheme) }
        ].map((item) => {
          const out = `<g transform="translate(${lx}, ${fy})">` +
            `<rect x="0" y="0" width="12" height="12" rx="3" fill="${item.nc.fill}" stroke="${item.nc.stroke}" stroke-width="1.6" />` +
            `<text x="18" y="9.5" font-family='${activePreset.monoFont}' font-size="10.5" fill="${c.textMuted}">${escapeXml(item.label)}</text>` +
            `</g>`;
          lx += 36 + item.label.length * 6.5;
          return out;
        })
      : legendDefs.map((item) => {
          const nc = nodeColorsFor(activePreset, item.kind);
          const swRx = item.pill ? 6 : Math.min(3, activePreset.cornerRadius);
          const dash = item.dashed ? ' stroke-dasharray="3 2"' : '';
          const out = `<g transform="translate(${lx}, ${fy})">` +
            `<rect x="0" y="0" width="12" height="12" rx="${swRx}" fill="${nc.fill}" stroke="${nc.stroke}" stroke-width="1.5"${dash} />` +
            `<text x="18" y="9.5" font-family='${activePreset.fontFamily}' font-size="11" fill="${c.textMuted}">${escapeXml(item.label)}</text>` +
            `</g>`;
          lx += 34 + item.label.length * 6.5;
          return out;
        });
    footerSvg = `<g>` +
      `<line x1="22" y1="${h - footerH + 2}" x2="${w - 22}" y2="${h - footerH + 2}" stroke="${c.border}" stroke-opacity="0.45" stroke-width="1" />` +
      items.join('') +
      `</g>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(meta.title || 'Slice.js Architecture Diagram')}">
  <defs>
    ${shadowDef}
    ${gridDefs}
    ${markersSvg}
  </defs>
  <rect width="${w}" height="${h}" fill="${c.bg}" />
  ${gridRect}
  ${blueprintFrame}
  ${headerSvg}
  <g transform="translate(0, ${headerH})">
    ${groupsSvg}
    ${edgesSvg}
    ${nodesSvg}
    ${edgeLabelsSvg.join('\n    ')}
  </g>
  ${footerSvg}
</svg>
`;
}

// ============================================================================
// 4. D2 Declarative Architecture Language (.d2)
// ============================================================================

function d2Id(id) {
  return String(id || 'node').replace(/[^a-zA-Z0-9_]/g, '_');
}

function d2String(value) {
  return JSON.stringify(String(value ?? ''));
}

export function exportD2(graph, preset, options = {}) {
  const dir = options.direction === 'LR' ? 'right' : 'down';
  const lines = [
    `# Generated by slicejs-cli (preset: ${preset.id})`,
    `direction: ${dir}`,
    ''
  ];

  const idMap = new Map();
  const usedIds = new Set();
  for (const n of graph.nodes || []) {
    let base = d2Id(n.id);
    if (/^[0-9]/.test(base)) base = `n_${base}`;
    let candidate = base;
    let i = 2;
    while (usedIds.has(candidate)) candidate = `${base}_${i++}`;
    usedIds.add(candidate);
    idMap.set(n.id, candidate);

    const nc = nodeColorsFor(preset, n.kind);
    const shape = n.kind === 'route' || n.kind === 'event'
      ? 'oval'
      : n.kind === 'service'
        ? 'cylinder'
        : n.kind === 'dynamic'
          ? 'hexagon'
          : 'rectangle';

    lines.push(`${candidate}: ${d2String(n.label)} {`);
    lines.push(`  shape: ${shape}`);
    lines.push(`  style.fill: ${d2String(nc.fill)}`);
    lines.push(`  style.stroke: ${d2String(nc.stroke)}`);
    lines.push(`  style.font-color: ${d2String(nc.text)}`);
    if (nc.dashed) lines.push('  style.stroke-dash: 4');
    lines.push('}');
  }

  lines.push('');
  for (const e of graph.edges || []) {
    const a = idMap.get(e.from);
    const b = idMap.get(e.to);
    if (!a || !b) continue;
    const color = edgeColorFor(preset, e);
    const label = e.isCycle ? 'cycle' : (e.label || '');
    const suffix = label ? `: ${d2String(label)}` : '';
    const styleProps = [`style.stroke: ${d2String(color)}`];
    if (isDashedEdge(e)) styleProps.push('style.stroke-dash: 4');
    lines.push(`${a} -> ${b}${suffix} { ${styleProps.join('; ')} }`);
  }

  return `${lines.join('\n')}\n`;
}
