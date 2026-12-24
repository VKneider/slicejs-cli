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
  const c = preset.colors;
  const headerH = meta.title ? 40 : 0;
  const w = Math.max(320, Math.ceil(layout.width));
  const h = Math.max(180, Math.ceil(layout.height + headerH));
  const isMinimal = preset.style === 'minimal';

  // Unique arrow marker per color used in edges
  const usedColors = new Map();
  const markerIdFor = (color) => {
    if (!usedColors.has(color)) usedColors.set(color, `arr-${usedColors.size}`);
    return `url(#${usedColors.get(color)})`;
  };
  for (const e of layout.edges) markerIdFor(edgeColorFor(preset, e));

  const markersSvg = [...usedColors.entries()].map(([color, id]) => (
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
    `<path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${color}" />` +
    `</marker>`
  )).join('\n    ');

  const gridDefs = preset.grid
    ? `<pattern id="grid-minor" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="${c.gridMinor}" stroke-width="1" /></pattern>
    <pattern id="grid-major" width="120" height="120" patternUnits="userSpaceOnUse"><rect width="120" height="120" fill="url(#grid-minor)" /><path d="M 120 0 L 0 0 0 120" fill="none" stroke="${c.gridMajor}" stroke-width="1" /></pattern>`
    : '';

  const gridRect = preset.grid ? `<rect width="${w}" height="${h}" fill="url(#grid-major)" />` : '';

  const headerSvg = meta.title
    ? `<g transform="translate(20, 14)">
      <text x="0" y="14" font-family='${preset.fontFamily}' font-size="13" font-weight="700" fill="${c.text}">${escapeXml(meta.title)}</text>
      <text x="${w - 40}" y="14" text-anchor="end" font-family='${preset.monoFont}' font-size="10.5" fill="${c.textMuted}">Slice.js · ${escapeXml(preset.label)}</text>
    </g>`
    : '';

  const groupsSvg = (layout.groups || []).map((g) => (
    `<rect x="${g.x}" y="${g.y}" width="${g.width}" height="${g.height}" rx="${Math.max(4, preset.cornerRadius)}" fill="${c.shell.fill}" fill-opacity="0.22" stroke="${c.shell.stroke}" stroke-opacity="0.45" ${isMinimal ? '' : 'stroke-dasharray="5 4"'} stroke-width="1.1" />` +
    `<text x="${g.x + 10}" y="${g.y + 17}" font-family='${preset.monoFont}' font-size="10.5" font-weight="600" fill="${c.shell.stroke}">${escapeXml(g.label)}</text>`
  )).join('\n    ');

  const edgesSvg = layout.edges.map((e) => {
    const color = edgeColorFor(preset, e);
    const dash = isDashedEdge(e) ? ' stroke-dasharray="5 4"' : '';
    const sw = e.isCycle ? 2.2 : (e.kind === 'route' ? 1.9 : (isMinimal ? 1.25 : 1.5));
    let lbl = '';
    const text = e.isCycle ? 'cycle' : (!isMinimal ? (e.label || '') : '');
    if (text && e.labelPos) {
      const short = text.length > 24 ? `${text.slice(0, 23)}…` : text;
      const lw = Math.max(36, short.length * 6.2 + 12);
      lbl = `<rect x="${e.labelPos.x - lw / 2}" y="${e.labelPos.y - 9}" width="${lw}" height="18" rx="4" fill="${c.surface}" stroke="${c.border}" stroke-width="1" />` +
        `<text x="${e.labelPos.x}" y="${e.labelPos.y + 3.5}" text-anchor="middle" font-family='${preset.monoFont}' font-size="10" fill="${c.textMuted}">${escapeXml(short)}</text>`;
    }
    return `<path d="${e.svgPath}" fill="none" stroke="${color}" stroke-width="${sw}"${dash} marker-end="${markerIdFor(color)}" />${lbl}`;
  }).join('\n    ');

  const nodesSvg = layout.nodes.map((n) => {
    const nc = nodeColorsFor(preset, n.kind);
    const isPill = n.kind === 'route' || n.kind === 'event';
    const rx = isPill ? n.height / 2 : preset.cornerRadius;
    const sw = isPill ? 1.8 : (isMinimal ? 1.1 : 1.4);
    const dash = nc.dashed && !isMinimal ? ' stroke-dasharray="6 3"' : (n.kind === 'dynamic' ? ' stroke-dasharray="4 3"' : '');
    const accent = !isPill && !isMinimal
      ? `<rect x="${n.x + 6}" y="${n.y + 8}" width="4" height="${n.height - 16}" rx="2" fill="${nc.stroke}" />`
      : '';
    const innerFrame = !isMinimal && nc.double
      ? `<rect x="${n.x + 3.5}" y="${n.y + 3.5}" width="${n.width - 7}" height="${n.height - 7}" rx="${Math.max(2, rx - 2)}" fill="none" stroke="${nc.stroke}" stroke-opacity="0.4" stroke-width="1" />`
      : '';
    const textX = isPill ? n.x + n.width / 2 : (isMinimal ? n.x + 14 : n.x + 18);
    const anchor = isPill ? 'middle' : 'start';
    const titleY = isPill ? n.y + n.height / 2 + 4.5 : n.y + 24;
    const titleFont = isPill ? preset.monoFont : preset.fontFamily;
    const sizeTxt = !isMinimal && n.codeSize > 0 ? ` · ${formatKbShort(n.codeSize)}` : '';
    const sub = !isPill && n.sublabel
      ? `<text x="${textX}" y="${n.y + 42}" font-family='${isMinimal ? preset.fontFamily : preset.monoFont}' font-size="10" fill="${c.textMuted}">${escapeXml(n.sublabel + sizeTxt)}</text>`
      : '';

    return `<g>` +
      `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="${rx}" fill="${nc.fill}" stroke="${nc.stroke}" stroke-width="${sw}"${dash} />` +
      `${accent}${innerFrame}` +
      `<text x="${textX}" y="${titleY}" text-anchor="${anchor}" font-family='${titleFont}' font-size="12.5" font-weight="600" fill="${nc.text}">${escapeXml(n.label)}</text>` +
      `${sub}</g>`;
  }).join('\n    ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(meta.title || 'Slice.js Architecture Diagram')}">
  <defs>
    ${gridDefs}
    ${markersSvg}
  </defs>
  <rect width="${w}" height="${h}" fill="${c.bg}" />
  ${gridRect}
  ${headerSvg}
  <g transform="translate(0, ${headerH})">
    ${groupsSvg}
    ${edgesSvg}
    ${nodesSvg}
  </g>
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
