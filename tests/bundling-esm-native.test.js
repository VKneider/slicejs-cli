import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import { buildBundleAnalysisReport } from '../commands/utils/bundling/emit/BundleReport.js';

async function createEsmFixtureProject() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-esm-native-test-'));
  const srcDir = path.join(root, 'src');
  const distDir = path.join(root, 'dist');
  const compDir = path.join(srcDir, 'Components', 'AppComponents');

  await fs.mkdir(path.join(compDir, 'HomePage'), { recursive: true });
  await fs.mkdir(path.join(compDir, 'AboutPage'), { recursive: true });
  await fs.mkdir(path.join(compDir, 'AnalyticsPage'), { recursive: true });
  await fs.mkdir(path.join(srcDir, 'utils'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'tree-shake-lib'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'heavy-chart-lib'), { recursive: true });

  await fs.writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'esm-fixture', version: '1.0.0', type: 'module' })
  );
  await fs.writeFile(
    path.join(srcDir, 'sliceConfig.json'),
    JSON.stringify({ loading: { enabled: false }, paths: { components: { AppComponents: { path: '/Components/AppComponents', type: 'Visual' } } } })
  );
  await fs.writeFile(
    path.join(srcDir, 'Components', 'components.js'),
    `const components = { HomePage: 'AppComponents', AboutPage: 'AppComponents', AnalyticsPage: 'AppComponents' };\nexport default components;\n`
  );

  // External package with dead code that esbuild must tree-shake out
  await fs.writeFile(
    path.join(root, 'node_modules', 'tree-shake-lib', 'package.json'),
    JSON.stringify({ name: 'tree-shake-lib', version: '1.0.0', type: 'module', main: 'index.js', sideEffects: false })
  );
  await fs.writeFile(
    path.join(root, 'node_modules', 'tree-shake-lib', 'index.js'),
    `export function usedHelper(x) { return 'USED:' + x; }
export function unusedGiantHelper() { return 'DEAD_CODE_MARKER_SHOULD_BE_SHAKEN_OUT'; }
`
  );

  // Heavy external package used by AboutPage & AnalyticsPage (NOT HomePage)
  await fs.writeFile(
    path.join(root, 'node_modules', 'heavy-chart-lib', 'package.json'),
    JSON.stringify({ name: 'heavy-chart-lib', version: '1.0.0', type: 'module', main: 'index.js', sideEffects: false })
  );
  const bigRows = Array.from({ length: 400 }, (_, i) => `"chart_row_${i}_token"`).join(',');
  await fs.writeFile(
    path.join(root, 'node_modules', 'heavy-chart-lib', 'index.js'),
    `export const SERIES = [${bigRows}];
export function renderChart(n) { return SERIES.length + n; }
`
  );

  // Shared local helper with `export default class` referenced in module scope
  await fs.writeFile(
    path.join(srcDir, 'utils', 'SharedStore.js'),
    `export default class SharedStore {
  static tag(v) { return 'store:' + v; }
}
export const STORE_REF = SharedStore;
export const UNUSED_LOCAL_EXPORT = 'LOCAL_DEAD_CODE_MARKER';
`
  );

  await fs.writeFile(path.join(compDir, 'HomePage', 'HomePage.html'), `<div>Home</div>`);
  await fs.writeFile(path.join(compDir, 'HomePage', 'HomePage.css'), `.home { color: red; }`);
  await fs.writeFile(
    path.join(compDir, 'HomePage', 'HomePage.js'),
    `import { usedHelper } from 'tree-shake-lib';
import SharedStore, { STORE_REF } from '../../../utils/SharedStore.js';
export default class HomePage {
  static run() { return usedHelper(SharedStore.tag('ok')) + ':' + (STORE_REF === SharedStore); }
}
`
  );

  await fs.writeFile(path.join(compDir, 'AboutPage', 'AboutPage.html'), `<div>About</div>`);
  await fs.writeFile(path.join(compDir, 'AboutPage', 'AboutPage.css'), `.about { color: blue; }`);
  await fs.writeFile(
    path.join(compDir, 'AboutPage', 'AboutPage.js'),
    `import { renderChart } from 'heavy-chart-lib';
import SharedStore from '../../../utils/SharedStore.js';
export default class AboutPage {
  static run() { return SharedStore.tag(renderChart(1)); }
}
`
  );

  await fs.writeFile(path.join(compDir, 'AnalyticsPage', 'AnalyticsPage.html'), `<div>Analytics</div>`);
  await fs.writeFile(path.join(compDir, 'AnalyticsPage', 'AnalyticsPage.css'), ``);
  await fs.writeFile(
    path.join(compDir, 'AnalyticsPage', 'AnalyticsPage.js'),
    `import { renderChart } from 'heavy-chart-lib';
export default class AnalyticsPage {
  static run() { return renderChart(2); }
}
`
  );

  const analysisData = {
    components: [
      {
        name: 'HomePage',
        fileName: 'HomePage',
        category: 'AppComponents',
        categoryType: 'Visual',
        path: path.join(compDir, 'HomePage'),
        dependencies: new Set(),
        routes: new Set(['/']),
        size: 300
      },
      {
        name: 'AboutPage',
        fileName: 'AboutPage',
        category: 'AppComponents',
        categoryType: 'Visual',
        path: path.join(compDir, 'AboutPage'),
        dependencies: new Set(),
        routes: new Set(['/about']),
        size: 300
      },
      {
        name: 'AnalyticsPage',
        fileName: 'AnalyticsPage',
        category: 'AppComponents',
        categoryType: 'Visual',
        path: path.join(compDir, 'AnalyticsPage'),
        dependencies: new Set(),
        routes: new Set(['/analytics']),
        size: 300
      }
    ],
    routes: [
      { path: '/', component: 'HomePage' },
      { path: '/about', component: 'AboutPage' },
      { path: '/analytics', component: 'AnalyticsPage' }
    ],
    metrics: { totalComponents: 3, totalRoutes: 3, sharedPercentage: 0, totalSize: 900 }
  };

  return { root, srcDir, distDir, analysisData };
}

test('Native ESM bundler tree-shakes unused exports, splits shared chunks via esbuild, and preserves Controller registerAll contract', async () => {
  const { root, srcDir, distDir, analysisData } = await createEsmFixtureProject();
  const prevCwd = process.cwd();
  process.chdir(root);

  try {
    const generator = new BundleGenerator(import.meta.url, analysisData, {
      minify: true,
      obfuscate: true,
      hashFilenames: true,
      output: 'dist',
      silent: true
    });
    generator.srcPath = srcDir;
    generator.distPath = distDir;
    generator.bundlesPath = path.join(distDir, 'bundles');
    generator.componentsPath = path.join(srcDir, 'Components');

    const result = await generator.generate();
    assert.equal(result.config.format, 'esm');
    assert.equal(result.config.bundles.vendorShared, null);

    // 1. Split ESM chunks should isolate heavy-chart-lib away from HomePage
    const chunks = result.config.bundles.chunks || {};
    const chunkList = Object.values(chunks);
    assert.ok(chunkList.length >= 1, 'Expected at least one shared esbuild split chunk');

    const chartChunk = chunkList.find((c) => c.packages.includes('heavy-chart-lib'));
    assert.ok(chartChunk, `Expected split chunk containing heavy-chart-lib, got: ${JSON.stringify(chunks)}`);
    assert.match(chartChunk.file, /^slice-chunk\..+\.[0-9a-zA-Z_-]{8}\.js$/);
    assert.ok(!chartChunk.importers.includes('home'), `home must not import chartChunk: ${chartChunk.importers}`);
    assert.ok(chartChunk.importers.includes('about'));
    assert.ok(chartChunk.importers.includes('analytics'));

    // 2. Dead code in both tree-shake-lib and SharedStore.js must be tree-shaken away
    const allEmittedJs = await Promise.all(
      (await fs.readdir(generator.bundlesPath))
        .filter((f) => f.endsWith('.js'))
        .map((f) => fs.readFile(path.join(generator.bundlesPath, f), 'utf8'))
    );
    const combinedOutput = allEmittedJs.join('\n');
    assert.equal(combinedOutput.includes('DEAD_CODE_MARKER_SHOULD_BE_SHAKEN_OUT'), false);
    assert.equal(combinedOutput.includes('LOCAL_DEAD_CODE_MARKER'), false);
    assert.equal(combinedOutput.includes('__SLICE_SHARED_DEPS__'), false);
    assert.equal(combinedOutput.includes('new Function'), false);

    // 3. Dynamically import the real emitted HomePage bundle in Node ESM and run registerAll()
    const homeEntry = result.config.bundles.routes.home;
    assert.ok(homeEntry?.file, 'Expected home route bundle entry');
    assert.match(homeEntry.file, /^slice-bundle\.home\.[0-9a-f]{8}\.js$/);

    const mod = await import(pathToFileURL(path.join(generator.bundlesPath, homeEntry.file)).href);
    assert.equal(mod.SLICE_BUNDLE_META.format, 'esm');
    assert.deepEqual(mod.SLICE_BUNDLE_META.components, ['HomePage']);

    const mockController = {
      classes: new Map(),
      componentCategories: new Map(),
      templates: new Map(),
      requestedStyles: new Set()
    };
    const registeredStyles = new Map();
    const mockStylesManager = {
      registerComponentStyles(name, css) {
        registeredStyles.set(name, css);
      }
    };
    globalThis.document = {
      createElement() {
        return { innerHTML: '' };
      }
    };

    try {
      await mod.registerAll(mockController, mockStylesManager);
    } finally {
      delete globalThis.document;
    }

    const HomePageClass = mockController.classes.get('HomePage');
    assert.equal(typeof HomePageClass, 'function');
    assert.equal(HomePageClass.run(), 'USED:store:ok:true');
    assert.equal(mockController.componentCategories.get('HomePage'), 'AppComponents');
    assert.equal(mockController.templates.get('HomePage')?.innerHTML, '<div>Home</div>');
    assert.equal(mockController.requestedStyles.has('HomePage'), true);
    assert.ok(registeredStyles.get('HomePage')?.includes('color:red'));

    // 4. BundleReport includes split ESM chunks in totals and per-route First-Load JS
    const report = buildBundleAnalysisReport(result.config, generator.bundlesPath, {
      esmExternalPackages: generator.esmExternalPackages
    });
    const homeRoute = report.routes.find((r) => r.path === '/');
    const aboutRoute = report.routes.find((r) => r.path === '/about');
    assert.ok(homeRoute && aboutRoute);
    assert.ok(
      aboutRoute.rawBytes > homeRoute.rawBytes,
      `Expected /about (${aboutRoute.rawBytes}B) to account for heavy chart chunk vs / (${homeRoute.rawBytes}B)`
    );
    assert.ok(aboutRoute.bundles.includes(chartChunk.file));
    assert.ok(!homeRoute.bundles.includes(chartChunk.file));
  } finally {
    process.chdir(prevCwd);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Native ESM bundler emits distinct entry files for budget-split route parts sharing the same path', async () => {
  const { root, srcDir, distDir, analysisData } = await createEsmFixtureProject();
  const prevCwd = process.cwd();
  process.chdir(root);

  try {
    const generator = new BundleGenerator(import.meta.url, analysisData, {
      minify: true,
      obfuscate: true,
      hashFilenames: true,
      output: 'dist',
      silent: true
    });
    generator.srcPath = srcDir;
    generator.distPath = distDir;
    generator.bundlesPath = path.join(distDir, 'bundles');
    generator.componentsPath = path.join(srcDir, 'Components');

    // Simulate BudgetRebalancer splitting `/about` into two parts that share `path: '/about'`
    await fs.mkdir(generator.bundlesPath, { recursive: true });
    generator.bundles.routes = {
      'about--p1': {
        path: '/about',
        components: [analysisData.components[1]],
        dependencies: [],
        size: 300
      },
      'about--p2': {
        path: '/about',
        components: [analysisData.components[2]],
        dependencies: [],
        size: 300
      }
    };

    const files = await generator.generateBundleFiles();
    const p1 = generator.bundles.routes['about--p1'];
    const p2 = generator.bundles.routes['about--p2'];

    assert.match(p1.file, /^slice-bundle\.about--p1\.[0-9a-f]{8}\.js$/);
    assert.match(p2.file, /^slice-bundle\.about--p2\.[0-9a-f]{8}\.js$/);
    assert.notEqual(p1.file, p2.file);
    assert.ok(files.some((f) => f.file === p1.file));
    assert.ok(files.some((f) => f.file === p2.file));
  } finally {
    process.chdir(prevCwd);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('RoutePlanner preserves both "/" and "/home" routes without overwriting on shared "home" slug', async () => {
  const { root, srcDir, distDir, analysisData } = await createEsmFixtureProject();
  const prevCwd = process.cwd();
  process.chdir(root);

  try {
    // Give `/` (HomePage) and `/home` (AboutPage) distinct components in per-route mode
    analysisData.routes = [
      { path: '/', component: 'HomePage' },
      { path: '/home', component: 'AboutPage' },
      { path: '/analytics', component: 'AnalyticsPage' }
    ];
    analysisData.components[1].routes = new Set(['/home']);

    const generator = new BundleGenerator(import.meta.url, analysisData, {
      minify: true,
      obfuscate: true,
      hashFilenames: true,
      output: 'dist',
      silent: true
    });
    generator.srcPath = srcDir;
    generator.distPath = distDir;
    generator.bundlesPath = path.join(distDir, 'bundles');
    generator.componentsPath = path.join(srcDir, 'Components');
    generator.config.strategy = 'per-route';

    await fs.mkdir(generator.bundlesPath, { recursive: true });
    generator.identifyCriticalComponents();
    generator.assignPerRouteBundles(new Set());
    await generator.generateBundleFiles();
    const config = generator.generateBundleConfig(null);

    assert.ok(config.routeBundles['/']?.length > 0, 'Expected routeBundles["/"] to be present');
    assert.ok(config.routeBundles['/home']?.length > 0, 'Expected routeBundles["/home"] to be present');
    assert.notEqual(config.routeBundles['/'][0], config.routeBundles['/home'][0]);

    const rootBundle = config.bundles.routes[config.routeBundles['/'][0]];
    const homeBundle = config.bundles.routes[config.routeBundles['/home'][0]];
    assert.deepEqual(rootBundle.components, ['HomePage']);
    assert.deepEqual(homeBundle.components, ['AboutPage']);
  } finally {
    process.chdir(prevCwd);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DependencyAnalyzer + Native ESM bundler splits routes.js nested children (incl. index path: "") into lazy per-route bundles for MultiRoute parentPath shells', async () => {
  const { default: DependencyAnalyzer } = await import('../commands/utils/bundling/DependencyAnalyzer.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-children-multiroute-'));
  const srcDir = path.join(root, 'src');
  const compDir = path.join(srcDir, 'Components', 'AppComponents');
  const visualDir = path.join(srcDir, 'Components', 'Visual');
  const prevCwd = process.cwd();

  try {
    await fs.mkdir(path.join(compDir, 'AdminShell'), { recursive: true });
    await fs.mkdir(path.join(compDir, 'AdminOverview'), { recursive: true });
    await fs.mkdir(path.join(compDir, 'AdminUsers'), { recursive: true });
    await fs.mkdir(path.join(visualDir, 'MultiRoute'), { recursive: true });

    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'children-fixture', version: '1.0.0', type: 'module' }));
    await fs.writeFile(
      path.join(srcDir, 'sliceConfig.json'),
      JSON.stringify({
        loading: { enabled: false },
        paths: {
          components: {
            AppComponents: { path: '/Components/AppComponents', type: 'Visual' },
            Visual: { path: '/Components/Visual', type: 'Visual' }
          }
        }
      })
    );
    await fs.writeFile(
      path.join(srcDir, 'Components', 'components.js'),
      `const components = { AdminShell: 'AppComponents', AdminOverview: 'AppComponents', AdminUsers: 'AppComponents', MultiRoute: 'Visual' };\nexport default components;\n`
    );
    await fs.writeFile(
      path.join(srcDir, 'routes.js'),
      `export default [
  {
    path: '/admin',
    component: 'AdminShell',
    children: [
      { path: '', component: 'AdminOverview', metadata: { title: 'Overview' } },
      { path: '/users', component: 'AdminUsers', metadata: { title: 'Users' } }
    ]
  }
];
`
    );
    await fs.writeFile(
      path.join(compDir, 'AdminShell', 'AdminShell.js'),
      `export default class AdminShell { async init() { await slice.build('MultiRoute', { parentPath: '/admin' }); } }\n`
    );
    await fs.writeFile(path.join(compDir, 'AdminOverview', 'AdminOverview.js'), `export default class AdminOverview {}\n`);
    await fs.writeFile(path.join(compDir, 'AdminUsers', 'AdminUsers.js'), `export default class AdminUsers {}\n`);
    await fs.writeFile(path.join(visualDir, 'MultiRoute', 'MultiRoute.js'), `export default class MultiRoute {}\n`);

    process.chdir(root);
    const analyzer = new DependencyAnalyzer(import.meta.url, { silent: true });
    const analysisData = await analyzer.analyze();

    const adminShell = analysisData.components.find((c) => c.name === 'AdminShell');
    assert.ok(adminShell, 'Expected AdminShell component');
    assert.deepEqual(
      adminShell.multiRouteTargets.map((t) => `${t.path}:${t.component}`),
      ['/admin:AdminOverview', '/admin/users:AdminUsers']
    );

    const generator = new BundleGenerator(import.meta.url, analysisData, {
      minify: true,
      obfuscate: true,
      hashFilenames: true,
      output: 'dist',
      silent: true
    });
    const result = await generator.generate();

    assert.ok(result.config.routeBundles['/admin']?.length > 0, 'Expected /admin route bundle');
    assert.ok(result.config.routeBundles['/admin/users']?.length > 0, 'Expected /admin/users route bundle');

    const overviewBundle = result.config.bundles.routes[result.config.routeBundles['/admin'].at(-1)];
    const usersBundle = result.config.bundles.routes[result.config.routeBundles['/admin/users'].at(-1)];
    assert.ok(overviewBundle.components.includes('AdminOverview'));
    assert.ok(!overviewBundle.components.includes('AdminUsers'), 'AdminUsers must stay lazy off /admin');
    assert.ok(usersBundle.components.includes('AdminUsers'));
    assert.ok(!usersBundle.components.includes('AdminOverview'), 'AdminOverview must stay lazy off /admin/users');
  } finally {
    process.chdir(prevCwd);
    await fs.rm(root, { recursive: true, force: true });
  }
});
