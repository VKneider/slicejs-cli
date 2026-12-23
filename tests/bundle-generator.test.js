import { test } from 'node:test';
import assert from 'node:assert/strict';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import { withTestProject } from './helpers/setup.js';

const createComponent = (name, deps = []) => ({
  name,
  category: 'Visual',
  categoryType: 'Visual',
  dependencies: new Set(deps),
  size: 10,
  path: `/tmp/${name}`
});

test('computeBundleIntegrity returns sha256 hash', () => {
  const generator = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} });
  const components = [createComponent('Button', ['Input']), createComponent('Input')];

  const integrity = generator.computeBundleIntegrity(components, 'critical', null, 'critical', 'slice-bundle.critical.js');

  assert.match(integrity, /^sha256:[a-f0-9]{64}$/);
});

test('computeBundleIntegrity changes with component dependencies', () => {
  const generator = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} });
  const baseComponents = [createComponent('Button', ['Input']), createComponent('Input')];
  const changedComponents = [createComponent('Button', ['Input', 'Icon']), createComponent('Input'), createComponent('Icon')];

  const baseIntegrity = generator.computeBundleIntegrity(baseComponents, 'critical', null, 'critical', 'slice-bundle.critical.js');
  const changedIntegrity = generator.computeBundleIntegrity(changedComponents, 'critical', null, 'critical', 'slice-bundle.critical.js');

  assert.notEqual(baseIntegrity, changedIntegrity);
});

test('generateBundleConfig outputs native ESM manifest fields', () => {
  const generator = new BundleGenerator(import.meta.url, {
    components: [],
    routes: [],
    metrics: {
      totalComponents: 0,
      totalRoutes: 0,
      sharedPercentage: 0,
      totalSize: 0
    }
  });

  const config = generator.generateBundleConfig(null);
  assert.equal(config.format, 'esm');
  assert.ok(config.generated);
  assert.ok(config.bundles);
  assert.ok(['enabled', 'disabled'].includes(config.loadingPolicy));
});

test('loading policy is enabled when sliceConfig loading.enabled is true', () => {
  const generator = new BundleGenerator(import.meta.url, {
    components: [],
    routes: [],
    metrics: {
      totalComponents: 0,
      totalRoutes: 0,
      sharedPercentage: 0,
      totalSize: 0
    },
    sliceConfig: { loading: { enabled: true } }
  });

  const config = generator.generateBundleConfig(null);
  assert.equal(config.loadingPolicy, 'enabled');
});

test('loading policy falls back to project sliceConfig when analysisData lacks sliceConfig', async () => {
  await withTestProject(async () => {
    const generator = new BundleGenerator(import.meta.url, {
      components: [],
      routes: [],
      metrics: {
        totalComponents: 0,
        totalRoutes: 0,
        sharedPercentage: 0,
        totalSize: 0
      }
    });

    const config = generator.generateBundleConfig(null);
    assert.equal(config.loadingPolicy, 'enabled');
  });
});

test('loading enabled always includes Loading component in critical bundle', () => {
  const loading = {
    ...createComponent('Loading'),
    routes: new Set(),
    size: 100000
  };
  const home = {
    ...createComponent('HomePage'),
    routes: new Set(['/'])
  };

  const generator = new BundleGenerator(import.meta.url, {
    components: [loading, home],
    routes: [{ path: '/', component: 'HomePage' }],
    metrics: {
      totalComponents: 2,
      totalRoutes: 1,
      sharedPercentage: 0,
      totalSize: 100010
    },
    sliceConfig: { loading: { enabled: true } }
  });

  generator.identifyCriticalComponents();

  assert.ok(generator.bundles.critical.components.some((component) => component.name === 'Loading'));
  assert.equal(generator.generateBundleConfig().loadingPolicy, 'enabled');
});

test('shared-core is wired as dependency for affected route bundles', () => {
  const generator = new BundleGenerator(import.meta.url, {
    components: [],
    routes: [],
    metrics: {
      totalComponents: 0,
      totalRoutes: 0,
      sharedPercentage: 0,
      totalSize: 0
    }
  });

  generator.config.minSharedUsage = 2;
  generator.bundles.critical.components = [createComponent('AppShell')];

  generator.bundles.routes = {
    alpha: {
      path: '/alpha',
      components: [createComponent('SharedWidget'), createComponent('AlphaOnly')],
      size: 20,
      file: 'slice-bundle.alpha.js'
    },
    beta: {
      path: '/beta',
      components: [createComponent('SharedWidget'), createComponent('BetaOnly')],
      size: 20,
      file: 'slice-bundle.beta.js'
    }
  };

  generator.extractSharedComponents(new Set());
  const config = generator.generateBundleConfig();

  assert.ok(config.bundles.routes['shared-core']);
  assert.deepEqual(config.bundles.routes.alpha.dependencies, ['critical', 'shared-core']);
  assert.deepEqual(config.bundles.routes.beta.dependencies, ['critical', 'shared-core']);
  assert.deepEqual(config.routeBundles['/alpha'], ['critical', 'shared-core', 'alpha']);
  assert.deepEqual(config.routeBundles['/beta'], ['critical', 'shared-core', 'beta']);
});

test('rebalance merge preserves and merges route path metadata deterministically', () => {
  const generator = new BundleGenerator(import.meta.url, {
    components: [],
    routes: [],
    metrics: {
      totalComponents: 0,
      totalRoutes: 0,
      sharedPercentage: 0,
      totalSize: 0
    }
  });

  const bundles = {
    alpha: { path: '/alpha', components: [createComponent('Alpha')], size: 10, file: 'slice-bundle.alpha.js' },
    beta: { paths: ['/beta', '/beta-alt'], components: [createComponent('Beta')], size: 10, file: 'slice-bundle.beta.js' },
    gamma: { path: '/gamma', components: [createComponent('Gamma')], size: 10, file: 'slice-bundle.gamma.js' }
  };

  generator.rebalanceBundlesByBudget(bundles, { maxBundleSize: 99999, maxRequests: 2 });

  assert.equal(Object.keys(bundles).length, 2);
  assert.deepEqual(bundles.beta.paths, ['/beta', '/beta-alt', '/gamma']);
});
