/**
 * Shared visual design system and export presets for all Slice.js CLI diagrams
 * (component hierarchy & event flow).
 *
 * Pure ESM with zero Node.js built-in imports so both Node CLI exporters and
 * inline browser HTML viewers share the exact same presets and palettes.
 */

export const VALID_STYLES = new Set(['engineering', 'minimal']);

export const SLICE_MARK_PATHS =
  '<path fill="currentColor" d="M9 22 C35 4 65 4 91 22 C93 23.4 93.4 26 92 28 L87.5 34.5 C64 19 36 19 12.5 34.5 L8 28 C6.6 26 7 23.4 9 22 Z" />' +
  '<path fill-rule="evenodd" clip-rule="evenodd" fill="currentColor" d="M16 39 C38 25 62 25 84 39 C74.5 58 64 76.5 62 92 L62 98.5 A 5.25 5.25 0 0 1 51.5 98.5 L51.5 93 A 2.75 2.75 0 0 0 46 93 L46 107.5 A 5.5 5.5 0 0 1 35 107.5 L35 90 C33.8 75 24.5 57.5 16 39 Z M38 50 m-7.5 0 a7.5 7.5 0 1 0 15 0 a7.5 7.5 0 1 0 -15 0 M61 58 m-7 0 a7 7 0 1 0 14 0 a7 7 0 1 0 -14 0 M45.5 73 m-6.5 0 a6.5 6.5 0 1 0 13 0 a6.5 6.5 0 1 0 -13 0" />';

export const SLICE_SUN_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="4"></circle>' +
  '<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>' +
  '</svg>';

/**
 * Curated export & visual presets shared across HTML, SVG, PNG, Draw.io,
 * Excalidraw, D2, and Mermaid.
 */
export const DIAGRAM_PRESETS = {
  'slice-engineering': {
    id: 'slice-engineering',
    label: 'Slice Engineering',
    description: 'Deep Ocean & Petrol blueprint grid with full technical metrics',
    theme: 'dark',
    style: 'engineering',
    grid: true,
    sketch: false,
    roughness: 0,
    cornerRadius: 7,
    fontFamily: '"IBM Plex Sans", system-ui, sans-serif',
    monoFont: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    excalidrawFont: 2,
    colors: {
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
      shell: { fill: '#112a3a', stroke: '#22a6d4', text: '#ecf5f9', dashed: true },
      component: { fill: '#10202b', stroke: '#22a6d4', text: '#ecf5f9' },
      visual: { fill: '#0d1b24', stroke: '#6e94aa', text: '#cfe2ed' },
      service: { fill: '#0c2627', stroke: '#14b8a6', text: '#ecf5f9', double: true },
      dynamic: { fill: '#261e0f', stroke: '#f59e0b', text: '#fcd34d', dashed: true },
      event: { fill: '#0d2736', stroke: '#38c6f4', text: '#38c6f4' },
      emitter: { fill: '#112a3a', stroke: '#22a6d4', text: '#ecf5f9' },
      listener: { fill: '#0c2627', stroke: '#14b8a6', text: '#ecf5f9' },
      both: { fill: '#0d1b24', stroke: '#6e94aa', text: '#ecf5f9' },
      cycle: '#ef4444'
    }
  },
  'slice-minimal': {
    id: 'slice-minimal',
    label: 'Slice Minimal',
    description: 'Clean Porcelain Mist canvas for READMEs, docs, and slides',
    theme: 'light',
    style: 'minimal',
    grid: false,
    sketch: false,
    roughness: 0,
    cornerRadius: 10,
    fontFamily: '"IBM Plex Sans", system-ui, sans-serif',
    monoFont: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    excalidrawFont: 2,
    colors: {
      bg: '#f6fafc',
      gridMinor: 'transparent',
      gridMajor: 'transparent',
      surface: '#ffffff',
      surfaceRaised: '#ebf3f7',
      border: '#c8dce6',
      text: '#0f212d',
      textMuted: '#4a6577',
      edge: '#8da9ba',
      route: { fill: '#e3f4f9', stroke: '#0e7490', text: '#0e7490' },
      shell: { fill: '#edf7fc', stroke: '#0284c7', text: '#0f212d', dashed: false },
      component: { fill: '#ffffff', stroke: '#0e7490', text: '#0f212d' },
      visual: { fill: '#f3f7fa', stroke: '#9ab4c4', text: '#2c4454' },
      service: { fill: '#e8f7f4', stroke: '#0f766e', text: '#0f212d', double: false },
      dynamic: { fill: '#fef7e6', stroke: '#d97706', text: '#92400e', dashed: true },
      event: { fill: '#e3f4f9', stroke: '#0e7490', text: '#0e7490' },
      emitter: { fill: '#edf7fc', stroke: '#0284c7', text: '#0f212d' },
      listener: { fill: '#e8f7f4', stroke: '#0f766e', text: '#0f212d' },
      both: { fill: '#f3f7fa', stroke: '#5c7a8c', text: '#0f212d' },
      cycle: '#dc2626'
    }
  },
  'drawio-classic': {
    id: 'drawio-classic',
    label: 'Draw.io Classic',
    description: 'Clean diagrams.net paper grid with soft-shadow architectural blocks',
    theme: 'light',
    style: 'engineering',
    grid: true,
    shadow: true,
    sketch: false,
    roughness: 0,
    cornerRadius: 6,
    fontFamily: '"IBM Plex Sans", "Helvetica Neue", Arial, sans-serif',
    monoFont: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    excalidrawFont: 2,
    colors: {
      bg: '#ffffff',
      gridMinor: 'rgba(148, 163, 184, 0.14)',
      gridMajor: 'rgba(148, 163, 184, 0.28)',
      surface: '#ffffff',
      surfaceRaised: '#f8fafc',
      border: '#cbd5e1',
      text: '#1f2937',
      textMuted: '#64748b',
      edge: '#475569',
      route: { fill: '#dae8fc', stroke: '#6c8ebf', text: '#1e3a5f' },
      shell: { fill: '#fff2cc', stroke: '#d6b656', text: '#5c4813', dashed: true },
      component: { fill: '#ffffff', stroke: '#6c8ebf', text: '#1f2937' },
      visual: { fill: '#f5f5f5', stroke: '#8c8c8c', text: '#333333' },
      service: { fill: '#d5e8d4', stroke: '#82b366', text: '#1f4d2b', double: true },
      dynamic: { fill: '#ffe6cc', stroke: '#d79b00', text: '#6b4700', dashed: true },
      event: { fill: '#dae8fc', stroke: '#6c8ebf', text: '#1e3a5f' },
      emitter: { fill: '#fff2cc', stroke: '#d6b656', text: '#5c4813' },
      listener: { fill: '#d5e8d4', stroke: '#82b366', text: '#1f4d2b' },
      both: { fill: '#e1d5e7', stroke: '#9673a6', text: '#3e274b' },
      cycle: '#b85450'
    }
  },
  'blueprint-cad': {
    id: 'blueprint-cad',
    label: 'Blueprint CAD',
    description: 'High-contrast technical navy schematic with sharp right-angle geometry',
    theme: 'dark',
    style: 'engineering',
    grid: true,
    sketch: false,
    roughness: 0,
    cornerRadius: 2,
    fontFamily: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    monoFont: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    excalidrawFont: 3,
    colors: {
      bg: '#0a192f',
      gridMinor: 'rgba(100, 255, 218, 0.055)',
      gridMajor: 'rgba(100, 255, 218, 0.13)',
      surface: '#112240',
      surfaceRaised: '#1b3155',
      border: '#2d4b73',
      text: '#e6f1ff',
      textMuted: '#8892b0',
      edge: '#5678a0',
      route: { fill: '#112240', stroke: '#64ffda', text: '#64ffda' },
      shell: { fill: '#13284a', stroke: '#57cbff', text: '#e6f1ff', dashed: true },
      component: { fill: '#112240', stroke: '#57cbff', text: '#e6f1ff' },
      visual: { fill: '#0e1e38', stroke: '#5c7a99', text: '#ccd6f6' },
      service: { fill: '#0d2938', stroke: '#64ffda', text: '#e6f1ff', double: true },
      dynamic: { fill: '#2a2212', stroke: '#ffd166', text: '#ffd166', dashed: true },
      event: { fill: '#112240', stroke: '#64ffda', text: '#64ffda' },
      emitter: { fill: '#13284a', stroke: '#57cbff', text: '#e6f1ff' },
      listener: { fill: '#0d2938', stroke: '#64ffda', text: '#e6f1ff' },
      both: { fill: '#0e1e38', stroke: '#8892b0', text: '#e6f1ff' },
      cycle: '#ff6b6b'
    }
  },
  'sketch-board': {
    id: 'sketch-board',
    label: 'Sketch Board',
    description: 'Warm whiteboard aesthetic (enables hand-drawn style in Draw.io & Excalidraw)',
    theme: 'light',
    style: 'minimal',
    grid: false,
    sketch: true,
    roughness: 1,
    cornerRadius: 12,
    fontFamily: '"Segoe Print", "Comic Sans MS", "Bradley Hand", system-ui, sans-serif',
    monoFont: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    excalidrawFont: 1,
    colors: {
      bg: '#faf8f5',
      gridMinor: 'transparent',
      gridMajor: 'transparent',
      surface: '#ffffff',
      surfaceRaised: '#f3efe8',
      border: '#d6cfc2',
      text: '#1e293b',
      textMuted: '#64748b',
      edge: '#475569',
      route: { fill: '#dbeafe', stroke: '#1d4ed8', text: '#1e3a8a' },
      shell: { fill: '#e0f2fe', stroke: '#0369a1', text: '#0c4a6e', dashed: true },
      component: { fill: '#ffffff', stroke: '#334155', text: '#0f172a' },
      visual: { fill: '#f1f5f9', stroke: '#64748b', text: '#334155' },
      service: { fill: '#dcfce7', stroke: '#15803d', text: '#14532d', double: false },
      dynamic: { fill: '#fef3c7', stroke: '#b45309', text: '#78350f', dashed: true },
      event: { fill: '#dbeafe', stroke: '#1d4ed8', text: '#1e3a8a' },
      emitter: { fill: '#e0f2fe', stroke: '#0369a1', text: '#0c4a6e' },
      listener: { fill: '#dcfce7', stroke: '#15803d', text: '#14532d' },
      both: { fill: '#f1f5f9', stroke: '#475569', text: '#1e293b' },
      cycle: '#b91c1c'
    }
  },
  'monochrome-print': {
    id: 'monochrome-print',
    label: 'Monochrome Print',
    description: 'High-contrast B&W editorial style for RFCs, PDFs, and papers',
    theme: 'light',
    style: 'minimal',
    grid: false,
    sketch: false,
    roughness: 0,
    cornerRadius: 4,
    fontFamily: '"IBM Plex Sans", system-ui, sans-serif',
    monoFont: '"IBM Plex Mono", ui-monospace, Consolas, monospace',
    excalidrawFont: 2,
    colors: {
      bg: '#ffffff',
      gridMinor: 'transparent',
      gridMajor: 'transparent',
      surface: '#ffffff',
      surfaceRaised: '#f3f4f6',
      border: '#d1d5db',
      text: '#111827',
      textMuted: '#4b5563',
      edge: '#374151',
      route: { fill: '#111827', stroke: '#111827', text: '#ffffff' },
      shell: { fill: '#f9fafb', stroke: '#111827', text: '#111827', dashed: true },
      component: { fill: '#ffffff', stroke: '#111827', text: '#111827' },
      visual: { fill: '#f3f4f6', stroke: '#6b7280', text: '#1f2937' },
      service: { fill: '#ffffff', stroke: '#111827', text: '#111827', double: true },
      dynamic: { fill: '#f9fafb', stroke: '#374151', text: '#111827', dashed: true },
      event: { fill: '#111827', stroke: '#111827', text: '#ffffff' },
      emitter: { fill: '#ffffff', stroke: '#111827', text: '#111827' },
      listener: { fill: '#f3f4f6', stroke: '#111827', text: '#111827' },
      both: { fill: '#e5e7eb', stroke: '#374151', text: '#111827' },
      cycle: '#000000'
    }
  }
};

export const VALID_PRESETS = new Set(Object.keys(DIAGRAM_PRESETS));

export function normalizeDiagramStyle(value, fallback = 'engineering') {
  if (!value) return fallback;
  const v = String(value).trim().toLowerCase();
  if (v === 'eng' || v === 'blueprint' || v === 'technical' || v === 'ingenieria' || v === 'ingeniería') {
    return 'engineering';
  }
  if (v === 'min' || v === 'minimalist' || v === 'minimalista' || v === 'clean') {
    return 'minimal';
  }
  return v;
}

export function normalizeDiagramPreset(value, fallback = 'slice-engineering') {
  if (!value) return fallback;
  const v = String(value).trim().toLowerCase();
  if (DIAGRAM_PRESETS[v]) return v;
  const aliases = {
    engineering: 'slice-engineering',
    eng: 'slice-engineering',
    ocean: 'slice-engineering',
    default: 'slice-engineering',
    minimal: 'slice-minimal',
    min: 'slice-minimal',
    porcelain: 'slice-minimal',
    clean: 'slice-minimal',
    blueprint: 'blueprint-cad',
    cad: 'blueprint-cad',
    schematic: 'blueprint-cad',
    drawio: 'drawio-classic',
    diagrams: 'drawio-classic',
    classic: 'drawio-classic',
    architecture: 'drawio-classic',
    sketch: 'sketch-board',
    whiteboard: 'sketch-board',
    excalidraw: 'sketch-board',
    workshop: 'sketch-board',
    monochrome: 'monochrome-print',
    mono: 'monochrome-print',
    print: 'monochrome-print',
    paper: 'monochrome-print',
    rfc: 'monochrome-print'
  };
  return aliases[v] || v;
}

export function getDiagramPreset(presetOrStyle) {
  const key = normalizeDiagramPreset(presetOrStyle, 'slice-engineering');
  return DIAGRAM_PRESETS[key] || DIAGRAM_PRESETS['slice-engineering'];
}

/**
 * Returns a theme-matched copy of a preset so toggling Dark/Light in the
 * browser explorer always produces WYSIWYG SVG/PNG/Draw.io/Excalidraw exports.
 */
export function resolvePresetForTheme(preset, theme) {
  if (!preset) return DIAGRAM_PRESETS['slice-engineering'];
  const targetTheme = theme === 'light' ? 'light' : 'dark';
  if (preset.theme === targetTheme) return preset;
  if (preset.id === 'slice-engineering' && targetTheme === 'light') {
    const light = DIAGRAM_PRESETS['slice-minimal'];
    return {
      ...preset,
      theme: 'light',
      colors: {
        ...light.colors,
        gridMinor: 'rgba(14, 116, 144, 0.065)',
        gridMajor: 'rgba(14, 116, 144, 0.13)',
        shell: { ...light.colors.shell, dashed: true },
        service: { ...light.colors.service, double: true }
      }
    };
  }
  if (preset.id === 'slice-minimal' && targetTheme === 'dark') {
    const dark = DIAGRAM_PRESETS['slice-engineering'];
    return {
      ...preset,
      theme: 'dark',
      colors: {
        ...dark.colors,
        gridMinor: 'transparent',
        gridMajor: 'transparent',
        shell: { ...dark.colors.shell, dashed: false },
        service: { ...dark.colors.service, double: false }
      }
    };
  }
  return preset;
}

export function buildMermaidClassDefs(presetOrId, domain = 'component') {
  const preset = typeof presetOrId === 'string' ? getDiagramPreset(presetOrId) : (presetOrId || DIAGRAM_PRESETS['slice-minimal']);
  const c = preset.colors;
  if (domain === 'event') {
    return [
      `   classDef event fill:${c.event.fill},stroke:${c.event.stroke},color:${c.event.text},stroke-width:2px`,
      `   classDef emitter fill:${c.emitter.fill},stroke:${c.emitter.stroke},color:${c.emitter.text},stroke-width:1.5px`,
      `   classDef listener fill:${c.listener.fill},stroke:${c.listener.stroke},color:${c.listener.text},stroke-width:1.5px`,
      `   classDef both fill:${c.both.fill},stroke:${c.both.stroke},color:${c.both.text},stroke-width:1.5px`,
      `   classDef dynamic fill:${c.dynamic.fill},stroke:${c.dynamic.stroke},color:${c.dynamic.text},stroke-dasharray: 4 4`
    ];
  }
  return [
    `  classDef route fill:${c.route.fill},stroke:${c.route.stroke},color:${c.route.text},stroke-width:2px`,
    `  classDef shell fill:${c.shell.fill},stroke:${c.shell.stroke},color:${c.shell.text},stroke-width:2px,stroke-dasharray: 5 3`,
    `  classDef component fill:${c.component.fill},stroke:${c.component.stroke},color:${c.component.text},stroke-width:1.5px`,
    `  classDef visual fill:${c.visual.fill},stroke:${c.visual.stroke},color:${c.visual.text},stroke-width:1.25px`,
    `  classDef service fill:${c.service.fill},stroke:${c.service.stroke},color:${c.service.text},stroke-width:1.5px`,
    `  classDef dynamic fill:${c.dynamic.fill},stroke:${c.dynamic.stroke},color:${c.dynamic.text},stroke-dasharray: 4 3`
  ];
}

export const SLICE_MERMAID_COMPONENT_CLASSES = buildMermaidClassDefs('slice-minimal', 'component');
export const SLICE_MERMAID_EVENT_CLASSES = buildMermaidClassDefs('slice-minimal', 'event');

export const SLICE_BRAND_TOKENS_CSS = `
/* =========================================================================
   SLICE.JS OFFICIAL SYSTEM — DEEP OCEAN & PETROL + EXPORT PRESETS
   ========================================================================= */
:root,
:root[data-theme="dark"] {
  color-scheme: dark;
  --font-sans: "IBM Plex Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, "Cascadia Code", Consolas, monospace;

  --bg: #09141b;
  --bg-grid-minor: rgba(56, 198, 244, 0.055);
  --bg-grid-major: rgba(56, 198, 244, 0.11);
  --surface: #10202b;
  --surface-raised: #182d3c;
  --surface-hover: #1f394b;
  --border: #244054;
  --border-subtle: rgba(236, 245, 249, 0.10);
  --border-strong: rgba(34, 166, 212, 0.45);

  --text: #ecf5f9;
  --text-secondary: #8ba8ba;
  --text-muted: #648092;

  --primary: #22a6d4;
  --primary-bright: #38c6f4;
  --primary-soft: rgba(34, 166, 212, 0.14);
  --secondary: #14b8a6;
  --secondary-soft: rgba(20, 184, 166, 0.14);
  --warning: #f59e0b;
  --warning-soft: rgba(245, 158, 11, 0.14);
  --danger: #ef4444;
  --danger-soft: rgba(239, 68, 68, 0.14);

  --mark-color: #ecf5f9;
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.34), 0 3px 10px rgba(0, 0, 0, 0.38);
  --shadow-md: 0 4px 12px rgba(0, 0, 0, 0.42), 0 12px 28px -8px rgba(0, 0, 0, 0.52);

  --c-route: #38c6f4;
  --c-route-bg: #0d2736;
  --c-route-text: #38c6f4;
  --c-shell: #22a6d4;
  --c-shell-bg: #112a3a;
  --c-comp: #22a6d4;
  --c-comp-bg: #10202b;
  --c-visual: #6e94aa;
  --c-visual-bg: #0d1b24;
  --c-service: #14b8a6;
  --c-service-bg: #0c2627;
  --c-dynamic: #f59e0b;
  --c-dynamic-bg: #261e0f;
  --c-cycle: #ef4444;
  --c-edge: #3b586b;
  --c-upstream: #38c6f4;
  --c-downstream: #14b8a6;
}

:root[data-theme="light"] {
  color-scheme: light;

  --bg: #f6fafc;
  --bg-grid-minor: rgba(14, 116, 144, 0.065);
  --bg-grid-major: rgba(14, 116, 144, 0.13);
  --surface: #ffffff;
  --surface-raised: #ebf3f7;
  --surface-hover: #ddeaf1;
  --border: #c8dce6;
  --border-subtle: rgba(15, 33, 45, 0.09);
  --border-strong: rgba(14, 116, 144, 0.38);

  --text: #0f212d;
  --text-secondary: #4a6577;
  --text-muted: #64748b;

  --primary: #0e7490;
  --primary-bright: #0e7490;
  --primary-soft: rgba(14, 116, 144, 0.10);
  --secondary: #0f766e;
  --secondary-soft: rgba(15, 118, 110, 0.10);
  --warning: #d97706;
  --warning-soft: rgba(217, 119, 6, 0.11);
  --danger: #dc2626;
  --danger-soft: rgba(220, 38, 38, 0.10);

  --mark-color: #0e7490;
  --shadow-sm: 0 1px 2px rgba(15, 33, 45, 0.05), 0 3px 10px rgba(15, 33, 45, 0.07);
  --shadow-md: 0 4px 12px rgba(15, 33, 45, 0.09), 0 12px 28px -8px rgba(15, 33, 45, 0.14);

  --c-route: #0e7490;
  --c-route-bg: #e3f4f9;
  --c-route-text: #0e7490;
  --c-shell: #0284c7;
  --c-shell-bg: #e8f5fc;
  --c-comp: #0e7490;
  --c-comp-bg: #ffffff;
  --c-visual: #5c7a8c;
  --c-visual-bg: #f1f6f9;
  --c-service: #0f766e;
  --c-service-bg: #e6f6f3;
  --c-dynamic: #d97706;
  --c-dynamic-bg: #fef7e6;
  --c-cycle: #dc2626;
  --c-edge: #93aebf;
  --c-upstream: #0284c7;
  --c-downstream: #0f766e;
}

/* Additional curated presets */
:root[data-preset="blueprint-cad"] {
  --bg: #0a192f;
  --bg-grid-minor: rgba(100, 255, 218, 0.055);
  --bg-grid-major: rgba(100, 255, 218, 0.13);
  --surface: #112240;
  --surface-raised: #1b3155;
  --border: #2d4b73;
  --border-strong: rgba(100, 255, 218, 0.42);
  --text: #e6f1ff;
  --text-secondary: #a8b2d1;
  --text-muted: #8892b0;
  --primary: #57cbff;
  --primary-bright: #64ffda;
  --primary-soft: rgba(100, 255, 218, 0.12);
  --secondary: #64ffda;
  --c-route: #64ffda;
  --c-route-bg: #112240;
  --c-route-text: #64ffda;
  --c-shell: #57cbff;
  --c-shell-bg: #13284a;
  --c-comp: #57cbff;
  --c-comp-bg: #112240;
  --c-visual: #5c7a99;
  --c-visual-bg: #0e1e38;
  --c-service: #64ffda;
  --c-service-bg: #0d2938;
  --c-dynamic: #ffd166;
  --c-dynamic-bg: #2a2212;
  --c-cycle: #ff6b6b;
  --c-edge: #5678a0;
  --c-upstream: #57cbff;
  --c-downstream: #64ffda;
}

:root[data-preset="drawio-classic"] {
  --bg: #ffffff;
  --bg-grid-minor: rgba(148, 163, 184, 0.14);
  --bg-grid-major: rgba(148, 163, 184, 0.28);
  --surface: #ffffff;
  --surface-raised: #f8fafc;
  --surface-hover: #f1f5f9;
  --border: #cbd5e1;
  --border-subtle: rgba(15, 23, 42, 0.08);
  --border-strong: #6c8ebf;
  --text: #1f2937;
  --text-secondary: #475569;
  --text-muted: #64748b;
  --primary: #4a7ebb;
  --primary-bright: #3b6ea5;
  --primary-soft: rgba(108, 142, 191, 0.14);
  --secondary: #82b366;
  --mark-color: #3b6ea5;
  --c-route: #6c8ebf;
  --c-route-bg: #dae8fc;
  --c-route-text: #1e3a5f;
  --c-shell: #d6b656;
  --c-shell-bg: #fff2cc;
  --c-comp: #6c8ebf;
  --c-comp-bg: #ffffff;
  --c-visual: #8c8c8c;
  --c-visual-bg: #f5f5f5;
  --c-service: #82b366;
  --c-service-bg: #d5e8d4;
  --c-dynamic: #d79b00;
  --c-dynamic-bg: #ffe6cc;
  --c-cycle: #b85450;
  --c-edge: #475569;
  --c-upstream: #4a7ebb;
  --c-downstream: #4d8b55;
}

:root[data-preset="sketch-board"] {
  --font-sans: "Virgil", "Segoe Print", "Bradley Hand", "Comic Sans MS", system-ui, sans-serif;
  --bg: #faf8f5;
  --surface: #ffffff;
  --surface-raised: #f3efe8;
  --border: #d6cfc2;
  --border-strong: #94a3b8;
  --text: #1e293b;
  --text-secondary: #475569;
  --text-muted: #64748b;
  --primary: #0369a1;
  --primary-bright: #0369a1;
  --primary-soft: rgba(3, 105, 161, 0.10);
  --secondary: #15803d;
  --mark-color: #1e293b;
  --c-route: #1d4ed8;
  --c-route-bg: #dbeafe;
  --c-route-text: #1e3a8a;
  --c-shell: #0369a1;
  --c-shell-bg: #e0f2fe;
  --c-comp: #334155;
  --c-comp-bg: #ffffff;
  --c-visual: #64748b;
  --c-visual-bg: #f1f5f9;
  --c-service: #15803d;
  --c-service-bg: #dcfce7;
  --c-dynamic: #b45309;
  --c-dynamic-bg: #fef3c7;
  --c-cycle: #b91c1c;
  --c-edge: #64748b;
  --c-upstream: #1d4ed8;
  --c-downstream: #15803d;
}

:root[data-preset="monochrome-print"] {
  --bg: #ffffff;
  --surface: #ffffff;
  --surface-raised: #f3f4f6;
  --border: #d1d5db;
  --border-strong: #111827;
  --text: #111827;
  --text-secondary: #374151;
  --text-muted: #6b7280;
  --primary: #111827;
  --primary-bright: #111827;
  --primary-soft: rgba(17, 24, 39, 0.08);
  --secondary: #374151;
  --mark-color: #111827;
  --c-route: #111827;
  --c-route-bg: #111827;
  --c-route-text: #ffffff;
  --c-shell: #111827;
  --c-shell-bg: #f9fafb;
  --c-comp: #111827;
  --c-comp-bg: #ffffff;
  --c-visual: #6b7280;
  --c-visual-bg: #f3f4f6;
  --c-service: #111827;
  --c-service-bg: #ffffff;
  --c-dynamic: #374151;
  --c-dynamic-bg: #f9fafb;
  --c-cycle: #000000;
  --c-edge: #4b5563;
  --c-upstream: #111827;
  --c-downstream: #374151;
}
`;

export const SLICE_CHROME_CSS = `
* { box-sizing: border-box; }

.toolbar {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  padding: 6px 12px;
  min-height: 46px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  z-index: 20;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  margin-right: 2px;
}

.brand-mark { width: 19px; height: 22px; color: var(--mark-color); flex-shrink: 0; }
.brand-wordmark { font-weight: 700; font-size: 14px; letter-spacing: -0.025em; color: var(--text); line-height: 1; }
.brand-wordmark .js { color: var(--primary-bright); }
.brand-slash { color: var(--border); font-weight: 400; font-size: 15px; margin: 0 1px; }
.brand-project { font-family: var(--font-mono); font-size: 12px; font-weight: 500; color: var(--text-secondary); }
.brand-counts {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--surface-raised);
  border: 1px solid var(--border-subtle);
}

.sep { width: 1px; height: 18px; background: var(--border); margin: 0 2px; }
.spacer { flex: 1; }

select, input[type="search"], button { font: inherit; color: var(--text); }

.ctrl-select, .ctrl-input {
  height: 30px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  outline: none;
  font-size: 12px;
  transition: border-color 120ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 120ms;
}

.ctrl-select:focus, .ctrl-input:focus {
  border-color: var(--primary-bright);
  box-shadow: 0 0 0 2px var(--primary-soft);
}

.ctrl-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  transition: background 120ms, border-color 120ms, color 120ms;
}

.ctrl-btn:hover { background: var(--surface-raised); color: var(--text); }
.ctrl-btn.active { background: var(--primary-soft); border-color: var(--border-strong); color: var(--primary-bright); }
.ctrl-btn.warn { border-color: var(--warning); color: var(--warning); background: var(--warning-soft); }
.ctrl-btn.danger { border-color: var(--danger); color: var(--danger); background: var(--danger-soft); }
.ctrl-btn svg { width: 14px; height: 14px; flex-shrink: 0; }

.seg-group {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg);
}

.seg-group button {
  height: 28px;
  padding: 0 8px;
  border: 0;
  background: transparent;
  cursor: pointer;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.seg-group button.active { background: var(--surface-raised); color: var(--primary-bright); }

.slice-canvas-surface {
  background-color: var(--bg);
  background-image:
    linear-gradient(to right, var(--bg-grid-minor) 1px, transparent 1px),
    linear-gradient(to bottom, var(--bg-grid-minor) 1px, transparent 1px),
    linear-gradient(to right, var(--bg-grid-major) 1px, transparent 1px),
    linear-gradient(to bottom, var(--bg-grid-major) 1px, transparent 1px);
  background-size: 24px 24px, 24px 24px, 120px 120px, 120px 120px;
}

:root[data-style="minimal"] .slice-canvas-surface { background-image: none; }
`;
