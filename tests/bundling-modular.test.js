import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import {
  getBundlePaths,
  hashBundleFileName,
  mergeBundleDependencies,
  setBundlePaths
} from '../commands/utils/bundling/shared/identifiers.js';
import {
  getRouteComponentsForPath,
  matchRoutePath
} from '../commands/utils/bundling/shared/graphUtils.js';
import {
  splitOversizedSharedCore
} from '../commands/utils/bundling/planner/BudgetRebalancer.js';
import {
  collectBundleReferentialIssues,
  generateBundleConfig
} from '../commands/utils/bundling/emit/ManifestBuilder.js';

function makeComp(name, codeSize, extra = {}) {
  return {
    name,
    size: codeSize,
    codeSize,
    dependencies: new Set(),
    routes: new Set(),
    ...extra
  };
}

describe('bundling/shared/identifiers', () => {
  test('hashBundleFileName injects 8-hex content hash only when hashFilenames is enabled', () => {
    const hashed = hashBundleFileName('slice-bundle.home.js', 'export const x = 1;', { hashFilenames: true });
    assert.match(hashed, /^slice-bundle\.home\.[0-9a-f]{8}\.js$/);
    assert.equal(
      hashBundleFileName('slice-bundle.home.js', 'export const x = 1;', { hashFilenames: false }),
      'slice-bundle.home.js'
    );
  });

  test('mergeBundleDependencies puts critical first and deduplicates deterministically', () => {
    assert.deepEqual(
      mergeBundleDependencies(['z-dep', 'a-dep'], ['critical', 'a-dep', 'shared-core']),
      ['critical', 'a-dep', 'shared-core', 'z-dep']
    );
  });

  test('getBundlePaths and setBundlePaths normalize single, multi, and empty paths', () => {
    const bundle = {};
    setBundlePaths(bundle, ['/b', '/a', '/a']);
    assert.deepEqual(bundle.paths, ['/a', '/b']);
    assert.equal('path' in bundle, false);
    assert.deepEqual(getBundlePaths(bundle), ['/a', '/b']);

    setBundlePaths(bundle, ['/only']);
    assert.equal(bundle.path, '/only');
    assert.equal('paths' in bundle, false);

    setBundlePaths(bundle, []);
    assert.equal('path' in bundle, false);
    assert.equal('paths' in bundle, false);
  });
});

describe('bundling/shared/graphUtils', () => {
  test('matchRoutePath matches exact, trailing slash, query, and ${param} patterns', () => {
    assert.equal(matchRoutePath('/users/${id}', '/users/42'), true);
    assert.equal(matchRoutePath('/users/${id}/', '/users/42?tab=bio#top'), true);
    assert.equal(matchRoutePath('/users/${id}', '/users/42/posts'), false);
    assert.equal(matchRoutePath('/About', '/about'), true);
  });

  test('getRouteComponentsForPath follows only matching MultiRoute targets', () => {
    const components = [
      makeComp('AppShell', 100, {
        dependencies: new Set(['Sidebar']),
        multiRouteTargets: [
          { path: '/dash', component: 'DashView' },
          { path: '/settings', component: 'SettingsView' }
        ]
      }),
      makeComp('Sidebar', 50),
      makeComp('DashView', 200),
      makeComp('SettingsView', 200)
    ];

    const names = getRouteComponentsForPath(components, 'AppShell', '/dash').map((c) => c.name);
    assert.deepEqual(names.sort(), ['AppShell', 'DashView', 'Sidebar']);
  });
});

describe('bundling/planner/BudgetRebalancer — splitOversizedSharedCore', () => {
  test('splits oversized shared-core into bounded parts and rewrites all referrer dependencies', () => {
    const bundles = {
      'shared-core': {
        paths: [],
        components: [
          makeComp('CompA', 100),
          makeComp('CompB', 100),
          makeComp('CompC', 100),
          makeComp('CompD', 100)
        ],
        size: 400,
        file: 'slice-bundle.shared-core.js'
      },
      'home': {
        path: '/',
        components: [makeComp('HomeView', 50)],
        size: 50,
        file: 'slice-bundle.home.js',
        dependencies: ['critical', 'shared-core']
      },
      'about': {
        path: '/about',
        components: [makeComp('AboutView', 50)],
        size: 50,
        file: 'slice-bundle.about.js',
        dependencies: ['critical', 'shared-core']
      },
      'isolated': {
        path: '/isolated',
        components: [makeComp('IsolatedView', 50)],
        size: 50,
        file: 'slice-bundle.isolated.js',
        dependencies: ['critical']
      }
    };

    splitOversizedSharedCore(bundles, { maxBundleSize: 210 });

    assert.equal('shared-core' in bundles, false, 'original shared-core key must be replaced by parts');
    assert.ok(bundles['shared-core--p1'], 'part 1 created');
    assert.ok(bundles['shared-core--p2'], 'part 2 created');
    assert.equal(bundles['shared-core--p1'].file, 'slice-bundle.shared-core--p1.js');
    assert.equal(bundles['shared-core--p2'].file, 'slice-bundle.shared-core--p2.js');
    assert.deepEqual(bundles['shared-core--p1'].components.map((c) => c.name), ['CompA', 'CompB']);
    assert.deepEqual(bundles['shared-core--p2'].components.map((c) => c.name), ['CompC', 'CompD']);

    assert.deepEqual(bundles['home'].dependencies, ['critical', 'shared-core--p1', 'shared-core--p2']);
    assert.deepEqual(bundles['about'].dependencies, ['critical', 'shared-core--p1', 'shared-core--p2']);
    assert.deepEqual(bundles['isolated'].dependencies, ['critical']);

    const manifest = generateBundleConfig({
      analysisData: { metrics: {} },
      format: 'esm',
      loadingPolicy: 'disabled',
      config: { strategy: 'per-route' },
      options: { minify: false, obfuscate: false },
      bundles: {
        critical: { file: 'slice-bundle.critical.js', size: 0, components: [] },
        routes: bundles
      }
    });

    const issues = collectBundleReferentialIssues(manifest);
    assert.deepEqual(issues.dangling, []);
    assert.deepEqual(issues.orphans, []);
    assert.equal(manifest.bundles.critical.file, null);
    assert.deepEqual(manifest.routeBundles['/'], ['shared-core--p1', 'shared-core--p2', 'home']);
    assert.deepEqual(manifest.routeBundles['/isolated'], ['isolated']);
  });

  test('leaves shared-core intact when under budget or single-component', () => {
    const small = {
      'shared-core': {
        paths: [],
        components: [makeComp('CompA', 50), makeComp('CompB', 50)],
        size: 100
      },
      'home': { path: '/', components: [makeComp('H', 10)], dependencies: ['critical', 'shared-core'] }
    };
    splitOversizedSharedCore(small, { maxBundleSize: 200 });
    assert.ok(small['shared-core']);
    assert.deepEqual(small['home'].dependencies, ['critical', 'shared-core']);

    const single = {
      'shared-core': {
        paths: [],
        components: [makeComp('HugeComp', 500)],
        size: 500
      },
      'home': { path: '/', components: [makeComp('H', 10)], dependencies: ['critical', 'shared-core'] }
    };
    splitOversizedSharedCore(single, { maxBundleSize: 200 });
    assert.ok(single['shared-core']);
  });

  test('BundleGenerator.assignRouteComponents splits oversized shared-core end-to-end', () => {
    const sharedA = makeComp('SharedA', 150, { routes: new Set(['/r1', '/r2', '/r3']) });
    const sharedB = makeComp('SharedB', 150, { routes: new Set(['/r1', '/r2', '/r3']) });
    const sharedC = makeComp('SharedC', 150, { routes: new Set(['/r1', '/r2', '/r3']) });
    const r1 = makeComp('Route1', 20, { dependencies: new Set(['SharedA', 'SharedB', 'SharedC']) });
    const r2 = makeComp('Route2', 20, { dependencies: new Set(['SharedA', 'SharedB', 'SharedC']) });
    const r3 = makeComp('Route3', 20, { dependencies: new Set(['SharedA', 'SharedB', 'SharedC']) });

    const gen = new BundleGenerator(import.meta.url, {
      components: [sharedA, sharedB, sharedC, r1, r2, r3],
      routes: [
        { path: '/r1', component: 'Route1' },
        { path: '/r2', component: 'Route2' },
        { path: '/r3', component: 'Route3' }
      ],
      metrics: { totalComponents: 6, totalRoutes: 3, sharedPercentage: 50 }
    }, { silent: true });
    gen.config.strategy = 'per-route';
    gen.config.maxSharedCoreSize = 200;

    gen.assignRouteComponents();

    assert.equal('shared-core' in gen.bundles.routes, false);
    assert.ok(gen.bundles.routes['shared-core--p1']);
    assert.ok(gen.bundles.routes['shared-core--p2']);
    assert.ok(gen.bundles.routes['shared-core--p3']);

    const config = gen.generateBundleConfig();
    const issues = gen.collectBundleReferentialIssues(config);
    assert.deepEqual(issues.dangling, []);
    assert.deepEqual(issues.orphans, []);
  });
});
