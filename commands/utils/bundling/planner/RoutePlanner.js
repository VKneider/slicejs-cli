// commands/utils/bundling/planner/RoutePlanner.js
import {
  dedupeComponentsByName,
  mergeBundleDependencies,
  routeToFileName,
  sortComponentsByName
} from '../shared/identifiers.js';
import {
  getComponentDependencies,
  getRouteComponents,
  getRouteComponentsForPath
} from '../shared/graphUtils.js';
import {
  budgetSizeOf,
  componentsBudgetSize,
  rebalanceBundlesByBudget,
  splitOversizedSharedCore
} from './BudgetRebalancer.js';

/**
 * Determines the optimal bundling strategy based on component count and sharing.
 * @param {object} ctx
 * @returns {string}
 */
export function determineStrategy(ctx) {
  const { metrics } = ctx.analysisData;
  const { totalComponents, sharedPercentage } = metrics;

  if (totalComponents < 20 || sharedPercentage > 60) {
    ctx.config.strategy = 'global';
    if (ctx.verbose) console.log('Strategy: global bundle (small project or highly shared)');
  } else if (totalComponents < 100) {
    ctx.config.strategy = 'hybrid';
    if (ctx.verbose) console.log('Strategy: hybrid (critical + grouped routes)');
  } else {
    ctx.config.strategy = 'per-route';
    if (ctx.verbose) console.log('Strategy: per route (large project)');
  }

  return ctx.config.strategy;
}

/**
 * @param {object} component
 * @param {string} loadingPolicy
 * @returns {boolean}
 */
export function isComponentAllowedByLoadingPolicy(component, loadingPolicy) {
  if (!component) return false;
  if (loadingPolicy === 'disabled' && component.name === 'Loading') {
    return false;
  }
  return true;
}

/**
 * Identifies critical components for the initial bundle.
 * @param {object} ctx
 */
export function identifyCriticalComponents(ctx) {
  const { components } = ctx.analysisData;
  const allow = (comp) => isComponentAllowedByLoadingPolicy(comp, ctx.loadingPolicy);

  const candidates = components
    .filter((comp) => {
      if (!allow(comp)) return false;
      const isShared = comp.routes.size >= ctx.config.minSharedUsage;
      const isStructural = comp.categoryType === 'Structural' ||
                          ['Navbar', 'Footer', 'Layout'].includes(comp.name);
      const isSmallAndUseful = comp.size < 2000 && comp.routes.size >= 3;

      return isShared || isStructural || isSmallAndUseful;
    })
    .sort((a, b) => {
      const priorityA = (a.routes.size * 10) - (a.size / 1000);
      const priorityB = (b.routes.size * 10) - (b.size / 1000);
      return priorityB - priorityA;
    });

  const loadingComponent = components.find((comp) => comp.name === 'Loading' && allow(comp));
  if (ctx.loadingPolicy === 'enabled' && loadingComponent && !candidates.includes(loadingComponent)) {
    candidates.unshift(loadingComponent);
  }

  for (const comp of candidates) {
    const dependencies = getComponentDependencies(components, comp);
    const totalSize = budgetSizeOf(comp) + dependencies.reduce((sum, dep) => sum + budgetSizeOf(dep), 0);
    const totalCount = 1 + dependencies.length;

    const wouldExceedSize = ctx.bundles.critical.size + totalSize > ctx.config.maxCriticalSize;
    const wouldExceedCount = ctx.bundles.critical.components.length + totalCount > ctx.config.maxCriticalComponents;

    if ((wouldExceedSize || wouldExceedCount) && comp.name !== 'Loading') continue;

    if (!ctx.bundles.critical.components.find((c) => c.name === comp.name)) {
      ctx.bundles.critical.components.push(comp);
      ctx.bundles.critical.size += budgetSizeOf(comp);
    }

    for (const dep of dependencies) {
      if (!ctx.bundles.critical.components.find((c) => c.name === dep.name)) {
        ctx.bundles.critical.components.push(dep);
        ctx.bundles.critical.size += budgetSizeOf(dep);
      }
    }
  }

  if (ctx.loadingPolicy === 'disabled') {
    ctx.bundles.critical.components = ctx.bundles.critical.components.filter((comp) => comp.name !== 'Loading');
    ctx.bundles.critical.size = componentsBudgetSize(ctx.bundles.critical.components);
  }

  if (ctx.verbose) {
    console.log(`✔ Critical bundle: ${ctx.bundles.critical.components.length} components, ${(ctx.bundles.critical.size / 1024).toFixed(1)} KB`);
  }
}

/**
 * Ensures every MultiRoute target reachable from any route ends up in a
 * bundle even if its sub-path was not explicitly duplicated in `routes.js`.
 * @param {object} ctx
 * @param {Set<string>} criticalNames
 */
export function ensureUnassignedMultiRouteTargets(ctx, criticalNames) {
  const assigned = new Set(criticalNames);
  for (const bundle of Object.values(ctx.bundles.routes)) {
    for (const comp of bundle.components || []) {
      if (comp?.name) assigned.add(comp.name);
    }
  }

  const allComponents = ctx.analysisData.components || [];
  const allTargets = [];
  for (const comp of allComponents) {
    for (const target of comp.multiRouteTargets || []) {
      if (target?.component) allTargets.push(target);
    }
  }

  for (const target of allTargets) {
    if (assigned.has(target.component)) continue;
    const routeComponents = getRouteComponentsForPath(allComponents, target.component, target.path || null);
    const uniqueComponents = routeComponents.filter(
      (comp) => !criticalNames.has(comp.name) && isComponentAllowedByLoadingPolicy(comp, ctx.loadingPolicy)
    );
    if (uniqueComponents.length === 0) continue;

    const targetPath = target.path || `/__multiroute/${target.component}`;
    const routeKey = routeToFileName(targetPath);
    if (!ctx.bundles.routes[routeKey]) {
      const sorted = sortComponentsByName(uniqueComponents);
      ctx.bundles.routes[routeKey] = {
        path: targetPath,
        components: sorted,
        size: sorted.reduce((sum, c) => sum + c.size, 0),
        file: `slice-bundle.${routeKey}.js`
      };
    } else {
      const merged = dedupeComponentsByName([
        ...(ctx.bundles.routes[routeKey].components || []),
        ...uniqueComponents
      ]);
      ctx.bundles.routes[routeKey].components = merged;
      ctx.bundles.routes[routeKey].size = merged.reduce((sum, c) => sum + c.size, 0);
    }
    for (const comp of uniqueComponents) assigned.add(comp.name);
  }
}

function allocateRouteBundleKey(routesMap, routePath) {
  const baseKey = routeToFileName(routePath) || 'route';
  if (!routesMap[baseKey]) return baseKey;
  let suffix = 2;
  while (routesMap[`${baseKey}-${suffix}`]) suffix += 1;
  return `${baseKey}-${suffix}`;
}

/**
 * Assigns components to per-route bundles.
 * @param {object} ctx
 * @param {Set<string>} criticalNames
 */
export function assignPerRouteBundles(ctx, criticalNames) {
  const allComponents = ctx.analysisData.components || [];

  for (const route of ctx.analysisData.routes) {
    const routePath = route.path;
    // Follow MultiRoute targets matching this concrete path only, so sibling
    // views inside an App Shell stay in their own lazy route bundles.
    const routeComponents = getRouteComponentsForPath(
      allComponents,
      route.component,
      routePath,
      route.parentComponent || null
    );

    const uniqueComponents = dedupeComponentsByName(routeComponents).filter((comp) =>
      !criticalNames.has(comp.name) && isComponentAllowedByLoadingPolicy(comp, ctx.loadingPolicy)
    );

    if (uniqueComponents.length === 0) continue;

    // Prevent collisions when two distinct routes normalize to the same slug
    // (e.g. `/` and `/home` both map to `home`, or `/a/b` and `/a-b`).
    const routeKey = allocateRouteBundleKey(ctx.bundles.routes, routePath);
    const totalSize = uniqueComponents.reduce((sum, c) => sum + c.size, 0);

    ctx.bundles.routes[routeKey] = {
      path: routePath,
      components: sortComponentsByName(uniqueComponents),
      size: totalSize,
      file: `slice-bundle.${routeKey}.js`
    };

    if (ctx.verbose) console.log(`✔ Bundle ${routeKey}: ${uniqueComponents.length} components, ${(totalSize / 1024).toFixed(1)} KB`);
  }
}

/**
 * Categorizes a route path for grouping, considering MultiRoute context.
 * @param {object} analysisData
 * @param {string} routePath
 * @returns {string}
 */
export function categorizeRoute(analysisData, routePath) {
  if (analysisData?.routeGroups) {
    for (const [groupKey, groupData] of analysisData.routeGroups) {
      if (groupData.type === 'multiroute' && groupData.routes.includes(routePath)) {
        return groupKey;
      }
    }
  }

  const normalized = routePath.toLowerCase();

  if (normalized === '/' || normalized === '/home') return 'home';
  if (normalized.includes('docum') || normalized.includes('documentation')) return 'documentation';
  if (normalized.includes('component') || normalized.includes('visual') || normalized.includes('card') ||
      normalized.includes('button') || normalized.includes('input') || normalized.includes('switch') ||
      normalized.includes('checkbox') || normalized.includes('select') || normalized.includes('details') ||
      normalized.includes('grid') || normalized.includes('loading') || normalized.includes('layout') ||
      normalized.includes('navbar') || normalized.includes('treeview') || normalized.includes('multiroute')) return 'components';
  if (normalized.includes('theme') || normalized.includes('slice') || normalized.includes('config')) return 'configuration';
  if (normalized.includes('routing') || normalized.includes('guard')) return 'routing';
  if (normalized.includes('service') || normalized.includes('command')) return 'services';
  if (normalized.includes('structural') || normalized.includes('lifecycle') || normalized.includes('static') ||
      normalized.includes('build')) return 'advanced';
  if (normalized.includes('playground') || normalized.includes('creator')) return 'tools';
  if (normalized.includes('about') || normalized.includes('404')) return 'misc';

  return 'general';
}

/**
 * Assigns components to hybrid bundles (grouped by category, splitting
 * pathed MultiRoute App Shells per sub-path).
 * @param {object} ctx
 * @param {Set<string>} criticalNames
 */
export function assignHybridBundles(ctx, criticalNames) {
  const routeGroups = new Map();
  const allComponents = ctx.analysisData.components || [];

  // First, handle MultiRoute groups. When the shell component declares static
  // MultiRoute path→component targets (App Shell pattern), emit one route
  // bundle per sub-path so shared shell/UI goes into `shared-core` while each
  // view stays lazy. Otherwise fall back to the grouped multiroute bundle.
  if (ctx.analysisData.routeGroups) {
    for (const [groupKey, groupData] of ctx.analysisData.routeGroups) {
      if (groupData.type === 'multiroute') {
        const mainComponent = allComponents.find((c) => c.name === groupData.component);
        const hasPathTargets = Boolean(
          mainComponent &&
          Array.isArray(mainComponent.multiRouteTargets) &&
          mainComponent.multiRouteTargets.some((t) => Boolean(t?.path))
        );

        if (hasPathTargets && Array.isArray(groupData.routes) && groupData.routes.length > 0) {
          for (const routePath of groupData.routes) {
            const routeComponents = getRouteComponentsForPath(allComponents, mainComponent.name, routePath);
            const uniqueComponents = dedupeComponentsByName(routeComponents).filter((comp) =>
              !criticalNames.has(comp.name) && isComponentAllowedByLoadingPolicy(comp, ctx.loadingPolicy)
            );
            if (uniqueComponents.length === 0) continue;

            const routeKey = allocateRouteBundleKey(ctx.bundles.routes, routePath);
            const totalSize = uniqueComponents.reduce((sum, c) => sum + c.size, 0);
            ctx.bundles.routes[routeKey] = {
              path: routePath,
              components: sortComponentsByName(uniqueComponents),
              size: totalSize,
              file: `slice-bundle.${routeKey}.js`
            };
            if (ctx.verbose) console.log(`✔ Bundle ${routeKey}: ${uniqueComponents.length} components, ${(totalSize / 1024).toFixed(1)} KB (MultiRoute ${routePath})`);
          }
          continue;
        }

        // Fallback: group all MultiRoute paths when no per-path targets exist
        const collected = new Set();
        if (mainComponent) {
          for (const comp of getRouteComponentsForPath(allComponents, mainComponent.name, null)) {
            collected.add(comp);
          }
        }

        const uniqueComponents = dedupeComponentsByName(Array.from(collected)).filter((comp) =>
          !criticalNames.has(comp.name) && isComponentAllowedByLoadingPolicy(comp, ctx.loadingPolicy)
        );

        if (uniqueComponents.length > 0) {
          const totalSize = uniqueComponents.reduce((sum, c) => sum + c.size, 0);

          ctx.bundles.routes[groupKey] = {
            paths: groupData.routes,
            components: sortComponentsByName(uniqueComponents),
            size: totalSize,
            file: `slice-bundle.${routeToFileName(groupKey)}.js`
          };

          if (ctx.verbose) console.log(`✔ Bundle ${groupKey}: ${uniqueComponents.length} components, ${(totalSize / 1024).toFixed(1)} KB (${groupData.routes.length} routes)`);
        }
      }
    }
  }

  // Group remaining routes by category (skip those already handled by MultiRoute)
  for (const route of ctx.analysisData.routes) {
    const isHandledByMultiRoute = ctx.analysisData.routeGroups &&
      Array.from(ctx.analysisData.routeGroups.values()).some((group) =>
        group.type === 'multiroute' && group.routes.includes(route.path)
      );

    if (!isHandledByMultiRoute) {
      const category = categorizeRoute(ctx.analysisData, route.path);
      if (!routeGroups.has(category)) {
        routeGroups.set(category, []);
      }
      routeGroups.get(category).push(route);
    }
  }

  // Create bundles for each group
  for (const [category, routes] of routeGroups) {
    const collected = new Set();

    for (const route of routes) {
      const routeComponents = getRouteComponents(allComponents, route.component);
      for (const comp of routeComponents) {
        collected.add(comp);
        const dependencies = getComponentDependencies(allComponents, comp);
        for (const dep of dependencies) {
          collected.add(dep);
        }
      }
    }

    const uniqueComponents = Array.from(collected).filter((comp) =>
      !criticalNames.has(comp.name) && isComponentAllowedByLoadingPolicy(comp, ctx.loadingPolicy)
    );

    if (uniqueComponents.length === 0) continue;

    const totalSize = uniqueComponents.reduce((sum, c) => sum + c.size, 0);
    const routePaths = routes.map((r) => r.path);

    ctx.bundles.routes[category] = {
      paths: routePaths,
      components: sortComponentsByName(uniqueComponents),
      size: totalSize,
      file: `slice-bundle.${routeToFileName(category)}.js`
    };

    if (ctx.verbose) console.log(`✔ Bundle ${category}: ${uniqueComponents.length} components, ${(totalSize / 1024).toFixed(1)} KB (${routes.length} routes)`);
  }
}

/**
 * Extracts components used across >= `minSharedUsage` route bundles into
 * `shared-core` (for high-coverage or small components) and targeted lazy
 * `shared-<name>` chunks (for heavy components with low route coverage, so
 * unrelated routes don't download them).
 * @param {object} ctx
 * @param {Set<string>} criticalNames
 */
export function extractSharedComponents(ctx, criticalNames) {
  const routeEntries = Object.entries(ctx.bundles.routes);
  const totalRouteBundles = routeEntries.length;
  const usage = new Map();

  for (const [routeKey, bundle] of routeEntries) {
    const seenInBundle = new Set();
    for (const component of dedupeComponentsByName(bundle.components || [])) {
      if (criticalNames.has(component.name)) continue;
      if (!isComponentAllowedByLoadingPolicy(component, ctx.loadingPolicy)) continue;
      if (seenInBundle.has(component.name)) continue;
      seenInBundle.add(component.name);
      if (!usage.has(component.name)) {
        usage.set(component.name, { component, count: 0, routeKeys: new Set() });
      }
      const entry = usage.get(component.name);
      entry.count += 1;
      entry.routeKeys.add(routeKey);
    }
  }

  const sharedEntries = Array.from(usage.values())
    .filter((entry) => entry.count >= ctx.config.minSharedUsage);

  if (sharedEntries.length === 0) {
    return;
  }

  const coverageThreshold = typeof ctx.config.sharedCoreCoverageThreshold === 'number'
    ? ctx.config.sharedCoreCoverageThreshold
    : 0.5;
  const minTargetedSize = typeof ctx.config.minTargetedSharedSize === 'number'
    ? ctx.config.minTargetedSharedSize
    : 25 * 1024;

  const coreComponents = [];
  // Group heavy low-coverage components that share the exact same set of
  // consuming routes into a single targeted shared chunk.
  const targetedGroups = new Map();

  for (const entry of sharedEntries) {
    const coverage = totalRouteBundles > 0 ? entry.count / totalRouteBundles : 1;
    const isHeavy = budgetSizeOf(entry.component) >= minTargetedSize;
    const shouldTarget = totalRouteBundles >= 4 && isHeavy && coverage < coverageThreshold;

    if (shouldTarget) {
      const signature = Array.from(entry.routeKeys).sort((a, b) => a.localeCompare(b)).join('|');
      if (!targetedGroups.has(signature)) {
        targetedGroups.set(signature, { routeKeys: new Set(entry.routeKeys), components: [] });
      }
      targetedGroups.get(signature).components.push(entry.component);
    } else {
      coreComponents.push(entry.component);
    }
  }

  const sharedChunks = [];
  const usedKeys = new Set(Object.keys(ctx.bundles.routes));

  if (coreComponents.length > 0) {
    usedKeys.add('shared-core');
    sharedChunks.push({
      key: 'shared-core',
      components: sortComponentsByName(coreComponents),
      componentNames: new Set(coreComponents.map((c) => c.name))
    });
  }

  const sortedTargeted = Array.from(targetedGroups.values())
    .map((group) => ({ ...group, components: sortComponentsByName(group.components) }))
    .sort((a, b) => a.components[0].name.localeCompare(b.components[0].name));

  for (const group of sortedTargeted) {
    const firstSlug = routeToFileName(group.components[0].name) || 'chunk';
    const baseKey = group.components.length === 1
      ? `shared-${firstSlug}`
      : `shared-${firstSlug}-group`;
    let key = baseKey;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${baseKey}-${suffix++}`;
    }
    usedKeys.add(key);
    sharedChunks.push({
      key,
      components: group.components,
      componentNames: new Set(group.components.map((c) => c.name))
    });
  }

  const allSharedNames = new Set();
  for (const chunk of sharedChunks) {
    for (const name of chunk.componentNames) allSharedNames.add(name);
  }
  const createdSharedKeys = new Set(sharedChunks.map((c) => c.key));

  for (const [routeKey, bundle] of Object.entries(ctx.bundles.routes)) {
    if (createdSharedKeys.has(routeKey)) continue;
    const original = dedupeComponentsByName(bundle.components || []);
    const addedSharedKeys = [];
    for (const chunk of sharedChunks) {
      if (original.some((comp) => chunk.componentNames.has(comp.name))) {
        addedSharedKeys.push(chunk.key);
      }
    }
    const filtered = original.filter((component) => !allSharedNames.has(component.name));
    bundle.components = sortComponentsByName(filtered);
    bundle.size = bundle.components.reduce((sum, component) => sum + component.size, 0);
    if (addedSharedKeys.length > 0) {
      bundle.dependencies = mergeBundleDependencies(bundle.dependencies || [], addedSharedKeys);
    }
  }

  for (const chunk of sharedChunks) {
    ctx.bundles.routes[chunk.key] = {
      paths: [],
      components: chunk.components,
      size: chunk.components.reduce((sum, component) => sum + component.size, 0),
      file: `slice-bundle.${routeToFileName(chunk.key)}.js`
    };
  }

  for (const [key, bundle] of Object.entries(ctx.bundles.routes)) {
    if (createdSharedKeys.has(key)) continue;
    if ((bundle.components || []).length === 0) {
      delete ctx.bundles.routes[key];
    }
  }

  // Prune any shared chunk left without referrers after empty route cleanup.
  for (const sharedKey of createdSharedKeys) {
    const isReferenced = Object.entries(ctx.bundles.routes).some(
      ([k, b]) => !createdSharedKeys.has(k) && Array.isArray(b.dependencies) && b.dependencies.includes(sharedKey)
    );
    if (!isReferenced) {
      delete ctx.bundles.routes[sharedKey];
    }
  }
}

/**
 * Assigns remaining components to route bundles, extracts shared chunks,
 * rebalances by budget, and splits oversized shared chunks safely.
 * @param {object} ctx
 */
export function assignRouteComponents(ctx) {
  const criticalNames = new Set(ctx.bundles.critical.components.map((c) => c.name));

  if (ctx.config.strategy === 'hybrid') {
    assignHybridBundles(ctx, criticalNames);
  } else {
    assignPerRouteBundles(ctx, criticalNames);
  }

  ensureUnassignedMultiRouteTargets(ctx, criticalNames);
  extractSharedComponents(ctx, criticalNames);

  const sharedPinnedKeys = new Set(
    Object.keys(ctx.bundles.routes).filter((key) => key === 'shared-core' || key.startsWith('shared-'))
  );

  // In `per-route` strategy (large apps with many distinct routes), each
  // page only downloads its own route bundle + shared chunks + critical, so
  // capping total emitted route files at 12 would collapse dozens of lazy
  // pages into huge chunks. Keep the request cap for hybrid/global builds,
  // and let per-route builds preserve one lazy chunk per route.
  const effectiveMaxRequests = ctx.config.strategy === 'per-route'
    ? Math.max(ctx.config.maxRouteRequests, Object.keys(ctx.bundles.routes).length)
    : ctx.config.maxRouteRequests;

  rebalanceBundlesByBudget(ctx.bundles.routes, {
    maxBundleSize: ctx.config.maxRouteBundleSize,
    maxRequests: effectiveMaxRequests,
    // Pin all shared chunks during generic rebalancing so they are never
    // merged away or orphaned.
    pinnedKeys: sharedPinnedKeys
  });

  // After generic rebalancing, split any oversized shared chunk into bounded
  // `--pN` parts and rewrite all referrer dependency lists in lockstep.
  if (ctx.config.maxSharedCoreSize > 0) {
    for (const sharedKey of Array.from(sharedPinnedKeys)) {
      if (ctx.bundles.routes[sharedKey]) {
        splitOversizedSharedCore(ctx.bundles.routes, {
          sharedKey,
          maxBundleSize: ctx.config.maxSharedCoreSize
        });
      }
    }
  }
}
