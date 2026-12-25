import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createTestProject, cleanupTestProject } from './helpers/setup.js';
import { computeLayout, pointsToRoundedSvgPath } from '../commands/diagram/layoutEngine.js';
import { buildComponentGraph, filterGraph } from '../commands/diagram/graphBuilder.js';
import { renderAscii, renderMermaid } from '../commands/diagram/renderers.js';
import { renderInteractiveHtml } from '../commands/diagram/htmlRenderer.js';
import { generateComponentDocs, checkComponentDocs, runDiagramCommand } from '../commands/diagram/diagram.js';
import { generateDocs, checkDocs } from '../commands/docs/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(__dirname, '../client.js');

function boxesOverlap(a, b) {
  return !(
    a.x + a.width <= b.x + 0.5 ||
    b.x + b.width <= a.x + 0.5 ||
    a.y + a.height <= b.y + 0.5 ||
    b.y + b.height <= a.y + 0.5
  );
}

async function createRichProject() {
  const root = await createTestProject();

  await fs.writeJson(path.join(root, 'src', 'sliceConfig.json'), {
    paths: {
      components: {
        AppComponents: { path: '/Components/AppComponents', type: 'Visual' },
        Visual: { path: '/Components/Visual', type: 'Visual' },
        Service: { path: '/Components/Service', type: 'Service' }
      },
      routesFile: '/routes.js'
    }
  }, { spaces: 2 });

  await fs.writeFile(
    path.join(root, 'src', 'Components', 'components.js'),
    `const components = ${JSON.stringify({
      AppShell: 'AppComponents',
      DashboardView: 'AppComponents',
      SettingsView: 'AppComponents',
      OrderCard: 'AppComponents',
      CycleA: 'AppComponents',
      CycleB: 'AppComponents',
      OrphanWidget: 'AppComponents',
      MultiRoute: 'Visual',
      Button: 'Visual',
      Navbar: 'Visual',
      FetchManager: 'Service'
    }, null, 2)};\n\nexport default components;\n`
  );

  await fs.writeFile(
    path.join(root, 'src', 'routes.js'),
    `export default [
  {
    path: '/',
    component: 'AppShell',
    children: [
      { path: '/dashboard', component: 'DashboardView' },
      { path: '/settings', component: 'SettingsView' }
    ]
  },
  { path: '/cycles', component: 'CycleA' }
];
`
  );

  const writeComp = async (category, name, code) => {
    const dir = path.join(root, 'src', 'Components', category, name);
    await fs.ensureDir(dir);
    await fs.writeFile(path.join(dir, `${name}.js`), code);
  };

  await writeComp('AppComponents', 'AppShell', `export default class AppShell extends HTMLElement {
  async init() {
    await slice.build('Navbar', {});
    await slice.build('MultiRoute', { parentPath: '/' });
  }
}
`);

  await writeComp('AppComponents', 'DashboardView', `export default class DashboardView extends HTMLElement {
  static props = {
    title: { type: 'string', default: 'Overview', required: false }
  };
  async init() {
    await slice.build('OrderCard', { id: 1 });
    await slice.build('Button', { value: 'Refresh' });
    await slice.build('FetchManager', {});
    const dynamicName = getRuntimeWidget();
    await slice.build(dynamicName, {});
    slice.events.subscribe('order:updated', () => {});
  }
}
`);

  await writeComp('AppComponents', 'SettingsView', `export default class SettingsView extends HTMLElement {
  async init() {
    await slice.build('Button', { value: 'Save' });
  }
}
`);

  await writeComp('AppComponents', 'OrderCard', `export default class OrderCard extends HTMLElement {
  static props = {
    orderId: { type: 'number', required: true },
    compact: { type: 'boolean', default: false }
  };
  async init() {
    await slice.build('Button', { value: 'Inspect' });
    await slice.build('FetchManager', {});
    slice.events.emit('order:updated', { orderId: 1 });
  }
}
`);

  await writeComp('AppComponents', 'CycleA', `export default class CycleA extends HTMLElement {
  async init() { await slice.build('CycleB', {}); }
}
`);

  await writeComp('AppComponents', 'CycleB', `export default class CycleB extends HTMLElement {
  async init() { await slice.build('CycleA', {}); }
}
`);

  await writeComp('AppComponents', 'OrphanWidget', `export default class OrphanWidget extends HTMLElement {}
`);

  await writeComp('Visual', 'MultiRoute', `export default class MultiRoute extends HTMLElement {}`);
  await writeComp('Visual', 'Navbar', `export default class Navbar extends HTMLElement {
  async init() { await slice.build('Button', { value: 'Menu' }); }
}`);
  await writeComp('Visual', 'Button', `export default class Button extends HTMLElement {
  static props = { value: { type: 'string', default: '' } };
}`);
  await writeComp('Service', 'FetchManager', `export default class FetchManager {}`);

  return root;
}

// ============================================================
// 1. Zero-dependency Sugiyama + orthogonal layout engine tests
// ============================================================

test('layoutEngine handles empty graph and single node safely', () => {
  const empty = computeLayout({ nodes: [], edges: [] });
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.edges.length, 0);
  assert.ok(empty.width > 0 && empty.height > 0);

  const single = computeLayout({
    nodes: [{ id: 'Home', label: 'Home', kind: 'component' }],
    edges: []
  });
  assert.equal(single.nodes.length, 1);
  assert.ok(single.nodes[0].x >= 0 && single.nodes[0].y >= 0);
});

test('layoutEngine produces non-overlapping deterministic layouts in TD and LR modes', () => {
  const graph = {
    nodes: [
      { id: 'r1', label: '/dashboard', kind: 'route' },
      { id: 'shell', label: 'AppShell', kind: 'shell' },
      { id: 'dash', label: 'DashboardView', kind: 'component' },
      { id: 'card', label: 'OrderCard', kind: 'component' },
      { id: 'btn', label: 'Button', kind: 'visual' },
      { id: 'svc', label: 'FetchManager', kind: 'service' }
    ],
    edges: [
      { id: 'e1', from: 'r1', to: 'shell', kind: 'route' },
      { id: 'e2', from: 'shell', to: 'dash', kind: 'lazy-route', label: '/dashboard' },
      { id: 'e3', from: 'dash', to: 'card', kind: 'build' },
      { id: 'e4', from: 'dash', to: 'btn', kind: 'build' },
      { id: 'e5', from: 'card', to: 'btn', kind: 'build' },
      { id: 'e6', from: 'shell', to: 'svc', kind: 'service' }, // long span: rank 1 -> rank 4
      { id: 'e7', from: 'card', to: 'svc', kind: 'service' }
    ]
  };

  for (const direction of ['TD', 'LR']) {
    const first = computeLayout(graph, { direction });
    const second = computeLayout(graph, { direction });
    assert.deepEqual(first, second, `layout must be deterministic in ${direction}`);
    assert.equal(first.nodes.length, graph.nodes.length);
    assert.equal(first.edges.length, graph.edges.length);

    for (let i = 0; i < first.nodes.length; i++) {
      const n = first.nodes[i];
      assert.ok(n.x >= 0 && n.y >= 0, `node ${n.id} must have non-negative coords`);
      assert.ok(n.x + n.width <= first.width + 1, `node ${n.id} overflows canvas width`);
      assert.ok(n.y + n.height <= first.height + 1, `node ${n.id} overflows canvas height`);
      for (let j = i + 1; j < first.nodes.length; j++) {
        assert.equal(
          boxesOverlap(n, first.nodes[j]),
          false,
          `nodes ${n.id} and ${first.nodes[j].id} overlap in ${direction}`
        );
      }
    }

    for (const edge of first.edges) {
      assert.ok(edge.svgPath.startsWith('M '), `edge ${edge.id} has valid SVG path`);
      assert.ok(edge.points.length >= 2);
    }

    // Verify rank ordering aligns with direction axis
    const byId = new Map(first.nodes.map((n) => [n.id, n]));
    if (direction === 'TD') {
      assert.ok(byId.get('r1').y < byId.get('shell').y);
      assert.ok(byId.get('shell').y < byId.get('dash').y);
    } else {
      assert.ok(byId.get('r1').x < byId.get('shell').x);
      assert.ok(byId.get('shell').x < byId.get('dash').x);
    }
  }
});

test('layoutEngine breaks cycles and routes self-loops cleanly without hanging', () => {
  const graph = {
    nodes: [
      { id: 'A', label: 'CycleA', kind: 'component' },
      { id: 'B', label: 'CycleB', kind: 'component' },
      { id: 'C', label: 'SelfNode', kind: 'component' }
    ],
    edges: [
      { id: 'ab', from: 'A', to: 'B', kind: 'build' },
      { id: 'ba', from: 'B', to: 'A', kind: 'build' },
      { id: 'cc', from: 'C', to: 'C', kind: 'build' }
    ]
  };

  const layout = computeLayout(graph, { direction: 'TD' });
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.length, 3);
  assert.ok(layout.edges.some((e) => e.id === 'ba' && e.isCycle));
  assert.ok(layout.edges.some((e) => e.id === 'cc' && e.isCycle));
  for (const e of layout.edges) {
    assert.ok(e.svgPath.startsWith('M '));
  }
});

test('layoutEngine minimizes crossings and computes compound group hulls', () => {
  const graph = {
    nodes: [
      { id: 'A', label: 'A', kind: 'component' },
      { id: 'B', label: 'B', kind: 'component' },
      { id: 'C', label: 'C', kind: 'component', groupId: 'g1', groupLabel: 'Shell views' },
      { id: 'D', label: 'D', kind: 'component', groupId: 'g1', groupLabel: 'Shell views' }
    ],
    edges: [
      { id: 'e1', from: 'A', to: 'D', kind: 'build' },
      { id: 'e2', from: 'B', to: 'C', kind: 'build' }
    ]
  };

  const layout = computeLayout(graph, { direction: 'TD' });
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  // After barycenter + swap refinement, A->D and B->C should not cross
  const aLeftOfB = byId.get('A').x < byId.get('B').x;
  const dLeftOfC = byId.get('D').x < byId.get('C').x;
  assert.equal(aLeftOfB, dLeftOfC, 'crossings should be eliminated');

  // Compound group hull encloses C and D
  assert.equal(layout.groups.length, 1);
  const g = layout.groups[0];
  for (const member of [byId.get('C'), byId.get('D')]) {
    assert.ok(g.x < member.x && g.y < member.y);
    assert.ok(g.x + g.width > member.x + member.width);
    assert.ok(g.y + g.height > member.y + member.height);
  }

  // Rounded SVG path produces Q curves on corners
  const pathStr = pointsToRoundedSvgPath([{ x: 0, y: 0 }, { x: 0, y: 40 }, { x: 60, y: 40 }], 8);
  assert.match(pathStr, /Q /);
});

// ============================================================
// 2. Graph builder, scoped filtering & renderers tests
// ============================================================

test('buildComponentGraph extracts routes, MultiRoute shells, props, events, dynamic builds, cycles, and orphans', async () => {
  const root = await createRichProject();
  try {
    const graph = await buildComponentGraph({ projectRoot: root });
    assert.equal(graph.meta.routeCount, 4);
    assert.ok(graph.meta.componentCount >= 10);
    assert.equal(graph.meta.cycleCount, 1);
    assert.deepEqual(graph.cycles[0], ['CycleA', 'CycleB', 'CycleA']);
    assert.ok(graph.orphans.includes('OrphanWidget'));
    assert.equal(graph.meta.dynamicBuildCount, 1);

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    assert.equal(byId.get('AppShell').kind, 'shell');
    assert.equal(byId.get('FetchManager').kind, 'service');
    assert.equal(byId.get('Button').kind, 'visual');
    assert.equal(byId.get('Button').isShared, true);

    // Props & events enrichment
    const orderCard = byId.get('OrderCard');
    assert.ok(orderCard.props.some((p) => p.name === 'orderId' && p.required === true));
    assert.ok(orderCard.events.emits.includes('order:updated'));
    assert.ok(byId.get('DashboardView').events.listens.includes('order:updated'));

    // Scoped --view /dashboard isolates DashboardView through AppShell WITHOUT SettingsView
    const dashSlice = filterGraph(graph, { view: '/dashboard' });
    const dashIds = new Set(dashSlice.nodes.map((n) => n.id));
    assert.ok(dashIds.has('route:/dashboard'));
    assert.ok(dashIds.has('AppShell'));
    assert.ok(dashIds.has('DashboardView'));
    assert.ok(dashIds.has('OrderCard'));
    assert.ok(dashIds.has('Button'));
    assert.ok(dashIds.has('FetchManager'));
    assert.equal(dashIds.has('SettingsView'), false, 'sibling lazy view must not leak into /dashboard scope');

    // Anti-noise filters
    const noServices = filterGraph(graph, { view: '/dashboard', hideServices: true });
    assert.equal(noServices.nodes.some((n) => n.id === 'FetchManager'), false);

    const noVisual = filterGraph(graph, { view: '/dashboard', hideVisual: true });
    assert.equal(noVisual.nodes.some((n) => n.id === 'Button'), false);

    // Component neighborhood (--component OrderCard)
    const compUp = filterGraph(graph, { component: 'OrderCard', direction: 'upstream', depth: 1 });
    assert.ok(compUp.nodes.some((n) => n.id === 'DashboardView'));
    assert.equal(compUp.nodes.some((n) => n.id === 'Button'), false);

    const compDown = filterGraph(graph, { component: 'OrderCard', direction: 'downstream', depth: 1 });
    assert.ok(compDown.nodes.some((n) => n.id === 'Button'));
    assert.equal(compDown.nodes.some((n) => n.id === 'DashboardView'), false);

    // Renderers
    const ascii = renderAscii(dashSlice);
    assert.match(ascii, /\/dashboard \[Route\]/);
    assert.match(ascii, /AppShell \[AppComponents · Shell\]/);
    assert.match(ascii, /OrderCard \[AppComponents\]/);

    const mmd = renderMermaid(filterGraph(graph, { view: '/cycles' }));
    assert.match(mmd, /^flowchart TD\n/);
    assert.match(mmd, /classDef route/);
    assert.match(mmd, /linkStyle \d+ stroke:#dc2626/);

    // Standalone HTML has zero external CDN references and valid inline JS
    const html = renderInteractiveHtml(graph, { view: '/dashboard' });
    assert.doesNotMatch(html, /<script[^>]+src=/i, 'HTML must not load external scripts');
    assert.doesNotMatch(html, /<link[^>]+href=/i, 'HTML must not load external stylesheets');
    const withoutXmlns = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
    assert.doesNotMatch(withoutXmlns, /https?:\/\//i, 'HTML must be 100% offline with zero external URLs');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'inline script block must exist');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'embedded viewer + layout JS must be syntactically valid');
  } finally {
    await cleanupTestProject(root);
  }
});

// ============================================================
// 3. Docs generate / check components + CLI contract tests
// ============================================================

test('docs generate components and check components detect drift and orphans cleanly', async () => {
  const root = await createRichProject();
  try {
    await generateComponentDocs({ projectRoot: root });
    assert.ok(await fs.pathExists(path.join(root, 'docs', 'components', 'index.md')));
    assert.ok(await fs.pathExists(path.join(root, 'docs', 'components', 'graph.json')));
    assert.ok(await fs.pathExists(path.join(root, 'docs', 'components', 'diagram.mmd')));
    assert.ok(await fs.pathExists(path.join(root, 'docs', 'components', 'diagram-dashboard.mmd')));
    assert.ok(await fs.pathExists(path.join(root, 'docs', 'components', 'diagram.html')));

    assert.deepEqual(await checkComponentDocs({ projectRoot: root }), { ok: true, issues: [] });

    // Orphan generated file detected by check and cleaned up by regenerate
    const orphanPath = path.join(root, 'docs', 'components', 'diagram-removed.mmd');
    await fs.writeFile(orphanPath, '%% Generated by `slice docs generate components`. Do not edit by hand. %%\nflowchart TD\n');
    const orphanCheck = await checkComponentDocs({ projectRoot: root });
    assert.equal(orphanCheck.ok, false);
    assert.ok(orphanCheck.issues.some((i) => i.includes('orphan')));

    await generateComponentDocs({ projectRoot: root });
    assert.equal(await fs.pathExists(orphanPath), false);
    assert.deepEqual(await checkComponentDocs({ projectRoot: root }), { ok: true, issues: [] });

    // `slice docs generate all` / `check all` intentionally excludes on-demand component diagrams
    // so projects aren't forced to keep component diagrams synced in CI.
    await fs.remove(path.join(root, 'docs', 'components'));
    await generateDocs({ projectRoot: root, target: 'all', silent: true });
    assert.equal(await fs.pathExists(path.join(root, 'docs', 'components', 'index.md')), false);
    assert.deepEqual(await checkDocs({ projectRoot: root, target: 'all', silent: true }).then((r) => ({ ok: r.ok, issues: r.issues })), {
      ok: true,
      issues: []
    });

    // Explicit opt-in target `components` still generates and checks cleanly
    await generateDocs({ projectRoot: root, target: 'components', silent: true });
    assert.ok(await fs.pathExists(path.join(root, 'docs', 'components', 'diagram.html')));
    assert.deepEqual(await checkDocs({ projectRoot: root, target: 'components', silent: true }).then((r) => ({ ok: r.ok, issues: r.issues })), {
      ok: true,
      issues: []
    });
  } finally {
    await cleanupTestProject(root);
  }
});

test('runDiagramCommand supports --open spy and CLI binary executes diagram subcommands end-to-end', async () => {
  const root = await createRichProject();
  try {
    let openedPath = null;
    const res = await runDiagramCommand(
      { view: '/dashboard', open: true, layout: 'LR' },
      root,
      { openInBrowser: (p) => { openedPath = p; } }
    );
    assert.equal(res.ok, true);
    assert.ok(openedPath && await fs.pathExists(openedPath));
    const openedHtml = await fs.readFile(openedPath, 'utf8');
    assert.match(openedHtml, /"view":"\/dashboard"/);
    assert.match(openedHtml, /"direction":"LR"/);
    await fs.remove(openedPath);

    // End-to-end CLI invocation: --view /dashboard --json
    const jsonRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const parsed = JSON.parse(jsonRun.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.scope.mode, 'view');
    assert.equal(parsed.scope.routePath, '/dashboard');
    assert.ok(parsed.nodes.some((n) => n.id === 'OrderCard'));

    // End-to-end CLI invocation: --view /dashboard --format mmd
    const mmdRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--format', 'mmd'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(mmdRun.status, 0, mmdRun.stderr);
    assert.match(mmdRun.stdout, /^flowchart TD/);
    assert.match(mmdRun.stdout, /DashboardView/);

    // End-to-end CLI error handling: unknown view with --json
    const errRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/does-not-exist', '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(errRun.status, 1);
    const errParsed = JSON.parse(errRun.stdout);
    assert.equal(errParsed.ok, false);
    assert.equal(errParsed.findings[0].code, 'diagram.view-not-found');

    // --style minimal preset & invalid style validation
    const minOut = path.join(root, 'minimal-view.html');
    const minRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--style', 'minimal', '--out', minOut], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(minRun.status, 0, minRun.stderr);
    const minHtml = await fs.readFile(minOut, 'utf8');
    assert.match(minHtml, /data-style="minimal"/);
    assert.match(minHtml, /"style":"minimal"/);
    assert.match(minHtml, /Slice<span class="js">\.js<\/span>/);

    const badStyleRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--style', 'neon-cyber', '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(badStyleRun.status, 1);
    assert.equal(JSON.parse(badStyleRun.stdout).findings[0].code, 'diagram.invalid-style');

    // Multi-format & preset CLI exports (Draw.io, Excalidraw, Standalone SVG, D2, and --events)
    const drawioOut = path.join(root, 'dash.drawio');
    const drawioRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--preset', 'sketch-board', '-o', drawioOut], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(drawioRun.status, 0, drawioRun.stderr);
    const drawioXml = await fs.readFile(drawioOut, 'utf8');
    assert.match(drawioXml, /<mxfile host="app\.diagrams\.net"/);
    assert.match(drawioXml, /<mxCell id="0" \/>/);
    assert.match(drawioXml, /<mxCell id="1" parent="0" \/>/);
    assert.match(drawioXml, /edgeStyle=orthogonalEdgeStyle/);
    assert.match(drawioXml, /sketch=1;/, 'sketch-board preset enables native Draw.io sketch mode');
    assert.match(drawioXml, /OrderCard/);

    const excalOut = path.join(root, 'dash.excalidraw');
    const excalRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--preset', 'blueprint-cad', '-o', excalOut], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(excalRun.status, 0, excalRun.stderr);
    const excal = await fs.readJson(excalOut);
    assert.equal(excal.type, 'excalidraw');
    assert.equal(excal.version, 2);
    assert.equal(excal.appState.viewBackgroundColor, '#0a192f');
    const shapes = excal.elements.filter((el) => el.type === 'rectangle' || el.type === 'diamond');
    const arrows = excal.elements.filter((el) => el.type === 'arrow');
    assert.ok(shapes.length >= 5);
    assert.ok(arrows.length >= 5);
    assert.ok(shapes.every((s) => s.roughness === 0), 'blueprint-cad uses crisp roughness=0');
    assert.ok(arrows.every((a) => a.startBinding?.elementId && a.endBinding?.elementId));

    const svgOut = path.join(root, 'dash.svg');
    const svgRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--preset', 'monochrome-print', '-o', svgOut], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(svgRun.status, 0, svgRun.stderr);
    const svgXml = await fs.readFile(svgOut, 'utf8');
    assert.match(svgXml, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svgXml, /fill="#ffffff"/);
    assert.match(svgXml, /Monochrome Print/);

    const d2Run = spawnSync(process.execPath, [cliEntry, 'diagram', '--view', '/dashboard', '--format', 'd2', '--preset', 'slice-minimal'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(d2Run.status, 0, d2Run.stderr);
    assert.match(d2Run.stdout, /direction: down/);
    assert.match(d2Run.stdout, /OrderCard/);
    assert.match(d2Run.stdout, /->/);

    // Event graph export via `slice diagram --events --format drawio`
    const evDrawioOut = path.join(root, 'events.drawio');
    const evRun = spawnSync(process.execPath, [cliEntry, 'diagram', '--events', '--preset', 'slice-engineering', '-o', evDrawioOut], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    });
    assert.equal(evRun.status, 0, evRun.stderr);
    const evDrawio = await fs.readFile(evDrawioOut, 'utf8');
    assert.match(evDrawio, /order:updated/);
    assert.match(evDrawio, /edgeStyle=orthogonalEdgeStyle/);
  } finally {
    await cleanupTestProject(root);
  }
});

test('filterGraph isolates a single view under flat MultiRoute shells without leaking sibling views', async () => {
  const root = await createTestProject();
  try {
    await fs.writeJson(path.join(root, 'src', 'sliceConfig.json'), {
      paths: {
        components: {
          AppComponents: { path: '/Components/AppComponents', type: 'Visual' },
          Visual: { path: '/Components/Visual', type: 'Visual' }
        },
        routesFile: '/routes.js'
      }
    });
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'components.js'),
      `const components = ${JSON.stringify({
        AppShell: 'AppComponents',
        DashboardView: 'AppComponents',
        CompareView: 'AppComponents',
        MultiRoute: 'Visual',
        Button: 'Visual'
      }, null, 2)};\nexport default components;\n`
    );
    await fs.writeFile(
      path.join(root, 'src', 'routes.js'),
      `export default [
  { path: '/dashboard', component: 'AppShell' },
  { path: '/compare', component: 'AppShell' }
];
`
    );
    const writeComp = async (cat, name, code) => {
      const dir = path.join(root, 'src', 'Components', cat, name);
      await fs.ensureDir(dir);
      await fs.writeFile(path.join(dir, `${name}.js`), code);
    };
    await writeComp('AppComponents', 'AppShell', `export default class AppShell extends HTMLElement {
  async init() {
    await slice.build('MultiRoute', {
      routes: [
        { path: '/dashboard', component: 'DashboardView' },
        { path: '/compare', component: 'CompareView' }
      ]
    });
  }
}
`);
    await writeComp('AppComponents', 'DashboardView', `export default class DashboardView extends HTMLElement {
  async init() { await slice.build('Button', {}); }
}
`);
    await writeComp('AppComponents', 'CompareView', `export default class CompareView extends HTMLElement {}`);
    await writeComp('Visual', 'MultiRoute', `export default class MultiRoute extends HTMLElement {}`);
    await writeComp('Visual', 'Button', `export default class Button extends HTMLElement {}`);

    const graph = await buildComponentGraph({ projectRoot: root });
    const dash = filterGraph(graph, { view: '/dashboard' });
    const ids = new Set(dash.nodes.map((n) => n.id));
    assert.ok(ids.has('route:/dashboard'));
    assert.ok(ids.has('AppShell'));
    assert.ok(ids.has('DashboardView'));
    assert.ok(ids.has('Button'));
    assert.equal(ids.has('CompareView'), false, 'sibling lazy view must be excluded in flat MultiRoute shells');
  } finally {
    await cleanupTestProject(root);
  }
});

test('layoutEngine folds dense layers and packs disconnected components to preserve a readable aspect ratio', () => {
  const nodes = [
    { id: 'route:/', label: '/', kind: 'route' },
    { id: 'AppShell', label: 'AppShell', kind: 'shell' },
    { id: 'route:/404', label: '/404', kind: 'route' },
    { id: 'NotFound', label: 'NotFound', kind: 'visual' }
  ];
  const edges = [
    { id: 'r1', from: 'route:/', to: 'AppShell', kind: 'route' },
    { id: 'r404', from: 'route:/404', to: 'NotFound', kind: 'route' }
  ];
  for (let i = 1; i <= 24; i++) {
    const id = `Widget${i}`;
    nodes.push({ id, label: id, kind: 'visual' });
    edges.push({ id: `e${i}`, from: 'AppShell', to: id, kind: 'build' });
  }

  const layout = computeLayout({ nodes, edges }, { direction: 'TD' });
  assert.equal(layout.nodes.length, 28);
  assert.ok(layout.width < 2400, `folded layout should stay compact horizontally, got ${layout.width}`);
  const ratio = layout.width / layout.height;
  assert.ok(ratio < 2.6, `folded layout aspect ratio should stay readable (got ${ratio.toFixed(2)})`);

  // Confirm zero pairwise node overlaps after folding + 2D shelf packing
  for (let i = 0; i < layout.nodes.length; i++) {
    const a = layout.nodes[i];
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const b = layout.nodes[j];
      const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
      const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
      assert.equal(overlapX && overlapY, false, `nodes ${a.id} and ${b.id} must not overlap`);
    }
  }
});

test('filterGraph excludes internal test harness routes by default, supports includeInternal and --exclude, and presets export WYSIWYG SVG', async () => {
  const root = await createTestProject({ visualComponents: ['Button'] });
  try {
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'components.js'),
      `const components = ${JSON.stringify({
        HomePage: 'AppComponents',
        NotFound: 'Visual',
        TestHarness: 'AppComponents',
        Button: 'Visual'
      }, null, 2)};\nexport default components;\n`
    );
    await fs.writeFile(
      path.join(root, 'src', 'routes.js'),
      `export default [
  { path: '/__test', component: 'TestHarness' },
  { path: '/', component: 'HomePage' },
  { path: '/404', component: 'NotFound' }
];
`
    );
    const writeComp = async (cat, name, code) => {
      const dir = path.join(root, 'src', 'Components', cat, name);
      await fs.ensureDir(dir);
      await fs.writeFile(path.join(dir, `${name}.js`), code);
    };
    await writeComp('AppComponents', 'HomePage', `export default class HomePage extends HTMLElement { async init() { await slice.build('Button', {}); } }`);
    await writeComp('AppComponents', 'TestHarness', `export default class TestHarness extends HTMLElement {}`);
    await writeComp('Visual', 'NotFound', `export default class NotFound extends HTMLElement {}`);
    await writeComp('Visual', 'Button', `export default class Button extends HTMLElement {}`);

    const graph = await buildComponentGraph({ projectRoot: root });
    assert.ok(graph.internalNodes.includes('route:/__test'));
    assert.ok(graph.internalNodes.includes('TestHarness'));

    // Default excludes internal test harness
    const defaultSlice = filterGraph(graph, {});
    assert.equal(defaultSlice.nodes.some((n) => n.id === 'route:/__test'), false);
    assert.equal(defaultSlice.nodes.some((n) => n.id === 'TestHarness'), false);
    assert.equal(defaultSlice.nodes.some((n) => n.id === 'HomePage'), true);

    // Explicit includeInternal restores test harness
    const withTests = filterGraph(graph, { includeInternal: true });
    assert.equal(withTests.nodes.some((n) => n.id === 'TestHarness'), true);

    // Explicit exclude hides /404 & NotFound
    const excluded = filterGraph(graph, { exclude: ['/404', 'NotFound'] });
    assert.equal(excluded.nodes.some((n) => n.id === 'route:/404'), false);
    assert.equal(excluded.nodes.some((n) => n.id === 'NotFound'), false);

    // Draw.io Classic, Sketch Board (hand-drawn paths), and Light-theme WYSIWYG SVG
    const { getDiagramPreset } = await import('../commands/diagram/theme.js');
    const { exportStandaloneSvg } = await import('../commands/diagram/exporters.js');
    const layout = computeLayout(excluded, { direction: 'TD' });

    const drawioSvg = exportStandaloneSvg(layout, getDiagramPreset('drawio-classic'), {
      title: 'Test App',
      filterSummary: 'All Routes · 1 hidden'
    });
    assert.match(drawioSvg, /card-shadow/);
    assert.match(drawioSvg, /Draw\.io Classic/);
    assert.match(drawioSvg, /All Routes · 1 hidden/);

    const sketchSvg = exportStandaloneSvg(layout, getDiagramPreset('sketch-board'), { title: 'Test App' });
    assert.match(sketchSvg, /Sketch Board/);
    assert.match(sketchSvg, /Q /);

    const lightEngSvg = exportStandaloneSvg(layout, getDiagramPreset('slice-engineering'), {
      title: 'Test App',
      theme: 'light'
    });
    assert.match(lightEngSvg, /fill="#f6fafc"/, 'light theme override should export light Porcelain Mist background');

    // Hiding Visual prunes dangling /404 route whose only target (NotFound) was hidden
    const noVisual = filterGraph(graph, { hideVisual: true });
    assert.equal(noVisual.nodes.some((n) => n.id === 'NotFound'), false);
    assert.equal(noVisual.nodes.some((n) => n.id === 'route:/404'), false, 'dangling /404 route should be pruned when its target is filtered out');

    // Heatmap mode adds KB weight legend & colored badges
    const weightedNodes = excluded.nodes.map((n) => n.kind === 'component' ? { ...n, codeSize: 48 * 1024 } : n);
    const heatLayout = computeLayout({ nodes: weightedNodes, edges: excluded.edges }, { direction: 'TD' });
    const heatSvg = exportStandaloneSvg(heatLayout, getDiagramPreset('slice-engineering'), {
      title: 'Test App',
      heatmap: true
    });
    assert.match(heatSvg, /&gt;= 40 KB/);
    assert.match(heatSvg, /48\.0 KB/);
  } finally {
    await cleanupTestProject(root);
  }
});
