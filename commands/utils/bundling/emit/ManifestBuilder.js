// commands/utils/bundling/emit/ManifestBuilder.js
import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import {
  mergeBundleDependencies,
  resolveBuildTimestamp,
  routeToFileName
} from '../shared/identifiers.js';

/**
 * Computes deterministic integrity hash for bundle metadata.
 * @param {Array} components
 * @param {string} type
 * @param {string|null} routePath
 * @param {string} bundleKey
 * @param {string} fileName
 * @param {string} strategy
 * @returns {string}
 */
export function computeBundleIntegrity(components, type, routePath, bundleKey, fileName, strategy) {
  const metadata = {
    version: '2.0.0',
    type,
    route: routePath,
    bundleKey,
    file: fileName,
    generated: 'static',
    totalSize: components.reduce((sum, c) => sum + c.size, 0),
    componentCount: components.length,
    strategy
  };

  const payload = {
    metadata,
    components: components.reduce((acc, comp) => {
      acc[comp.name] = {
        name: comp.name,
        category: comp.category,
        categoryType: comp.categoryType,
        componentDependencies: Array.from(comp.dependencies)
      };
      return acc;
    }, {})
  };

  return `sha256:${crypto.createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')}`;
}

/**
 * Generates the bundle configuration manifest (`bundle.config.json` payload).
 * @param {object} ctx
 * @param {object|null} [frameworkBundle=null]
 * @returns {object}
 */
export function generateBundleConfig(ctx, frameworkBundle = null) {
  const metrics = ctx.analysisData.metrics || {};
  const config = {
    version: '2.0.0',
    format: ctx.format,
    loadingPolicy: ctx.loadingPolicy,
    strategy: ctx.config.strategy,
    minified: ctx.options.minify,
    obfuscated: ctx.options.obfuscate,
    production: true,
    generated: resolveBuildTimestamp(),

    stats: {
      totalComponents: metrics.totalComponents || 0,
      totalRoutes: metrics.totalRoutes || 0,
      sharedComponents: ctx.bundles.critical.components.length,
      sharedPercentage: metrics.sharedPercentage || 0,
      totalSize: metrics.totalSize || 0,
      criticalSize: ctx.bundles.critical.size
    },

    bundles: {
      framework: {
        file: 'slice-bundle.framework.js',
        size: 0,
        hash: null,
        integrity: null,
        components: []
      },
      // Only advertise `critical.file` when a critical bundle was actually emitted
      // (components.length > 0). Otherwise the manifest would point to a nonexistent
      // `slice-bundle.critical.js`, causing a 404 boot crash in production.
      critical: ctx.bundles.critical.components.length > 0
        ? {
            file: ctx.bundles.critical.file,
            size: ctx.bundles.critical.size,
            hash: ctx.bundles.critical.hash || null,
            integrity: ctx.bundles.critical.integrity || null,
            components: ctx.bundles.critical.components.map((c) => c.name),
            ...(Array.isArray(ctx.bundles.critical.esmChunks) && ctx.bundles.critical.esmChunks.length > 0
              ? { esmChunks: ctx.bundles.critical.esmChunks }
              : {})
          }
        : {
            file: null,
            size: 0,
            hash: null,
            integrity: null,
            components: []
          },
      ...(ctx.esmChunks instanceof Map && ctx.esmChunks.size > 0
        ? {
            chunks: Object.fromEntries(
              Array.from(ctx.esmChunks.entries())
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([fileName, info]) => [
                  fileName,
                  {
                    file: info.file,
                    size: info.size,
                    hash: info.hash,
                    integrity: info.integrity,
                    packages: info.packages || [],
                    importers: info.importers || []
                  }
                ])
            )
          }
        : {}),
      routes: {}
    },
    routeBundles: {},
    routeDependencyGraph: {}
  };

  const hasCriticalBundle = ctx.bundles.critical.components.length > 0;

  for (const [key, bundle] of Object.entries(ctx.bundles.routes)) {
    const routeIdentifier = Array.isArray(bundle.path || bundle.paths)
      ? key
      : (bundle.path || bundle.paths || key);
    const mergedDependencies = mergeBundleDependencies(bundle.dependencies || []);
    const dependencies = hasCriticalBundle
      ? mergedDependencies
      : mergedDependencies.filter((dep) => dep !== 'critical');

    config.bundles.routes[key] = {
      path: bundle.path || bundle.paths || key,
      file: bundle.file || `slice-bundle.${routeToFileName(routeIdentifier)}.js`,
      size: bundle.size,
      hash: bundle.hash || null,
      integrity: bundle.integrity || null,
      components: bundle.components.map((c) => c.name),
      dependencies,
      ...(Array.isArray(bundle.esmChunks) && bundle.esmChunks.length > 0
        ? { esmChunks: bundle.esmChunks }
        : {})
    };

    const paths = Array.isArray(config.bundles.routes[key].path)
      ? config.bundles.routes[key].path
      : [config.bundles.routes[key].path];

    for (const routePath of paths) {
      if (!config.routeBundles[routePath]) {
        config.routeBundles[routePath] = hasCriticalBundle ? ['critical'] : [];
      }
      for (const dependency of dependencies.filter((dep) => dep !== 'critical')) {
        if (!config.routeBundles[routePath].includes(dependency)) {
          config.routeBundles[routePath].push(dependency);
        }
      }
      if (!config.routeBundles[routePath].includes(key)) {
        config.routeBundles[routePath].push(key);
      }

      const graphEntry = config.routeDependencyGraph[routePath] || {
        bundles: [],
        edges: []
      };
      if (!graphEntry.bundles.includes(key)) {
        graphEntry.bundles.push(key);
        graphEntry.bundles.sort((a, b) => a.localeCompare(b));
      }

      const edgeKeys = new Set(graphEntry.edges.map((edge) => `${edge.from}->${edge.to}`));
      const nonCriticalDeps = dependencies.filter((dependency) => dependency !== 'critical');
      const orderedEdgeSources = hasCriticalBundle ? ['critical', ...nonCriticalDeps] : nonCriticalDeps;
      for (const source of orderedEdgeSources) {
        const edgeKey = `${source}->${key}`;
        if (!edgeKeys.has(edgeKey)) {
          graphEntry.edges.push({ from: source, to: key });
          edgeKeys.add(edgeKey);
        }
      }

      config.routeDependencyGraph[routePath] = graphEntry;
    }
  }

  if (frameworkBundle) {
    config.bundles.framework = {
      file: frameworkBundle.file,
      size: frameworkBundle.size,
      hash: frameworkBundle.hash,
      integrity: frameworkBundle.integrity,
      components: frameworkBundle.components || []
    };
  }

  return config;
}

/**
 * Checks that the generated config is self-consistent: every bundle key
 * referenced (in `routeBundles` or a bundle's `dependencies`) is actually
 * emitted, and no emitted route bundle is orphaned (referenced by nothing).
 * @param {object} config
 * @returns {{ dangling: string[], orphans: string[] }}
 */
export function collectBundleReferentialIssues(config) {
  const valid = new Set(['critical', 'framework']);
  if (config?.bundles?.vendorShared) valid.add('vendor-shared');
  for (const key of Object.keys(config?.bundles?.routes || {})) valid.add(key);

  const dangling = new Set();
  const referenced = new Set();
  const note = (key) => {
    if (!key) return;
    if (key !== 'critical') referenced.add(key);
    if (!valid.has(key)) dangling.add(key);
  };

  for (const list of Object.values(config?.routeBundles || {})) {
    for (const key of list || []) note(key);
  }
  for (const entry of Object.values(config?.bundles?.routes || {})) {
    for (const dep of entry?.dependencies || []) note(dep);
  }
  for (const dep of config?.bundles?.critical?.dependencies || []) note(dep);

  const orphans = Object.keys(config?.bundles?.routes || {}).filter((key) => !referenced.has(key));
  return { dangling: [...dangling].sort(), orphans: orphans.sort() };
}

/**
 * Generates the JavaScript module wrapper for direct `bundle.config.js` import.
 * @param {object} config
 * @returns {string}
 */
export function generateBundleConfigJS(config) {
  return `/**
 * Slice.js Bundle Configuration
 * Generated: ${resolveBuildTimestamp()}
 * Strategy: ${config.strategy}
 */

// Direct bundle configuration (no fetch required)
export const SLICE_BUNDLE_CONFIG = ${JSON.stringify(config, null, 2)};

// Auto-initialization if slice is available
if (typeof window !== 'undefined' && window.slice && window.slice.controller) {
  window.slice.controller.bundleConfig = SLICE_BUNDLE_CONFIG;

  // Load critical bundle automatically
  if (SLICE_BUNDLE_CONFIG.bundles.critical && SLICE_BUNDLE_CONFIG.bundles.critical.file && !window.slice.controller.criticalBundleLoaded) {
    (async () => {
      const bundlePath = "/bundles/" + SLICE_BUNDLE_CONFIG.bundles.critical.file;
      const integrity = SLICE_BUNDLE_CONFIG.bundles.critical.integrity;

      if (typeof window.slice.controller.verifyBundleIntegrity === 'function') {
        const ok = await window.slice.controller.verifyBundleIntegrity(bundlePath, integrity);
        if (!ok) {
          console.warn('Failed to load critical bundle: integrity check failed');
          return;
        }
      }

      // Load by the config's filename (which carries the content hash under
      // --hash-filenames) rather than a hardcoded name.
      import(bundlePath).catch(err =>
        console.warn('Failed to load critical bundle:', err)
      );
      window.slice.controller.criticalBundleLoaded = true;
    })();
  }
}
`;
}

/**
 * Saves both `bundle.config.json` and `bundle.config.js`.
 * @param {string} bundlesPath
 * @param {object} config
 * @param {object} [options={}]
 */
export async function saveBundleConfig(bundlesPath, config, options = {}) {
  await fs.ensureDir(bundlesPath);

  const configPath = path.join(bundlesPath, 'bundle.config.json');
  await fs.writeJson(configPath, config, { spaces: 2 });

  const jsConfigPath = path.join(bundlesPath, 'bundle.config.js');
  const jsConfig = generateBundleConfigJS(config);
  await fs.writeFile(jsConfigPath, jsConfig, 'utf-8');

  if (options.verbose) console.log(`✔ Configuration saved to ${configPath}`);
  if (options.verbose) console.log(`✔ JavaScript config generated: ${jsConfigPath}`);
}
