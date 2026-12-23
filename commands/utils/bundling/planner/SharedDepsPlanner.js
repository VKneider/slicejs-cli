// commands/utils/bundling/planner/SharedDepsPlanner.js
import fs from 'fs-extra';
import path from 'path';
import {
  dedupeComponentsByName,
  mergeBundleDependencies,
  routeToFileName
} from '../shared/identifiers.js';
import {
  analyzeBareImports,
  analyzeDependencies
} from '../transform/ImportRewriter.js';
import { transformDependencyContent } from '../transform/ExportRewriter.js';
import { buildDependencyContents } from '../emit/BundleEmitter.js';

/**
 * Generates a deterministic bundle key for an isolated heavy external package
 * (e.g. `three` -> `vendor-three`, `@scope/pkg` -> `vendor-scope-pkg`).
 * @param {string} depName
 * @returns {string}
 */
export function isolatedVendorBundleKey(depName) {
  const slug = routeToFileName(String(depName || '').replace(/^@/, ''));
  return `vendor-${slug || 'pkg'}`;
}

/**
 * Collects every bare (node_modules) import reachable from an entry file,
 * following relative helper imports transitively. Returns a map of
 * packageName -> { needsDefault, needsNamespace, namedExports: Set<string> }.
 * @param {string} entryPath absolute path to the component's entry .js
 * @param {object} [options={}]
 * @returns {Promise<Map<string, { needsDefault: boolean, needsNamespace: boolean, namedExports: Set<string> }>>}
 */
export async function collectReachableBareImports(entryPath, options = {}) {
  const isExternalAllowed = options.isExternalAllowed || (() => true);
  const found = new Map();
  const visited = new Set();

  const mergeUsage = (name, imp) => {
    if (!found.has(name)) {
      found.set(name, { needsDefault: false, needsNamespace: false, namedExports: new Set() });
    }
    const entry = found.get(name);
    entry.needsDefault = entry.needsDefault || Boolean(imp.needsDefault);
    entry.needsNamespace = entry.needsNamespace || Boolean(imp.needsNamespace);
    for (const expName of imp.namedExports || []) {
      entry.namedExports.add(expName);
    }
  };

  const walk = async (filePath) => {
    if (visited.has(filePath)) return;
    visited.add(filePath);

    let code;
    try {
      code = await fs.readFile(filePath, 'utf-8');
    } catch {
      return;
    }

    for (const imp of analyzeBareImports(code, { isExternalAllowed })) {
      mergeUsage(imp.name, imp);
    }
    // Follow relative helper modules so packages imported only by a helper
    // are discovered too.
    for (const dep of analyzeDependencies(code, path.dirname(filePath), filePath)) {
      await walk(dep.path);
    }
  };

  await walk(entryPath);
  return found;
}

/**
 * Resolves and bundles every bare import used across the app's components with
 * esbuild, once per package, before bundle files are emitted. Usage
 * (`needsDefault`, `needsNamespace`, `namedExports`) is aggregated globally
 * so packages imported via named exports only can be tree-shaken safely.
 * @param {object} ctx
 */
export async function prepareExternalModules(ctx) {
  if (!ctx.isExternalDependenciesEnabled()) return;

  const usageByPkg = new Map();
  for (const comp of ctx.analysisData.components || []) {
    const fileBaseName = comp.fileName || comp.name;
    const jsPath = path.join(comp.path, `${fileBaseName}.js`);
    if (!await fs.pathExists(jsPath)) continue;
    const reachable = await collectReachableBareImports(jsPath, {
      isExternalAllowed: (name) => ctx.isExternalAllowed(name)
    });
    for (const [name, usage] of reachable) {
      if (!usageByPkg.has(name)) {
        usageByPkg.set(name, { needsDefault: false, needsNamespace: false, namedExports: new Set() });
      }
      const agg = usageByPkg.get(name);
      agg.needsDefault = agg.needsDefault || usage.needsDefault;
      agg.needsNamespace = agg.needsNamespace || usage.needsNamespace;
      for (const expName of usage.namedExports) {
        agg.namedExports.add(expName);
      }
    }
  }

  if (usageByPkg.size === 0) return;

  if (ctx.verbose) {
    console.log(`Resolving ${usageByPkg.size} external dependenc${usageByPkg.size === 1 ? 'y' : 'ies'} from node_modules...`);
  }

  for (const [name, usage] of usageByPkg) {
    try {
      const { expression, warnings } = await ctx.getExternalBundler().bundle(name, {
        needsDefault: usage.needsDefault,
        needsNamespace: usage.needsNamespace,
        namedExports: Array.from(usage.namedExports)
      });
      ctx.externalModulesByName.set(name, expression);
      warnings.forEach((w) => console.warn(`Warning: [external:${name}] ${w}`));
      if (ctx.verbose) console.log(`  ✔ ${name}`);
    } catch (error) {
      ctx.externalResolutionErrors.set(name, error.message);
      console.warn(`Warning: ${error.message}`);
      console.warn(`  Components importing "${name}" will fail at runtime unless it is provided another way (a file under src/public/).`);
    }
  }

  if (ctx.strictExternal && ctx.externalResolutionErrors.size > 0) {
    const names = Array.from(ctx.externalResolutionErrors.keys()).sort().join(', ');
    throw new Error(
      `${ctx.externalResolutionErrors.size} package(s) could not be resolved from node_modules: ${names}. `
      + 'Install them, remove the imports, or pass --no-strict-external if they are provided '
      + 'another way (a shim under src/public/).'
    );
  }
}

/**
 * Indexes all external/relative helper dependencies used by each route bundle
 * and the critical bundle.
 * @param {object} ctx
 * @returns {Promise<Record<string, Record<string, object>>>}
 */
export async function collectRouteExternalDependencyIndex(ctx) {
  const routeDependencyIndex = {};

  // The critical bundle participates in shared-dependency detection alongside
  // the route bundles: a package used by critical AND a route is extracted
  // once into vendor-shared instead of being inlined in both.
  const indexedBundles = [
    ...Object.entries(ctx.bundles.routes),
    ['critical', { components: ctx.bundles.critical.components || [] }]
  ];

  for (const [bundleKey, bundle] of indexedBundles) {
    routeDependencyIndex[bundleKey] = {};
    const uniqueComponents = dedupeComponentsByName(bundle.components || []);

    for (const comp of uniqueComponents) {
      const fileBaseName = comp.fileName || comp.name;
      const jsPath = path.join(comp.path, `${fileBaseName}.js`);
      if (!await fs.pathExists(jsPath)) continue;
      const jsContent = await fs.readFile(jsPath, 'utf-8');
      const dependencies = await buildDependencyContents(jsContent, comp.path, {
        srcPath: ctx.srcPath,
        isExternalEnabled: ctx.isExternalDependenciesEnabled(),
        isExternalAllowed: (name) => ctx.isExternalAllowed(name)
      });
      for (const [depName, depEntry] of Object.entries(dependencies || {})) {
        const isExternal = !!(depEntry && typeof depEntry === 'object' && depEntry.external);
        const content = isExternal
          ? (ctx.externalModulesByName.get(depName) || '')
          : (depEntry?.content || '');
        if (isExternal && !content) continue;

        if (!routeDependencyIndex[bundleKey][depName]) {
          routeDependencyIndex[bundleKey][depName] = {
            content,
            external: isExternal,
            moduleImports: isExternal ? [] : (depEntry?.moduleImports || [])
          };
        }
        if (!ctx.vendorShared.dependencyModules.has(depName)) {
          const moduleImports = isExternal ? [] : (depEntry?.moduleImports || []);
          ctx.vendorShared.dependencyModules.set(depName, {
            name: depName,
            content,
            external: isExternal,
            moduleImports
          });
        }
      }
    }
  }

  return routeDependencyIndex;
}

/**
 * Counts how many bundles use each dependency.
 * @param {Record<string, Record<string, object>>} [routeDependencyIndex={}]
 * @returns {Map<string, object>}
 */
export function indexExternalDependencyUsage(routeDependencyIndex = {}) {
  const usage = new Map();

  for (const [bundleKey, dependencies] of Object.entries(routeDependencyIndex || {})) {
    for (const [dependencyName, dependencyEntry] of Object.entries(dependencies || {})) {
      if (!usage.has(dependencyName)) {
        usage.set(dependencyName, {
          name: dependencyName,
          bundleKeys: new Set(),
          bundleCount: 0,
          content: dependencyEntry?.content || '',
          external: !!dependencyEntry?.external,
          moduleImports: dependencyEntry?.moduleImports || []
        });
      }
      const entry = usage.get(dependencyName);
      entry.bundleKeys.add(bundleKey);
      entry.bundleCount = entry.bundleKeys.size;
    }
  }

  return usage;
}

/**
 * Grows the shared set to the full dependency closure of everything in it.
 * Mutates `shared` in place, following moduleImports transitively and
 * tolerating cycles.
 * @param {object} ctx
 * @param {Set<string>} shared
 * @returns {Set<string>}
 */
export function expandSharedSetWithDependencyClosure(ctx, shared) {
  const pending = Array.from(shared);
  const visited = new Set(pending);

  while (pending.length > 0) {
    const dependencyName = pending.pop();
    const entry = ctx.vendorShared.dependencyModules.get(dependencyName)
      || ctx.vendorShared.dependencyUsage.get(dependencyName);

    for (const moduleImport of entry?.moduleImports || []) {
      const importedName = moduleImport?.depName;
      if (!importedName || visited.has(importedName)) continue;
      visited.add(importedName);

      const collected = ctx.vendorShared.dependencyModules.get(importedName);
      const emittable = collected?.external
        ? !!ctx.externalModulesByName.get(importedName)
        : !!collected?.content;
      if (!emittable) continue;

      shared.add(importedName);
      pending.push(importedName);
    }
  }

  return shared;
}

/**
 * Determines which dependencies qualify for extraction into `vendor-shared`,
 * then expands to their full transitive dependency closure.
 * @param {object} ctx
 * @param {Map<string, object>} [usageIndex]
 * @returns {Set<string>}
 */
export function computeSharedDependencySet(ctx, usageIndex = new Map()) {
  const shared = new Set();

  for (const [dependencyName, entry] of usageIndex.entries()) {
    if ((entry?.bundleCount || 0) < ctx.config.minVendorSharedUsage) continue;
    const measuredSize = entry?.external
      ? Buffer.byteLength(entry?.content || '', 'utf-8')
      : Buffer.byteLength(
          transformDependencyContent(entry?.content || '', '__sliceVendorSharedProbe', dependencyName, {
            srcPath: ctx.srcPath,
            silent: true
          }),
          'utf-8'
        );
    if (measuredSize < ctx.config.minVendorSharedTransformedSize) continue;
    shared.add(dependencyName);
  }

  expandSharedSetWithDependencyClosure(ctx, shared);

  return shared;
}

/**
 * Partitions heavy external packages (>= `minIsolatedVendorSize`) that are only
 * used by a strict subset of vendor-shared consumers into their own isolated
 * lazy vendor bundles (`vendor-<pkg>`), preventing e.g. a 730 KB `three` import
 * used by 2 routes from polluting the `vendor-shared` downloaded by 50+ routes.
 *
 * @param {Set<string>} sharedDependencySet
 * @param {Map<string, object>} usageIndex
 * @param {object} [options={}]
 * @returns {{ remainingShared: Set<string>, isolatedVendors: Map<string, object> }}
 */
export function partitionIsolatedVendors(sharedDependencySet, usageIndex, options = {}) {
  const minIsolatedSize = typeof options.minIsolatedVendorSize === 'number'
    ? options.minIsolatedVendorSize
    : 50 * 1024;
  const existingKeys = new Set(options.existingBundleKeys || []);
  const remainingShared = new Set(sharedDependencySet);
  const isolatedVendors = new Map();

  if (minIsolatedSize <= 0 || sharedDependencySet.size === 0) {
    return { remainingShared, isolatedVendors };
  }

  // Union of every bundle that consumes at least one shared dependency.
  const allSharedConsumers = new Set();
  for (const depName of sharedDependencySet) {
    const entry = usageIndex.get(depName);
    for (const bundleKey of entry?.bundleKeys || []) {
      allSharedConsumers.add(bundleKey);
    }
  }

  // Track which external packages are imported by a helper remaining in
  // vendor-shared; those MUST stay in vendor-shared so the helper's IIFE
  // resolves them during vendor-shared evaluation.
  const referencedByHelper = new Set();
  for (const depName of sharedDependencySet) {
    const entry = usageIndex.get(depName);
    if (entry?.external) continue;
    for (const imp of entry?.moduleImports || []) {
      if (imp?.depName) referencedByHelper.add(imp.depName);
    }
  }

  for (const depName of Array.from(sharedDependencySet).sort((a, b) => a.localeCompare(b))) {
    const entry = usageIndex.get(depName);
    if (!entry?.external) continue;
    if (referencedByHelper.has(depName)) continue;
    const size = Buffer.byteLength(entry.content || '', 'utf-8');
    if (size < minIsolatedSize) continue;
    // Only isolate when a strict subset of vendor-shared consumers use this package.
    const consumerKeys = entry.bundleKeys || new Set();
    if (consumerKeys.size === 0 || consumerKeys.size >= allSharedConsumers.size) continue;

    let baseKey = isolatedVendorBundleKey(depName);
    let key = baseKey;
    let suffix = 2;
    while (existingKeys.has(key) || isolatedVendors.has(key) || key === 'vendor-shared') {
      key = `${baseKey}-${suffix++}`;
    }

    remainingShared.delete(depName);
    isolatedVendors.set(key, {
      key,
      depName,
      file: `slice-bundle.${key}.js`,
      consumerKeys: new Set(consumerKeys),
      bundle: null
    });
  }

  return { remainingShared, isolatedVendors };
}

/**
 * Plans vendor-shared + isolated heavy vendor extraction across critical and
 * route bundles, wiring each consuming bundle's `dependencies`.
 * @param {object} ctx
 */
export async function prepareVendorSharedDependencies(ctx) {
  const routeDependencyIndex = await collectRouteExternalDependencyIndex(ctx);
  const usageIndex = indexExternalDependencyUsage(routeDependencyIndex);
  const candidateShared = computeSharedDependencySet(ctx, usageIndex);

  const { remainingShared, isolatedVendors } = partitionIsolatedVendors(candidateShared, usageIndex, {
    minIsolatedVendorSize: ctx.config.minIsolatedVendorSize,
    existingBundleKeys: Object.keys(ctx.bundles.routes || {})
  });

  ctx.vendorShared.dependencyUsage = usageIndex;
  ctx.vendorShared.sharedDependencySet = remainingShared;
  ctx.vendorShared.isolatedVendors = isolatedVendors;
  ctx.vendorShared.extractedDependencySet = new Set([
    ...remainingShared,
    ...Array.from(isolatedVendors.values()).map((v) => v.depName)
  ]);
  ctx.vendorShared.bundleKeysUsingSharedDependencies = new Set();
  ctx.vendorShared.criticalUsesShared = false;
  ctx.vendorShared.criticalVendorDependencies = new Set();

  if (ctx.vendorShared.extractedDependencySet.size === 0) {
    return;
  }

  for (const dependencyName of remainingShared) {
    const usageEntry = usageIndex.get(dependencyName);
    for (const bundleKey of usageEntry?.bundleKeys || []) {
      ctx.vendorShared.bundleKeysUsingSharedDependencies.add(bundleKey);
    }
  }

  if (ctx.vendorShared.bundleKeysUsingSharedDependencies.has('critical')) {
    ctx.vendorShared.criticalUsesShared = true;
    ctx.vendorShared.criticalVendorDependencies.add('vendor-shared');
  }

  for (const bundleKey of ctx.vendorShared.bundleKeysUsingSharedDependencies) {
    const bundle = ctx.bundles.routes[bundleKey];
    if (!bundle) continue;
    bundle.dependencies = mergeBundleDependencies(bundle.dependencies || [], ['vendor-shared']);
  }

  for (const [vendorKey, vendorEntry] of isolatedVendors.entries()) {
    for (const consumerKey of vendorEntry.consumerKeys) {
      if (consumerKey === 'critical') {
        ctx.vendorShared.criticalUsesShared = true;
        ctx.vendorShared.criticalVendorDependencies.add(vendorKey);
        continue;
      }
      const bundle = ctx.bundles.routes[consumerKey];
      if (!bundle) continue;
      bundle.dependencies = mergeBundleDependencies(bundle.dependencies || [], [vendorKey]);
    }
  }
}
