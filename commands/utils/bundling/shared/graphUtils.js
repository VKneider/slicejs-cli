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
