// End-to-end robustness sweep: for a wide range of project shapes, every native
// ESM bundle emitted by esbuild must parse, import cleanly in Node ESM, and
// register its components without error.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import { parse } from '@babel/parser';
import { pathToFileURL } from 'node:url';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';

function installDomStubs() {
  globalThis.window = globalThis;
  globalThis.HTMLElement = globalThis.HTMLElement || class HTMLElement {};
  globalThis.customElements = globalThis.customElements || { define() {}, get() { return undefined; } };
  const el = () => ({
    setAttribute() {}, appendChild() {}, removeAttribute() {},
    classList: { add() {}, remove() {} }, style: {}, innerHTML: '', children: []
  });
  globalThis.document = globalThis.document || {
    createElement: el, createElementNS: el, createTextNode: el,
    head: el(), body: el(), documentElement: el(),
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}
  };
  globalThis.localStorage = globalThis.localStorage || {
    getItem: () => null, setItem() {}, removeItem() {}, length: 0
  };
}

async function generateProject({ components, helpers = {}, size = 3000 }) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-robust-'));

  if (Object.keys(helpers).length > 0) {
    const sharedDir = path.join(tmp, 'src', 'Components', 'Visual', 'shared');
    await fs.ensureDir(sharedDir);
    for (const [file, content] of Object.entries(helpers)) {
      await fs.writeFile(path.join(sharedDir, file), content);
    }
  }

  const analysisComponents = [];
  const routes = [];
  for (const comp of components) {
    const dir = path.join(tmp, 'src', 'Components', 'Visual', comp.name);
    await fs.ensureDir(dir);
    await fs.writeFile(
      path.join(dir, `${comp.name}.js`),
      comp.source ?? `export default class ${comp.name.replace(/[^a-zA-Z0-9_$]/g, '_')} { r() { return 1; } }`
    );
    const compRoutes = comp.routes ?? [`/${comp.name.toLowerCase()}`];
    analysisComponents.push({
      name: comp.name, category: 'Visual', categoryType: 'Visual', path: dir,
      dependencies: new Set(), routes: new Set(compRoutes), size
    });
    for (const r of compRoutes) {
      if (!routes.some((existing) => existing.path === r)) {
        routes.push({ path: r, component: comp.name, dependencies: new Set([comp.name]) });
      }
    }
  }

  const gen = new BundleGenerator(import.meta.url, {
    components: analysisComponents,
    routes,
    routeGroups: new Map(),
    metrics: {
      totalComponents: analysisComponents.length,
      totalRoutes: routes.length,
      sharedPercentage: 0,
      totalSize: analysisComponents.length * size
    }
  }, { output: 'src', silent: true });
  gen.sliceConfig = {};
  gen.srcPath = path.join(tmp, 'src');
  gen.bundlesPath = path.join(tmp, 'src', 'bundles');
  gen.distPath = path.join(tmp, 'dist');
  gen.componentsPath = path.join(tmp, 'src', 'Components');

  const result = await gen.generate();
  return { tmp, gen, result, bundlesDir: gen.bundlesPath };
}

async function loadAllBundles(bundlesDir) {
  installDomStubs();
  const allJs = (await fs.readdir(bundlesDir))
    .filter((f) => f.endsWith('.js') && !f.includes('bundle.config'))
    .sort();

  for (const file of allJs) {
    const text = await fs.readFile(path.join(bundlesDir, file), 'utf8');
    assert.doesNotThrow(
      () => parse(text, { sourceType: 'module' }),
      `${file} must parse as an ES module`
    );
  }

  const entryFiles = allJs.filter((f) => f.startsWith('slice-bundle.'));
  const controller = { classes: new Map(), templates: new Map(), componentCategories: new Map(), requestedStyles: new Set() };
  const stylesManager = { registerComponentStyles() {}, __sliceRegisteredComponentStyles: new Set() };

  for (const file of entryFiles) {
    const url = `${pathToFileURL(path.join(bundlesDir, file)).href}?t=${process.hrtime.bigint()}`;
    const mod = await import(url);
    assert.equal(typeof mod.registerAll, 'function', `${file} must export registerAll`);
    await mod.registerAll(controller, stylesManager);
  }

  return { files: allJs, registered: [...controller.classes.keys()], controller };
}

const padTo = (bytes, tag) => {
  let out = '';
  let i = 0;
  while (out.length < bytes) {
    out += `export const ${tag}${i} = "${'x'.repeat(20)}";\n`;
    i += 1;
  }
  return out;
};

describe('the native ESM bundler survives awkward project shapes', () => {
  const shapes = [
    {
      label: 'a single component',
      spec: { components: [{ name: 'Solo' }] }
    },
    {
      label: 'component names with digits, underscores, and dashes',
      spec: {
        components: [
          { name: 'my-btn', source: 'export default class MyBtn { r() { return 1; } }' },
          { name: 'my_btn', source: 'export default class MyBtn2 { r() { return 2; } }' },
          { name: 'Btn2' },
          { name: 'X' }
        ]
      }
    },
    {
      label: 'many components, forcing splits over maxRouteBundleSize',
      spec: {
        components: Array.from({ length: 24 }, (_, i) => ({ name: `Comp${i}` })),
        size: 20000
      }
    },
    {
      label: 'more components than maxCriticalComponents, all on one route',
      spec: {
        components: Array.from({ length: 20 }, (_, i) => ({ name: `Crit${i}`, routes: ['/'] })),
        size: 500
      }
    },
    {
      label: 'a deep chain of relative helpers',
      spec: {
        helpers: {
          'l0.js': 'export const L0 = "0";\n',
          'l1.js': "import { L0 } from './l0.js';\nexport const L1 = L0 + '1';\n",
          'l2.js': "import { L1 } from './l1.js';\nexport const L2 = L1 + '2';\n",
          'l3.js': "import { L2 } from './l2.js';\nexport const L3 = L2 + '3';\n",
          'l4.js': "import { L3 } from './l3.js';\nexport function deep() { return L3 + '4'; }\n" + padTo(2500, 'deep')
        },
        components: [
          { name: 'Alpha', source: "import { deep } from '../shared/l4.js';\nexport default class Alpha { r() { return deep(); } }" },
          { name: 'Beta', source: "import { deep } from '../shared/l4.js';\nexport default class Beta { r() { return deep(); } }" }
        ]
      }
    },
    {
      label: 'a component with module-level top-level await',
      spec: {
        components: [
          { name: 'Awaiter', source: 'const cfg = await Promise.resolve(1);\nexport default class Awaiter { r() { return cfg; } }' },
          { name: 'Plain' }
        ]
      }
    },
    {
      label: 'a component with named module-level exports',
      spec: {
        components: [
          { name: 'Exporter', source: 'export const TAG = 1;\nexport function help() { return TAG; }\nexport default class Exporter { r() { return help(); } }' },
          { name: 'Plain' }
        ]
      }
    },
    {
      label: 'circular relative helpers (native ESM live bindings)',
      spec: {
        helpers: {
          'a.js': "import { B } from './b.js';\nexport const A = 'a';\nexport const getAB = () => A + ':' + B;\n",
          'b.js': "import { A } from './a.js';\nexport const B = 'b';\nexport const getBA = () => B + ':' + A;\n"
        },
        components: [
          { name: 'Alpha', source: "import { getAB } from '../shared/a.js';\nexport default class Alpha { r() { return getAB(); } }" },
          { name: 'Beta', source: "import { getBA } from '../shared/b.js';\nexport default class Beta { r() { return getBA(); } }" }
        ]
      }
    }
  ];

  for (const { label, spec } of shapes) {
    test(`${label}: every emitted bundle parses, loads and registers`, async () => {
      const { tmp, bundlesDir } = await generateProject(spec);
      try {
        const { files, registered } = await loadAllBundles(bundlesDir);
        assert.ok(files.length > 0, 'the project must emit at least one bundle');
        assert.ok(registered.length > 0, `no component registered (bundles: ${files.join(', ')})`);
      } finally {
        await fs.remove(tmp);
      }
    });
  }
});

describe('degenerate inputs do not crash the generator', () => {
  test('a project with no components at all', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-robust-empty-'));
    try {
      const gen = new BundleGenerator(import.meta.url, {
        components: [], routes: [], routeGroups: new Map(),
        metrics: { totalComponents: 0, totalRoutes: 0, sharedPercentage: 0, totalSize: 0 }
      }, { output: 'src', silent: true });
      gen.sliceConfig = {};
      gen.srcPath = path.join(tmp, 'src');
      gen.bundlesPath = path.join(tmp, 'src', 'bundles');
      gen.distPath = path.join(tmp, 'dist');
      gen.componentsPath = path.join(tmp, 'src', 'Components');

      const result = await gen.generate();
      assert.ok(result.config, 'an empty project must still produce a config');
      assert.equal(result.config.format, 'esm');
    } finally {
      await fs.remove(tmp);
    }
  });

  test('a component whose file has no html or css sidecars', async () => {
    const { tmp, bundlesDir } = await generateProject({
      components: [{ name: 'BareOnly' }]
    });
    try {
      const { registered } = await loadAllBundles(bundlesDir);
      assert.ok(registered.includes('BareOnly'));
    } finally {
      await fs.remove(tmp);
    }
  });
});
