import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';

import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import {
  isolatedVendorBundleKey,
  partitionIsolatedVendors
} from '../commands/utils/bundling/planner/SharedDepsPlanner.js';
import {
  generateIsolatedVendorBundleContent
} from '../commands/utils/bundling/emit/BundleEmitter.js';
import {
  buildBundleAnalysisReport,
  formatBundleAnalysisReport,
  resolveTransitiveBundleKeys
} from '../commands/utils/bundling/emit/BundleReport.js';
import {
  transformDependencyContent
} from '../commands/utils/bundling/transform/ExportRewriter.js';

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

describe('Optimization A — Isolated heavy external vendor chunks', () => {
  test('partitionIsolatedVendors isolates heavy external package used by subset of routes', () => {
    const heavyContent = 'x'.repeat(80 * 1024);
    const smallHelper = 'export const t = (s) => s;';

    const sharedSet = new Set(['three', 'shared/texts.js']);
    const usageIndex = new Map([
      ['three', {
        name: 'three',
        bundleKeys: new Set(['game', 'playground']),
        bundleCount: 2,
        content: heavyContent,
        external: true,
        moduleImports: []
      }],
      ['shared/texts.js', {
        name: 'shared/texts.js',
        bundleKeys: new Set(['game', 'playground', 'docs-button', 'docs-card', 'home']),
        bundleCount: 5,
        content: smallHelper,
        external: false,
        moduleImports: []
      }]
    ]);

    const { remainingShared, isolatedVendors } = partitionIsolatedVendors(sharedSet, usageIndex, {
      minIsolatedVendorSize: 50 * 1024
    });

    assert.deepEqual([...remainingShared], ['shared/texts.js']);
    assert.ok(isolatedVendors.has('vendor-three'));
    assert.deepEqual([...isolatedVendors.get('vendor-three').consumerKeys].sort(), ['game', 'playground']);
  });

  test('partitionIsolatedVendors keeps external package in vendor-shared when all consumers share it or a helper imports it', () => {
    const heavyContent = 'x'.repeat(80 * 1024);

    // Case 1: used by 100% of vendor-shared consumers -> stays in vendor-shared
    const usageAll = new Map([
      ['three', {
        name: 'three',
        bundleKeys: new Set(['game', 'playground']),
        bundleCount: 2,
        content: heavyContent,
        external: true,
        moduleImports: []
      }]
    ]);
    const resAll = partitionIsolatedVendors(new Set(['three']), usageAll, { minIsolatedVendorSize: 50 * 1024 });
    assert.equal(resAll.isolatedVendors.size, 0);
    assert.ok(resAll.remainingShared.has('three'));

    // Case 2: imported by a helper remaining in vendor-shared -> must stay in vendor-shared
    const usageHelperDep = new Map([
      ['three', {
        name: 'three',
        bundleKeys: new Set(['game', 'playground']),
        bundleCount: 2,
        content: heavyContent,
        external: true,
        moduleImports: []
      }],
      ['shared/sceneHelper.js', {
        name: 'shared/sceneHelper.js',
        bundleKeys: new Set(['game', 'playground', 'home']),
        bundleCount: 3,
        content: 'import * as T from "three"; export const make = () => T;',
        external: false,
        moduleImports: [{ depName: 'three', external: true }]
      }]
    ]);
    const resHelper = partitionIsolatedVendors(
      new Set(['three', 'shared/sceneHelper.js']),
      usageHelperDep,
      { minIsolatedVendorSize: 50 * 1024 }
    );
    assert.equal(resHelper.isolatedVendors.size, 0);
    assert.ok(resHelper.remainingShared.has('three'));
  });

  test('generateIsolatedVendorBundleContent sets registerVendorSharedDependencies: true and exposes SLICE_BUNDLE_DEPENDENCIES', () => {
    const vendorEntry = { key: isolatedVendorBundleKey('@scope/heavy-lib'), depName: '@scope/heavy-lib' };
    const extMap = new Map([['@scope/heavy-lib', '({ version: 1 })']]);
    const code = generateIsolatedVendorBundleContent(vendorEntry, null, extMap);

    assert.equal(vendorEntry.key, 'vendor-scope-heavy-lib');
    assert.match(code, /"bundleKey": "vendor-scope-heavy-lib"/);
    assert.match(code, /"registerVendorSharedDependencies": true/);
    assert.match(code, /SLICE_BUNDLE_DEPENDENCIES\["@scope\/heavy-lib"\] = \(\{ version: 1 \}\);/);
    assert.match(code, /return SLICE_BUNDLE_DEPENDENCIES;/);
  });

  test('isolated vendor manifest wiring has 0 dangling and 0 orphan refs', () => {
    const gen = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} }, { silent: true });
    gen.bundles.routes = {
      home: { path: '/', components: [makeComp('Home', 10)], size: 10, dependencies: ['critical', 'vendor-shared'] },
      game: { path: '/game', components: [makeComp('Game', 10)], size: 10, dependencies: ['critical', 'vendor-shared', 'vendor-three'] }
    };
    gen.vendorShared.bundle = { file: 'slice-bundle.vendor-shared.js', size: 1024, hash: 'aaa', integrity: 'sha256:aaa' };
    gen.vendorShared.sharedDependencySet = new Set(['shared/texts.js']);
    gen.vendorShared.bundleKeysUsingSharedDependencies = new Set(['home', 'game']);
    gen.vendorShared.isolatedVendors = new Map([
      ['vendor-three', {
        key: 'vendor-three',
        depName: 'three',
        file: 'slice-bundle.vendor-three.js',
        consumerKeys: new Set(['game']),
        bundle: { file: 'slice-bundle.vendor-three.js', size: 700_000, hash: 'bbb', integrity: 'sha256:bbb' }
      }]
    ]);

    const config = gen.generateBundleConfig();
    const issues = gen.collectBundleReferentialIssues(config);
    assert.deepEqual(issues.dangling, []);
    assert.deepEqual(issues.orphans, []);
    assert.equal(config.routeBundles['/'].includes('vendor-three'), false, 'home route must not load vendor-three');
    assert.equal(config.routeBundles['/game'].includes('vendor-three'), true, 'game route must load vendor-three');
  });
});

describe('Optimization B — Coverage-aware targeted shared component chunks', () => {
  test('heavy low-coverage shared components go to targeted lazy chunks while high-coverage stay in shared-core', () => {
    const gen = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} }, { silent: true });
    gen.config.minSharedUsage = 3;
    gen.config.minTargetedSharedSize = 25 * 1024;
    gen.config.sharedCoreCoverageThreshold = 0.5;

    const navbar = makeComp('Navbar', 40 * 1024); // heavy, 100% coverage -> shared-core
    const table = makeComp('Table', 120 * 1024); // heavy, 3/10 (30%) coverage -> shared-table
    const smallHelper = makeComp('Badge', 4 * 1024); // small, 3/10 coverage -> shared-core

    gen.bundles.routes = {};
    for (let i = 1; i <= 10; i++) {
      const comps = [navbar, makeComp(`Page${i}`, 5 * 1024)];
      if (i <= 3) comps.push(table, smallHelper);
      gen.bundles.routes[`page-${i}`] = {
        path: `/page-${i}`,
        components: comps,
        size: comps.reduce((s, c) => s + c.size, 0),
        file: `slice-bundle.page-${i}.js`
      };
    }

    gen.extractSharedComponents(new Set());
    const config = gen.generateBundleConfig();
    const issues = gen.collectBundleReferentialIssues(config);

    assert.deepEqual(issues.dangling, []);
    assert.deepEqual(issues.orphans, []);

    assert.ok(config.bundles.routes['shared-core'], 'shared-core holds high-coverage & small shared components');
    assert.deepEqual(config.bundles.routes['shared-core'].components, ['Badge', 'Navbar']);

    assert.ok(config.bundles.routes['shared-table'], 'Table gets its own targeted shared chunk');
    assert.deepEqual(config.bundles.routes['shared-table'].components, ['Table']);

    // Routes 1..3 depend on shared-table; routes 4..10 do NOT!
    assert.ok(config.routeBundles['/page-1'].includes('shared-table'));
    assert.ok(config.routeBundles['/page-3'].includes('shared-table'));
    assert.equal(config.routeBundles['/page-4'].includes('shared-table'), false);
    assert.equal(config.routeBundles['/page-10'].includes('shared-table'), false);
  });
});

describe('Optimization C — Conditional boilerplate elision', () => {
  test('pure component bundle without dependencies omits SLICE_BUNDLE_DEPENDENCIES and default export resolver', () => {
    const gen = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} }, { silent: true });
    const source = gen.generateBundleFileContent(
      'slice-bundle.about.js',
      'route',
      [{
        name: 'AboutPage',
        category: 'AppComponents',
        categoryType: 'Visual',
        dependencies: new Set(),
        size: 100,
        js: 'class AboutPage extends HTMLElement {}\nwindow["AboutPage"] = AboutPage;\nreturn AboutPage;',
        html: '<section>About</section>',
        css: '.about{color:red}'
      }],
      '/about'
    );

    assert.doesNotMatch(source, /const SLICE_BUNDLE_DEPENDENCIES = \{\};/);
    assert.doesNotMatch(source, /__sliceResolveDefaultExport/);
    assert.doesNotMatch(source, /__sliceSharedDeps/);
    assert.match(source, /export const SLICE_BUNDLE_META/);
    assert.match(source, /export async function registerAll\(/);
  });

  test('route bundle with named-only bindings omits unused __sliceResolveDefaultExport but keeps shared resolver', () => {
    const gen = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} }, { silent: true });
    const source = gen.generateBundleFileContent(
      'slice-bundle.docs.js',
      'route',
      [{
        name: 'DocsPage',
        category: 'AppComponents',
        categoryType: 'Visual',
        dependencies: new Set(),
        size: 100,
        js: 'class DocsPage extends HTMLElement {}\nwindow["DocsPage"] = DocsPage;\nreturn DocsPage;',
        html: '',
        css: '',
        externalDependencies: {
          'shared/texts.js': {
            content: 'export const t = (s) => s;',
            bindings: [{ type: 'named', importedName: 't', localName: 't' }]
          }
        }
      }],
      '/docs'
    );

    assert.match(source, /const SLICE_BUNDLE_DEPENDENCIES = \{\};/);
    assert.match(source, /__sliceResolveBundleDependency/);
    assert.doesNotMatch(source, /__sliceResolveDefaultExport/);
  });
});

describe('Optimization D — BundleReport size attribution', () => {
  test('computes per-bundle JS/CSS/HTML attribution and transitive First-Load JS per route', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-report-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.framework.js'), 'export const F = 1;\n', 'utf-8');
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.critical.js'), 'export const C = 1;\n', 'utf-8');
      const heavyVendorPayload = Array.from({ length: 400 }, (_, i) => `export const mesh_${i} = ${i * 37};`).join('\n');
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.vendor-three.js'), heavyVendorPayload, 'utf-8');
      await fs.writeFile(
        path.join(tmpDir, 'slice-bundle.home.js'),
        't.innerHTML = "<div>hi</div>"; stylesManager.registerComponentStyles("Home", ".h{display:block}");\n',
        'utf-8'
      );
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.game.js'), 'export const G = 1;\n', 'utf-8');

      const config = {
        bundles: {
          framework: { file: 'slice-bundle.framework.js', components: ['Framework/Structural/Controller'] },
          vendorShared: null,
          critical: { file: 'slice-bundle.critical.js', components: ['App'] },
          routes: {
            home: { file: 'slice-bundle.home.js', dependencies: ['critical'], components: ['Home'] },
            game: { file: 'slice-bundle.game.js', dependencies: ['critical', 'vendor-three'], components: ['Game'] },
            'vendor-three': { file: 'slice-bundle.vendor-three.js', dependencies: [], components: [] }
          }
        },
        routeBundles: {
          '/': ['critical', 'home'],
          '/game': ['critical', 'vendor-three', 'game']
        }
      };

      assert.deepEqual(resolveTransitiveBundleKeys(config, ['game']), ['critical', 'vendor-three', 'game']);

      const report = buildBundleAnalysisReport(config, tmpDir, {
        externalModulesByName: new Map([['three', 't'.repeat(2000)]])
      });

      assert.equal(report.totals.files, 5);
      assert.ok(report.totals.cssBytes > 0);
      assert.ok(report.totals.htmlBytes > 0);
      assert.equal(report.topRoutes[0].path, '/game', 'route loading vendor-three has higher First-Load JS');
      assert.ok(report.topRoutes[0].rawBytes > report.topRoutes[1].rawBytes);
      assert.equal(report.externalPackages[0].name, 'three');

      const text = formatBundleAnalysisReport(report);
      assert.match(text, /Bundle attribution/);
      assert.match(text, /First-load JS by route/);
      assert.match(text, /External npm packages/);
    } finally {
      await fs.remove(tmpDir);
    }
  });
});

describe('ExportRewriter — named default export module-scope binding', () => {
  test('export default class/function keeps its identifier in scope for subsequent module statements', () => {
    const classSrc = `export default class ThemeOverride {\n  static id = 1;\n}\nconst ref = ThemeOverride.id;`;
    const classOut = transformDependencyContent(classSrc, '__sliceExports', 'ThemeOverride.js');
    const expClass = {};
    const evalClass = new Function('__sliceExports', `${classOut}\nreturn ref;`);
    assert.equal(evalClass(expClass), 1);
    assert.equal(expClass.default.id, 1);

    const fnSrc = `export default function helper() { return 42; }\nconst val = helper();`;
    const fnOut = transformDependencyContent(fnSrc, '__sliceExports', 'helper.js');
    const expFn = {};
    const evalFn = new Function('__sliceExports', `${fnOut}\nreturn val;`);
    assert.equal(evalFn(expFn), 42);
    assert.equal(expFn.default(), 42);
  });
});
