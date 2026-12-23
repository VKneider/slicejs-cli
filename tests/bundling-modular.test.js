import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import {
  classFactoryName,
  componentNameFromFactory,
  describeExportTarget,
  describeMemberAccess,
  getBundlePaths,
  mergeBundleDependencies,
  setBundlePaths,
  toSafeIdentifier
} from '../commands/utils/bundling/shared/identifiers.js';
import {
  assertNoDependencyCycles,
  findDependencyCycle,
  getRouteComponentsForPath,
  matchRoutePath,
  sortDependencyModulesTopologically
} from '../commands/utils/bundling/shared/graphUtils.js';
import {
  splitOversizedSharedCore
} from '../commands/utils/bundling/planner/BudgetRebalancer.js';
import {
  analyzeBareImports,
  classifyImport,
  validateHoistedImportCollisions
} from '../commands/utils/bundling/transform/ImportRewriter.js';
import {
  stripModuleExports,
  transformDependencyContent,
  transformJsonModule
} from '../commands/utils/bundling/transform/ExportRewriter.js';
import {
  cleanJavaScript,
  hasModuleTopLevelAwait,
  resolveDefaultExportBinding
} from '../commands/utils/bundling/transform/ComponentCleaner.js';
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
  test('toSafeIdentifier is injective and round-trips through componentNameFromFactory', () => {
    const a = toSafeIdentifier('my-btn');
    const b = toSafeIdentifier('my_btn');
    assert.notEqual(a, b);
    assert.equal(componentNameFromFactory(classFactoryName('my-btn')), 'my-btn');
    assert.equal(componentNameFromFactory(classFactoryName('my_btn')), 'my_btn');
    assert.equal(componentNameFromFactory(classFactoryName('2dChart')), '2dChart');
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

  test('describeMemberAccess and describeExportTarget quote non-identifier keys', () => {
    assert.equal(describeMemberAccess('foo'), '.foo');
    assert.equal(describeMemberAccess('foo-bar'), '["foo-bar"]');
    assert.equal(describeExportTarget('__exp', 'foo'), '__exp.foo');
    assert.equal(describeExportTarget('__exp', 'foo-bar'), '__exp["foo-bar"]');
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

  test('findDependencyCycle, assertNoDependencyCycles, and sortDependencyModulesTopologically', () => {
    const dag = [
      { name: 'app.js', moduleImports: [{ depName: 'utils.js' }] },
      { name: 'utils.js', moduleImports: [{ depName: 'const.js' }] },
      { name: 'const.js', moduleImports: [] }
    ];
    assert.equal(findDependencyCycle(dag), null);
    assert.doesNotThrow(() => assertNoDependencyCycles(dag));
    assert.deepEqual(
      sortDependencyModulesTopologically(dag).map((m) => m.name),
      ['const.js', 'utils.js', 'app.js']
    );

    const cyclic = [
      { name: 'a.js', moduleImports: [{ depName: 'b.js' }] },
      { name: 'b.js', moduleImports: [{ depName: 'a.js' }] }
    ];
    assert.deepEqual(findDependencyCycle(cyclic), ['a.js', 'b.js', 'a.js']);
    assert.throws(() => assertNoDependencyCycles(cyclic), /Circular import/);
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

    // Referrers rewritten; non-referrer untouched
    assert.deepEqual(bundles['home'].dependencies, ['critical', 'shared-core--p1', 'shared-core--p2']);
    assert.deepEqual(bundles['about'].dependencies, ['critical', 'shared-core--p1', 'shared-core--p2']);
    assert.deepEqual(bundles['isolated'].dependencies, ['critical']);

    // Manifest & referential integrity stay clean (0 dangling, 0 orphans)
    const manifest = generateBundleConfig({
      analysisData: { metrics: {} },
      format: 'v2',
      loadingPolicy: 'disabled',
      config: { strategy: 'per-route' },
      options: { minify: false, obfuscate: false },
      vendorShared: { bundle: null, sharedDependencySet: new Set(), bundleKeysUsingSharedDependencies: new Set(), criticalUsesShared: false },
      bundles: {
        critical: { file: 'slice-bundle.critical.js', size: 0, components: [] },
        routes: bundles
      }
    });

    const issues = collectBundleReferentialIssues(manifest);
    assert.deepEqual(issues.dangling, []);
    assert.deepEqual(issues.orphans, []);
    // When critical has 0 components, no phantom critical file or dependency is emitted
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

describe('bundling/transform — ImportRewriter, ExportRewriter, ComponentCleaner', () => {
  test('classifyImport handles relative, bare, and missing absolute specifiers', () => {
    assert.deepEqual(classifyImport('/nonexistent-src', './helper.js'), { keep: false, warning: null });
    assert.deepEqual(classifyImport('/nonexistent-src', 'lucide'), { keep: false, warning: null, external: true });
    const missingAbs = classifyImport('/nonexistent-src', '/not-in-public.js');
    assert.equal(missingAbs.keep, false);
    assert.match(missingAbs.warning, /not found under public/);
  });

  test('validateHoistedImportCollisions detects reserved and duplicate local bindings', () => {
    assert.throws(
      () => validateHoistedImportCollisions(['import SLICE_BUNDLE_META from "/a.js";'], new Set(['SLICE_BUNDLE_META'])),
      /reserved identifier collision/
    );
    assert.throws(
      () => validateHoistedImportCollisions(['import foo from "/a.js";', 'import foo from "/b.js";']),
      /binding collision/
    );
  });

  test('analyzeBareImports tracks default, named, namespace, and dynamic usage', () => {
    const code = `
      import { A, B as bLocal } from 'pkg-named';
      import Def from 'pkg-def';
      import * as Ns from 'pkg-ns';
      const dyn = () => import('pkg-dyn');
    `;
    const byName = new Map(analyzeBareImports(code).map((e) => [e.name, e]));
    assert.equal(byName.get('pkg-named').needsNamespace, false);
    assert.deepEqual([...byName.get('pkg-named').namedExports].sort(), ['A', 'B']);
    assert.equal(byName.get('pkg-def').needsDefault, true);
    assert.equal(byName.get('pkg-ns').needsNamespace, true);
    assert.equal(byName.get('pkg-dyn').needsNamespace, true);
  });

  test('stripModuleExports, transformJsonModule, and transformDependencyContent rewrite exports cleanly', () => {
    const stripped = stripModuleExports('export const X = 1;\nconst Y = 2;\nexport function f() { return X + Y; }\nexport { Y };');
    assert.equal(stripped.includes('export '), false);
    assert.match(stripped, /const X = 1;/);
    assert.match(stripped, /function f\(\)/);

    const jsonOut = transformJsonModule('{"a": 1, "b": "hi"}', '__exp');
    assert.match(jsonOut, /__exp\.default = __sliceJson;/);

    const depOut = transformDependencyContent('export const answer = 42;\nexport default () => answer;', '__exp', 'utils/math.js');
    assert.match(depOut, /__exp\.answer = answer;/);
    assert.match(depOut, /__exp\.default =/);
  });

  test('ComponentCleaner resolves default exports, detects TLA, and cleans component JS', () => {
    assert.deepEqual(
      resolveDefaultExportBinding('export default class MyCard extends HTMLElement {}', 'my-card', 'MyCard.js'),
      { name: 'MyCard', anonymous: false }
    );
    const anon = resolveDefaultExportBinding('export default class {}', 'my-card', 'MyCard.js');
    assert.equal(anon.anonymous, true);
    assert.throws(
      () => resolveDefaultExportBinding('const x = 1;', 'Broken', 'Broken.js'),
      /has no default export/
    );

    assert.equal(hasModuleTopLevelAwait('const x = await fetch("/a");'), true);
    assert.equal(hasModuleTopLevelAwait('async function f() { await fetch("/a"); }'), false);

    const cleaned = cleanJavaScript(
      `import { x } from './helper.js';\nexport const FLAG = true;\nexport default class Demo {}\ncustomElements.define('slice-demo', Demo);`,
      'Demo',
      { sourceContext: 'Demo.js', srcPath: '/nonexistent-src' }
    );
    assert.equal(cleaned.hasTopLevelAwait, false);
    assert.match(cleaned.code, /if \(!customElements\.get\('slice-demo'\)\)/);
    assert.match(cleaned.code, /window\["Demo"\] = Demo;/);
    assert.match(cleaned.code, /return Demo;/);
  });
});
