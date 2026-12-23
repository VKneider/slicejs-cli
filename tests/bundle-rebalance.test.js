import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import { compileNativeEsmBundles } from '../commands/utils/bundling/emit/EsmBundleCompiler.js';

function makeGenerator() {
  const gen = new BundleGenerator(import.meta.url, null, {});
  gen.sliceConfig = {};
  return gen;
}

// codeSize drives budgeting; size (folder) is intentionally large to prove it is
// NOT what the rebalancer measures.
function comp(name, codeSize, folderSize = codeSize) {
  return { name, size: folderSize, codeSize };
}

describe('rebalanceBundlesByBudget — referential integrity + code-size budgeting', () => {
  test('a pinned bundle (shared-core) is never split, even when oversized', () => {
    const gen = makeGenerator();
    const bundles = {
      'shared-core': { paths: [], components: [comp('A', 60), comp('B', 60), comp('C', 60)], dependencies: ['critical'] },
      'home': { path: '/', components: [comp('X', 40)], dependencies: ['critical', 'shared-core'] }
    };
    gen.rebalanceBundlesByBudget(bundles, { maxBundleSize: 100, maxRequests: 50, pinnedKeys: new Set(['shared-core']) });

    assert.ok(bundles['shared-core'], 'shared-core must survive rebalance');
    assert.ok(!Object.keys(bundles).some((k) => k.startsWith('shared-core--p')), 'shared-core must not be split into parts');
    assert.ok(bundles['home'].dependencies.includes('shared-core'));
  });

  test('budget uses code size, not folder size (no split from sidecar assets)', () => {
    const gen = makeGenerator();
    const bundles = {
      'home': { path: '/', components: [comp('A', 40, 900_000), comp('B', 40, 900_000)] }
    };
    gen.rebalanceBundlesByBudget(bundles, { maxBundleSize: 100, maxRequests: 50 });
    assert.deepEqual(Object.keys(bundles), ['home']);
    assert.equal(bundles['home'].size, 80);
  });

  test('a non-pinned oversized bundle still splits (on code size)', () => {
    const gen = makeGenerator();
    const bundles = {
      'big': { path: '/big', components: [comp('A', 60), comp('B', 60), comp('C', 60)] }
    };
    gen.rebalanceBundlesByBudget(bundles, { maxBundleSize: 100, maxRequests: 50 });
    const keys = Object.keys(bundles);
    assert.ok(keys.length > 1, 'oversized non-pinned bundle should split');
    assert.ok(keys.every((k) => k.startsWith('big')), 'parts keep the base key');
  });

  test('pinned bundles count toward the request budget but are never merged away', () => {
    const gen = makeGenerator();
    const bundles = {
      'shared-core': { paths: [], components: [comp('S', 10)], dependencies: ['critical'] },
      'a': { path: '/a', components: [comp('A', 10)] },
      'b': { path: '/b', components: [comp('B', 10)] },
      'c': { path: '/c', components: [comp('C', 10)] }
    };
    gen.rebalanceBundlesByBudget(bundles, { maxBundleSize: 1000, maxRequests: 3, pinnedKeys: new Set(['shared-core']) });
    assert.ok(bundles['shared-core'], 'pinned bundle survives the merge pass');
    assert.ok(Object.keys(bundles).length <= 3);
  });
});

describe('emitted file names for size-split route parts', () => {
  test('parts sharing a route path emit to distinct files with matching SLICE_BUNDLE_META', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-split-'));
    try {
      const srcDir = path.join(tmp, 'src');
      const bundlesDir = path.join(tmp, 'src', 'bundles');
      const compADir = path.join(srcDir, 'Components', 'Visual', 'PartA');
      const compBDir = path.join(srcDir, 'Components', 'Visual', 'PartB');
      await fs.ensureDir(compADir);
      await fs.ensureDir(compBDir);
      await fs.ensureDir(bundlesDir);
      await fs.writeFile(path.join(compADir, 'PartA.js'), 'export default class PartA {}\n');
      await fs.writeFile(path.join(compBDir, 'PartB.js'), 'export default class PartB {}\n');

      const gen = makeGenerator();
      gen.srcPath = srcDir;
      gen.bundlesPath = bundlesDir;
      gen.bundles.routes = {
        'playground--p1': {
          path: '/playground',
          components: [{ name: 'PartA', category: 'Visual', path: compADir }],
          size: 100
        },
        'playground--p2': {
          path: '/playground',
          components: [{ name: 'PartB', category: 'Visual', path: compBDir }],
          size: 100
        }
      };

      await compileNativeEsmBundles(gen);

      assert.equal(gen.bundles.routes['playground--p1'].file, 'slice-bundle.playground--p1.js');
      assert.equal(gen.bundles.routes['playground--p2'].file, 'slice-bundle.playground--p2.js');

      const written = (await fs.readdir(bundlesDir)).filter((f) => f.startsWith('slice-bundle.') && f.endsWith('.js')).sort();
      assert.deepEqual(written, ['slice-bundle.playground--p1.js', 'slice-bundle.playground--p2.js']);

      const mod = await import(`${pathToFileURL(path.join(bundlesDir, 'slice-bundle.playground--p1.js')).href}?t=${process.hrtime.bigint()}`);
      assert.equal(mod.SLICE_BUNDLE_META.bundleKey, 'playground--p1');
      assert.equal(mod.SLICE_BUNDLE_META.route, '/playground');
    } finally {
      await fs.remove(tmp);
    }
  });
});

describe('collectBundleReferentialIssues', () => {
  test('flags a dependency reference to a bundle that was not emitted', () => {
    const gen = makeGenerator();
    const config = {
      bundles: { critical: {}, routes: { home: { dependencies: ['critical', 'shared-core'] } } },
      routeBundles: { '/': ['critical', 'shared-core', 'home'] }
    };
    const { dangling } = gen.collectBundleReferentialIssues(config);
    assert.deepEqual(dangling, ['shared-core']);
  });

  test('flags an emitted bundle that no route references (orphan)', () => {
    const gen = makeGenerator();
    const config = {
      bundles: { critical: {}, routes: { home: { dependencies: ['critical'] }, ghost: { dependencies: ['critical'] } } },
      routeBundles: { '/': ['critical', 'home'] }
    };
    const { orphans } = gen.collectBundleReferentialIssues(config);
    assert.deepEqual(orphans, ['ghost']);
  });

  test('a well-formed config with shared-core has no issues', () => {
    const gen = makeGenerator();
    const config = {
      bundles: {
        critical: {},
        routes: {
          home: { dependencies: ['critical', 'shared-core'] },
          'shared-core': { dependencies: ['critical'] }
        }
      },
      routeBundles: { '/': ['critical', 'shared-core', 'home'] }
    };
    const { dangling, orphans } = gen.collectBundleReferentialIssues(config);
    assert.deepEqual(dangling, []);
    assert.deepEqual(orphans, []);
  });
});
