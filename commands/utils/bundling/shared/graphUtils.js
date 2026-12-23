// commands/utils/bundling/shared/graphUtils.js

/**
 * Matches a concrete route path against a static or `${param}` MultiRoute pattern.
 * @param {string} pattern
 * @param {string} actualPath
 * @returns {boolean}
 */
export function matchRoutePath(pattern, actualPath) {
  if (typeof pattern !== 'string' || typeof actualPath !== 'string') return false;
  const norm = (p) => {
    const clean = p.split(/[?#]/)[0] || '/';
    return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
  };
  const normPattern = norm(pattern);
  const normActual = norm(actualPath);
  if (normPattern.toLowerCase() === normActual.toLowerCase()) return true;
  if (!normPattern.includes('${')) return false;

  const escaped = normPattern
    .replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '$' || ch === '{' || ch === '}' ? ch : `\\${ch}`))
    .replace(/\$\{[^}]+\}/g, '([^/]+)');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(normActual);
  } catch {
    return false;
  }
}

/**
 * Gets all component dependencies transitively.
 * @param {Array<object>} allComponents
 * @param {object} component
 * @param {Set<string>} [visited]
 * @returns {Array<object>}
 */
export function getComponentDependencies(allComponents, component, visited = new Set()) {
  if (!component || visited.has(component.name)) return [];
  visited.add(component.name);

  const dependencies = [];
  const list = allComponents || [];

  for (const depName of component.dependencies || []) {
    const depComp = list.find((c) => c.name === depName);
    if (depComp && !visited.has(depName)) {
      dependencies.push(depComp);
      dependencies.push(...getComponentDependencies(list, depComp, visited));
    }
  }

  return dependencies;
}

/**
 * Gets all components reachable from a root component via static dependencies.
 * @param {Array<object>} allComponents
 * @param {string} componentName
 * @returns {Array<object>}
 */
export function getRouteComponents(allComponents, componentName) {
  const result = [];
  const visited = new Set();
  const list = allComponents || [];

  const traverse = (name) => {
    if (visited.has(name)) return;
    visited.add(name);

    const component = list.find((c) => c.name === name);
    if (!component) return;

    result.push(component);

    for (const dep of component.dependencies || []) {
      traverse(dep);
    }
  };

  traverse(componentName);
  return result;
}

/**
 * Collects all reachable components for a specific route path, following
 * MultiRoute targets selectively so unmatched sibling views stay lazy.
 * @param {Array<object>} allComponents
 * @param {string} componentName
 * @param {string|null} [routePath]
 * @param {string|null} [parentComponent]
 * @returns {Array<object>}
 */
export function getRouteComponentsForPath(allComponents, componentName, routePath = null, parentComponent = null) {
  const result = [];
  const visited = new Set();
  const byName = new Map((allComponents || []).map((c) => [c.name, c]));

  const traverse = (name) => {
    if (!name || visited.has(name)) return;
    visited.add(name);

    const component = byName.get(name);
    if (!component) return;

    result.push(component);

    for (const dep of component.dependencies || []) {
      traverse(dep);
    }

    const targets = Array.isArray(component.multiRouteTargets) ? component.multiRouteTargets : [];
    if (targets.length > 0) {
      if (routePath) {
        for (const target of targets) {
          if (target?.path && matchRoutePath(target.path, routePath)) {
            traverse(target.component);
          }
        }
      } else {
        for (const target of targets) {
          if (target?.component) traverse(target.component);
        }
      }
    }
  };

  if (parentComponent) traverse(parentComponent);
  traverse(componentName);
  return result;
}

/**
 * Finds one import cycle, if any, and returns it as a readable path.
 * @param {Array<object>} [modules=[]]
 * @returns {string[]|null} e.g. ['a.js', 'b.js', 'a.js']
 */
export function findDependencyCycle(modules = []) {
  const byName = new Map(modules.map((module) => [module.name, module]));
  const visited = new Set();
  const stack = [];
  const onStack = new Set();

  const walk = (module) => {
    if (visited.has(module.name)) return null;

    stack.push(module.name);
    onStack.add(module.name);

    for (const imported of module.moduleImports || []) {
      const next = byName.get(imported?.depName);
      if (!next) continue;

      if (onStack.has(next.name)) {
        // Report from the first occurrence so the path reads as a loop.
        return [...stack.slice(stack.indexOf(next.name)), next.name];
      }
      const found = walk(next);
      if (found) return found;
    }

    onStack.delete(module.name);
    stack.pop();
    visited.add(module.name);
    return null;
  };

  for (const module of modules) {
    const found = walk(module);
    if (found) return found;
  }
  return null;
}

/**
 * Fails the build when the helper modules about to be emitted import each
 * other in a cycle.
 *
 * Each dependency is emitted as an eagerly-evaluated IIFE, and its imports are
 * bound by *copying* values out of the modules registered before it
 * (`const B = SLICE_BUNDLE_DEPENDENCIES["b.js"].B`). That is sound for a DAG,
 * emitted in topological order. A cycle has no such order: whichever module
 * runs first copies from an object that is not populated yet.
 *
 * @param {Array<{name: string, moduleImports?: Array<{depName: string}>}>} [modules=[]]
 * @throws {Error} naming the modules in the cycle
 */
export function assertNoDependencyCycles(modules = []) {
  const cycle = findDependencyCycle(modules);
  if (!cycle) return;

  throw new Error(
    `Circular import between bundled modules: ${cycle.join(' -> ')}. `
    + 'Bundled helper modules are evaluated in dependency order and cannot reproduce '
    + "ES module live bindings, so whichever module runs first would read the other's "
    + 'exports before they exist. This works in `slice dev` (real ES modules) but not in a build. '
    + 'Break the cycle — usually by moving what both files share into a third module they each import.'
  );
}

/**
 * Orders dependency modules so every dependency is emitted before any module
 * that imports it.
 * @param {Array<object>} [modules=[]]
 * @returns {Array<object>}
 */
export function sortDependencyModulesTopologically(modules = []) {
  const byName = new Map(modules.map((module) => [module.name, module]));
  const visited = new Set();
  const ordered = [];
  const visit = (module, stack) => {
    if (visited.has(module.name) || stack.has(module.name)) return;
    stack.add(module.name);
    for (const imp of module.moduleImports || []) {
      const dependency = byName.get(imp.depName);
      if (dependency) visit(dependency, stack);
    }
    stack.delete(module.name);
    visited.add(module.name);
    ordered.push(module);
  };
  for (const module of modules) visit(module, new Set());
  return ordered;
}
