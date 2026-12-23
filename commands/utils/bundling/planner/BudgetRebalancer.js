// commands/utils/bundling/planner/BudgetRebalancer.js
import {
  dedupeComponentsByName,
  getBundlePaths,
  mergeBundleDependencies,
  routeToFileName,
  setBundlePaths
} from '../shared/identifiers.js';

/**
 * Size a component contributes to a bundle. Uses the bundled-code size
 * (js+html+css) so a sidecar asset in the component folder can't inflate the
 * budget; falls back to the folder size for synthetic components (tests).
 * @param {object} component
 * @returns {number}
 */
export function budgetSizeOf(component) {
  if (!component) return 0;
  return typeof component.codeSize === 'number' ? component.codeSize : (component.size || 0);
}

/**
 * @param {Array<object>} [components=[]]
 * @returns {number}
 */
export function componentsBudgetSize(components = []) {
  return components.reduce((sum, component) => sum + budgetSizeOf(component), 0);
}

/**
 * Rebalances route bundles to stay within `maxBundleSize` (splitting oversized
 * unpinned bundles into `--p1`, `--p2`, ...) and `maxRequests` (merging the
 * smallest unpinned pairs deterministically).
 *
 * Bundles listed in `pinnedKeys` (e.g. `shared-core`) are never split or merged
 * here so callers that depend on exact pinned keys keep referential integrity.
 *
 * @param {Record<string, object>} bundles
 * @param {object} [limits={}]
 * @param {number} [limits.maxBundleSize=122880]
 * @param {number} [limits.maxRequests=12]
 * @param {Set<string>|string[]} [limits.pinnedKeys]
 * @returns {Record<string, object>}
 */
export function rebalanceBundlesByBudget(bundles, limits = {}) {
  const maxBundleSize = limits.maxBundleSize || 120 * 1024;
  const maxRequests = limits.maxRequests || 12;
  // Bundles other bundles reference by key (e.g. `shared-core`) must NOT be
  // split or merged here: splitting orphans the `--pN` parts unless every
  // referrer is rewritten; merging would delete the key entirely. They pass
  // through untouched (only their size is recomputed on the code metric).
  const pinnedKeys = limits.pinnedKeys instanceof Set
    ? limits.pinnedKeys
    : new Set(limits.pinnedKeys || []);
  const orderedEntries = Object.entries(bundles)
    .sort(([a], [b]) => a.localeCompare(b));
  const rebalanced = {};
  const pinned = {};

  for (const [key, bundle] of orderedEntries) {
    const sortedComponents = dedupeComponentsByName(bundle.components || []);
    const totalSize = componentsBudgetSize(sortedComponents);

    if (pinnedKeys.has(key)) {
      pinned[key] = {
        ...bundle,
        components: sortedComponents,
        size: totalSize,
        file: `slice-bundle.${routeToFileName(key)}.js`
      };
      continue;
    }

    if (totalSize <= maxBundleSize || sortedComponents.length <= 1) {
      rebalanced[key] = {
        ...bundle,
        components: sortedComponents,
        size: totalSize,
        file: `slice-bundle.${routeToFileName(key)}.js`
      };
      continue;
    }

    let partIndex = 1;
    let currentChunk = [];
    let currentSize = 0;

    for (const component of sortedComponents) {
      const nextSize = currentSize + budgetSizeOf(component);
      const shouldFlush = currentChunk.length > 0 && nextSize > maxBundleSize;

      if (shouldFlush) {
        const partKey = `${key}--p${partIndex}`;
        rebalanced[partKey] = {
          ...bundle,
          components: currentChunk,
          size: currentSize,
          file: `slice-bundle.${routeToFileName(partKey)}.js`
        };
        partIndex += 1;
        currentChunk = [];
        currentSize = 0;
      }

      currentChunk.push(component);
      currentSize += budgetSizeOf(component);
    }

    if (currentChunk.length > 0) {
      const partKey = `${key}--p${partIndex}`;
      rebalanced[partKey] = {
        ...bundle,
        components: currentChunk,
        size: currentSize,
        file: `slice-bundle.${routeToFileName(partKey)}.js`
      };
    }
  }

  // Merge only among non-pinned bundles, but count pinned ones toward the
  // request budget. Always merge the two SMALLEST bundles (deterministic
  // tie-break by key) instead of repeatedly folding into the last key, which
  // previously snowballed dozens of routes into a single mega-bundle.
  const pinnedCount = Object.keys(pinned).length;
  const keys = Object.keys(rebalanced).sort((a, b) => a.localeCompare(b));
  while (keys.length + pinnedCount > maxRequests && keys.length > 1) {
    keys.sort((a, b) => {
      const sizeDiff = (rebalanced[a]?.size || 0) - (rebalanced[b]?.size || 0);
      // Break equal-size ties from the lexicographic tail so equal-size merges
      // stay backward-compatible (e.g. gamma merges into beta) while uneven
      // bundles always merge the two smallest chunks.
      return sizeDiff !== 0 ? sizeDiff : b.localeCompare(a);
    });
    const firstKey = keys[0];
    const secondKey = keys[1];
    if (!firstKey || !secondKey) break;
    const [targetKey, dropKey] = firstKey.localeCompare(secondKey) <= 0
      ? [firstKey, secondKey]
      : [secondKey, firstKey];

    const mergedComponents = dedupeComponentsByName([
      ...(rebalanced[targetKey].components || []),
      ...(rebalanced[dropKey].components || [])
    ]);
    const mergedPaths = [
      ...getBundlePaths(rebalanced[targetKey]),
      ...getBundlePaths(rebalanced[dropKey])
    ];
    const mergedDependencies = mergeBundleDependencies(
      rebalanced[targetKey].dependencies || [],
      rebalanced[dropKey].dependencies || []
    );

    rebalanced[targetKey].components = mergedComponents;
    rebalanced[targetKey].size = componentsBudgetSize(mergedComponents);
    rebalanced[targetKey].dependencies = mergedDependencies;
    setBundlePaths(rebalanced[targetKey], mergedPaths);
    delete rebalanced[dropKey];
    keys.splice(keys.indexOf(dropKey), 1);
  }

  Object.keys(bundles).forEach((key) => delete bundles[key]);
  for (const [key, bundle] of Object.entries({ ...pinned, ...rebalanced }).sort(([a], [b]) => a.localeCompare(b))) {
    bundles[key] = bundle;
  }

  return bundles;
}

/**
 * Splits an oversized `shared-core` bundle into size-bounded parts
 * (`shared-core--p1`, `shared-core--p2`, ...) and rewrites every referrer
 * bundle's `dependencies` list so every reference stays valid (0 dangling,
 * 0 orphan bundles).
 *
 * Kept separate from `rebalanceBundlesByBudget` so pinning `shared-core` in
 * `rebalanceBundlesByBudget` remains strictly non-mutating.
 *
 * @param {Record<string, object>} bundles
 * @param {object} [options={}]
 * @param {number} [options.maxBundleSize=245760]
 * @param {string} [options.sharedKey='shared-core']
 * @returns {Record<string, object>}
 */
export function splitOversizedSharedCore(bundles, options = {}) {
  const sharedKey = options.sharedKey || 'shared-core';
  const maxBundleSize = options.maxBundleSize || 450 * 1024;
  if (!bundles || !bundles[sharedKey] || maxBundleSize <= 0) {
    return bundles;
  }

  const sharedBundle = bundles[sharedKey];
  const sortedComponents = dedupeComponentsByName(sharedBundle.components || []);
  const totalSize = componentsBudgetSize(sortedComponents);

  if (totalSize <= maxBundleSize || sortedComponents.length <= 1) {
    return bundles;
  }

  const parts = [];
  let currentChunk = [];
  let currentSize = 0;

  for (const component of sortedComponents) {
    const compSize = budgetSizeOf(component);
    if (currentChunk.length > 0 && currentSize + compSize > maxBundleSize) {
      parts.push({ components: currentChunk, size: currentSize });
      currentChunk = [];
      currentSize = 0;
    }
    currentChunk.push(component);
    currentSize += compSize;
  }

  if (currentChunk.length > 0) {
    parts.push({ components: currentChunk, size: currentSize });
  }

  if (parts.length <= 1) {
    return bundles;
  }

  delete bundles[sharedKey];
  const partKeys = [];

  parts.forEach((part, index) => {
    const partKey = `${sharedKey}--p${index + 1}`;
    partKeys.push(partKey);
    bundles[partKey] = {
      ...sharedBundle,
      components: part.components,
      size: part.size,
      file: `slice-bundle.${routeToFileName(partKey)}.js`
    };
  });

  // Rewrite every bundle referencing `shared-core` to depend on all emitted
  // `shared-core--pN` chunks so Controller loads all of them and config
  // referential integrity stays clean.
  for (const [key, bundle] of Object.entries(bundles)) {
    if (partKeys.includes(key)) continue;
    const deps = Array.isArray(bundle.dependencies) ? bundle.dependencies : [];
    if (!deps.includes(sharedKey)) continue;
    const withoutShared = deps.filter((dep) => dep !== sharedKey);
    bundle.dependencies = mergeBundleDependencies(withoutShared, partKeys);
  }

  const ordered = Object.entries(bundles).sort(([a], [b]) => a.localeCompare(b));
  Object.keys(bundles).forEach((key) => delete bundles[key]);
  for (const [key, bundle] of ordered) {
    bundles[key] = bundle;
  }

  return bundles;
}
