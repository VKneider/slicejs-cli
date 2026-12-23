import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import DependencyAnalyzer from '../commands/utils/bundling/DependencyAnalyzer.js';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import ExternalModuleBundler, { minifyCss, minifyHtml } from '../commands/utils/bundling/ExternalModuleBundler.js';

describe('Phase 1: DevTools exclusion in production builds', () => {
  const fullDevConfig = {
    logger: { enabled: true, ui: { enabled: true } },
    debugger: { enabled: true, leakInspector: { enabled: true } },
    events: { enabled: true, ui: { enabled: true } },
    context: { enabled: true, ui: { enabled: true } },
    translator: { enabled: true, ui: { enabled: true } },
    themeManager: { enabled: true }
  };

  test('excludes all 6 DevTools panels by default while keeping core structural modules', () => {
    const analyzer = new DependencyAnalyzer(import.meta.url, { silent: true });
    const enabled = analyzer.getEnabledStructuralComponents(fullDevConfig);

    for (const core of ['Controller', 'Router', 'StylesManager', 'Translator', 'Logger', 'EventManager', 'ContextManager', 'ThemeManager']) {
      assert.ok(enabled.has(core), `core module "${core}" must stay enabled`);
    }
    for (const devPanel of DependencyAnalyzer.DEVTOOLS_COMPONENTS) {
      assert.equal(enabled.has(devPanel), false, `dev-only panel "${devPanel}" must be excluded from production builds`);
    }
  });

  test('includes enabled DevTools panels when includeDevtools is true', () => {
    const analyzer = new DependencyAnalyzer(import.meta.url, { silent: true, includeDevtools: true });
    const enabled = analyzer.getEnabledStructuralComponents(fullDevConfig);

    for (const devPanel of DependencyAnalyzer.DEVTOOLS_COMPONENTS) {
      assert.ok(enabled.has(devPanel), `dev panel "${devPanel}" should be included with includeDevtools: true`);
    }
  });
});

describe('Phase 1: DomService.reconcile() and MultiRoute target extraction', () => {
  test('extractDependencies detects DomService.reconcile() component literals and constants', async () => {
    const analyzer = new DependencyAnalyzer(import.meta.url, { silent: true });
    const code = `
      const ITEM_COMP = 'MemberChip';
      export default class Board {
        async refresh(rows, chips) {
          await this.dom.reconcile(this.$rows, rows, { keyOf: (r) => r.id, component: 'TableRow' });
          await dom.reconcile(this.$chips, chips, { keyOf: (c) => c.id, component: ITEM_COMP });
        }
      }
    `;
    const deps = await analyzer.extractDependencies(code, 'Board.js');
    assert.ok(deps.has('TableRow'), 'literal component in reconcile() must be linked');
    assert.ok(deps.has('MemberChip'), 'const component in reconcile() must be linked');
  });

  test('extractDependencies records pathed MultiRoute entries separately when target array is provided', async () => {
    const analyzer = new DependencyAnalyzer(import.meta.url, { silent: true });
    const code = `
      const ROUTES = [
        { path: '/', component: 'HomeView' },
        { path: '/settings', component: 'SettingsView' }
      ];
      export default class AppShell {
        async init() {
          await slice.build('Navbar');
          await slice.build('MultiRoute', { routes: ROUTES });
        }
      }
    `;
    const targets = [];
    const deps = await analyzer.extractDependencies(code, 'AppShell.js', targets);

    assert.ok(deps.has('Navbar'));
    assert.ok(deps.has('MultiRoute'));
    assert.equal(deps.has('HomeView'), false, 'pathed MultiRoute target must not be an eager shell dep');
    assert.equal(deps.has('SettingsView'), false, 'pathed MultiRoute target must not be an eager shell dep');
    assert.deepEqual(targets, [
      { path: '/', component: 'HomeView' },
      { path: '/settings', component: 'SettingsView' }
    ]);
  });

  test('analyzeRoutes composes fullPath for nested children routes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-nested-routes-'));
    try {
      await fs.ensureDir(path.join(tmp, 'src', 'Components'));
      await fs.writeFile(path.join(tmp, 'src', 'routes.js'), `
        const routes = [
          { path: '/', component: 'Home' },
          {
            path: '/Documentation',
            component: 'DocumentationPage',
            children: [
              { path: '/Slice', component: 'WhatIsSlice' },
              { path: '/CLI', component: 'CommandsDoc' }
            ]
          }
        ];
        export default routes;
      `);

      const analyzer = new DependencyAnalyzer(import.meta.url, { silent: true });
      analyzer.routesPath = path.join(tmp, 'src', 'routes.js');
      await analyzer.analyzeRoutes();

      assert.ok(analyzer.routes.has('/'));
      assert.ok(analyzer.routes.has('/Documentation'));
      assert.ok(analyzer.routes.has('/Documentation/Slice'));
      assert.ok(analyzer.routes.has('/Documentation/CLI'));
      assert.equal(analyzer.routes.get('/Documentation/Slice').parentComponent, 'DocumentationPage');
      assert.equal(analyzer.routes.get('/Documentation/Slice').component, 'WhatIsSlice');
    } finally {
      await fs.remove(tmp);
    }
  });
});

describe('Phase 1: ExternalModuleBundler selective tree-shaking', () => {
  test('tree-shakes unused named exports from a bare package and falls back cleanly on namespace imports', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-treeshake-'));
    try {
      const pkgDir = path.join(tmp, 'node_modules', 'fake-icons');
      await fs.ensureDir(pkgDir);
      await fs.writeJson(path.join(pkgDir, 'package.json'), {
        name: 'fake-icons',
        version: '1.0.0',
        type: 'module',
        sideEffects: false,
        module: './index.js',
        main: './index.js'
      });
      const hugePayload = 'X'.repeat(50_000);
      await fs.writeFile(path.join(pkgDir, 'index.js'), [
        'export const UsedIcon = () => "used-svg";',
        `export const UnusedHugeIcon = () => ${JSON.stringify(hugePayload)};`
      ].join('\n'));

      const bundler = new ExternalModuleBundler({ resolveDir: tmp, minify: true });

      const shaken = await bundler.bundle('fake-icons', {
        needsDefault: false,
        needsNamespace: false,
        namedExports: ['UsedIcon']
      });
      const full = await bundler.bundle('fake-icons', {
        needsDefault: false,
        needsNamespace: true,
        namedExports: ['UsedIcon']
      });

      assert.ok(shaken.expression.length < 5_000, `expected tree-shaken bundle < 5KB, got ${shaken.expression.length}`);
      assert.ok(full.expression.length > 45_000, `expected namespace bundle > 45KB, got ${full.expression.length}`);
      assert.equal(shaken.expression.includes('XXXXX'), false, 'unused export payload must be tree-shaken');

      const ns = new Function(`return ${shaken.expression};`)();
      assert.equal(ns.UsedIcon(), 'used-svg');
      assert.equal(ns.UnusedHugeIcon, undefined);
    } finally {
      await fs.remove(tmp);
    }
  });

  test('analyzeBareImports tracks namedExports and needsNamespace accurately', () => {
    const gen = new BundleGenerator(import.meta.url, null, {});
    gen.sliceConfig = {};
    const code = `
      import { Check, Trash2 as Del } from 'lucide';
      import * as THREE from 'three';
      import 'side-effect-pkg';
      import dayjs from 'dayjs';
    `;
    const byName = Object.fromEntries(gen.analyzeBareImports(code).map((r) => [r.name, r]));

    assert.equal(byName.lucide.needsNamespace, false);
    assert.equal(byName.lucide.needsDefault, false);
    assert.deepEqual([...byName.lucide.namedExports].sort(), ['Check', 'Trash2']);

    assert.equal(byName.three.needsNamespace, true);
    assert.equal(byName['side-effect-pkg'].needsNamespace, true);
    assert.equal(byName.dayjs.needsNamespace, false);
    assert.equal(byName.dayjs.needsDefault, true);
  });
});

describe('Phase 1: Embedded CSS and HTML minification', () => {
  test('minifyCss strips comments and whitespace while keeping valid rules', async () => {
    const raw = `
      /* Header styles */
      slice-demo .card {
        display: flex;
        gap: 12px;
        color: var(--font-primary-color);
      }
    `;
    const min = await minifyCss(raw);
    assert.ok(min.length < raw.length);
    assert.equal(min.includes('Header styles'), false);
    assert.match(min, /slice-demo \.card\{display:flex;gap:12px;color:var\(--font-primary-color\)\}/);
  });

  test('minifyHtml strips comments/indents while preserving pre/code/data-t/inline spacing', () => {
    const raw = `
      <!-- Component header -->
      <div class="box">
        <span data-t="hello.world">Hello</span> <span>World</span>
        <pre>  line 1
    line 2</pre>
      </div>
    `;
    const min = minifyHtml(raw);
    assert.equal(min.includes('Component header'), false);
    assert.ok(min.includes('<span data-t="hello.world">Hello</span> <span>World</span>'), 'inline space preserved');
    assert.ok(min.includes('<pre>  line 1\n    line 2</pre>'), '<pre> formatting preserved verbatim');
  });
});

describe('Phase 1: MultiRoute App Shell per-path bundling & balanced rebalance', () => {
  test('App Shell routes split leaf views into separate bundles while sharing shell in shared-core', () => {
    const makeComp = (name, size, deps = [], multiRouteTargets = []) => ({
      name,
      category: 'AppComponents',
      categoryType: 'Visual',
      path: `/fake/${name}`,
      dependencies: new Set(deps),
      multiRouteTargets,
      routes: new Set(),
      size,
      codeSize: size
    });

    const appShell = makeComp('AppShell', 20_000, ['TopBar', 'MultiRoute'], [
      { path: '/alpha', component: 'AlphaView' },
      { path: '/beta', component: 'BetaView' },
      { path: '/gamma', component: 'GammaView' },
      { path: '/delta', component: 'DeltaView' }
    ]);
    const topBar = makeComp('TopBar', 15_000);
    const multiRoute = makeComp('MultiRoute', 5_000);
    const alpha = makeComp('AlphaView', 60_000);
    const beta = makeComp('BetaView', 60_000);
    const gamma = makeComp('GammaView', 60_000);
    const delta = makeComp('DeltaView', 60_000);

    const analysisData = {
      components: [appShell, topBar, multiRoute, alpha, beta, gamma, delta],
      routes: [
        { path: '/alpha', component: 'AppShell', dependencies: new Set(['AppShell']) },
        { path: '/beta', component: 'AppShell', dependencies: new Set(['AppShell']) },
        { path: '/gamma', component: 'AppShell', dependencies: new Set(['AppShell']) },
        { path: '/delta', component: 'AppShell', dependencies: new Set(['AppShell']) }
      ],
      routeGroups: new Map([
        ['multiroute-AppShell', { component: 'AppShell', routes: ['/alpha', '/beta', '/gamma', '/delta'], type: 'multiroute' }]
      ]),
      metrics: { totalComponents: 7, totalRoutes: 4, sharedPercentage: 30, totalSize: 280_000 }
    };

    const gen = new BundleGenerator(import.meta.url, analysisData, {});
    gen.sliceConfig = {};
    gen.config.strategy = 'hybrid';
    gen.identifyCriticalComponents();
    gen.assignRouteComponents();

    const sharedNames = new Set((gen.bundles.routes['shared-core']?.components || []).map((c) => c.name));
    assert.ok(sharedNames.has('AppShell'), 'AppShell shared across 4 routes goes to shared-core');
    assert.ok(sharedNames.has('TopBar'), 'TopBar shared across 4 routes goes to shared-core');
    assert.equal(sharedNames.has('AlphaView'), false, 'leaf view AlphaView must NOT be hoisted into shared-core');
    assert.equal(sharedNames.has('BetaView'), false, 'leaf view BetaView must NOT be hoisted into shared-core');
    assert.deepEqual(gen.bundles.routes.alpha.components.map((c) => c.name), ['AlphaView']);
    assert.deepEqual(gen.bundles.routes.beta.components.map((c) => c.name), ['BetaView']);

    const config = gen.generateBundleConfig(null);
    const integrity = gen.collectBundleReferentialIssues(config);
    assert.deepEqual(integrity.dangling, []);
    assert.deepEqual(integrity.orphans, []);
  });

  test('rebalanceBundlesByBudget merges the two smallest bundles instead of snowballing into one', () => {
    const gen = new BundleGenerator(import.meta.url, null, {});
    gen.sliceConfig = {};
    const comp = (name, codeSize) => ({ name, size: codeSize, codeSize });
    const bundles = {
      a: { path: '/a', components: [comp('A', 90)] },
      b: { path: '/b', components: [comp('B', 10)] },
      c: { path: '/c', components: [comp('C', 15)] },
      d: { path: '/d', components: [comp('D', 80)] }
    };

    gen.rebalanceBundlesByBudget(bundles, { maxBundleSize: 200, maxRequests: 3 });

    assert.equal(Object.keys(bundles).length, 3);
    // Smallest pair (b: 10 + c: 15 = 25) should merge, leaving a (90) and d (80) untouched.
    assert.equal(bundles.a.size, 90);
    assert.equal(bundles.d.size, 80);
    assert.equal(bundles.b.size, 25);
    assert.deepEqual(bundles.b.paths, ['/b', '/c']);
  });
});
