// commands/utils/bundling/shared/identifiers.js

/**
 * Build timestamp honoring SOURCE_DATE_EPOCH for reproducible builds. When the
 * env var is set (integer seconds since the Unix epoch — the reproducible-builds
 * convention), every build embeds the same timestamp, so bundle content and its
 * integrity hash are byte-identical across runs. Otherwise the current time is
 * used.
 * @returns {string} ISO-8601 timestamp
 */
export function resolveBuildTimestamp() {
  const raw = process.env.SOURCE_DATE_EPOCH;
  if (raw != null && String(raw).trim() !== '') {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return new Date(seconds * 1000).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Injective encoding: every character outside [A-Za-z0-9] (including '_')
 * is escaped to `_<hex>_`. This guarantees that two distinct component
 * names can never collapse to the same identifier (e.g. "my-btn" and
 * "my_btn" used to both yield "SliceComponent_my_btn", emitting duplicate
 * `const` declarations and producing invalid bundle JS). The leading
 * `SliceComponent_` prefix keeps the result a valid identifier even when
 * the name starts with a digit.
 * @param {string} name
 * @returns {string}
 */
export function toSafeIdentifier(name) {
  const encoded = String(name).replace(
    /[^a-zA-Z0-9]/g,
    (char) => `_${char.charCodeAt(0).toString(16)}_`
  );
  return `SliceComponent_${encoded}`;
}

/**
 * Reverses toSafeIdentifier() so an error can name the component as the
 * developer wrote it. The encoding is injective, so this is exact.
 * @param {string} factoryIdentifier
 * @returns {string}
 */
export function componentNameFromFactory(factoryIdentifier) {
  const encoded = String(factoryIdentifier)
    .replace(/^SLICE_CLASS_FACTORY_/, '')
    .replace(/^SliceComponent_/, '');
  return encoded.replace(/_([0-9a-f]+)_/g, (match, hex) => {
    const codePoint = Number.parseInt(hex, 16);
    return Number.isFinite(codePoint) ? String.fromCharCode(codePoint) : match;
  });
}

/**
 * @param {string} componentName
 * @returns {string}
 */
export function classFactoryName(componentName) {
  return `SLICE_CLASS_FACTORY_${toSafeIdentifier(componentName)}`;
}

/**
 * Converts a route path or bundle key to a safe bundle filename segment.
 * @param {string} routePath
 * @returns {string}
 */
export function routeToFileName(routePath) {
  if (routePath === '/') return 'home';
  return routePath
    .replace(/^\//, '')
    .replace(/\//g, '-')
    .replace(/[^a-zA-Z0-9-]/g, '')
    .toLowerCase();
}

/**
 * @param {string} code
 * @param {number} [spaces=2]
 * @returns {string}
 */
export function indentCodeBlock(code, spaces = 2) {
  const indentation = ' '.repeat(spaces);
  return String(code)
    .split('\n')
    .map((line) => `${indentation}${line}`)
    .join('\n');
}

/**
 * @param {Array<{ name: string }>} components
 * @returns {Array<{ name: string }>}
 */
export function sortComponentsByName(components) {
  return [...components].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * @param {Array<{ name: string }>} [components=[]]
 * @returns {Array<{ name: string }>}
 */
export function dedupeComponentsByName(components = []) {
  const byName = new Map();
  for (const component of components) {
    if (!component?.name) continue;
    if (!byName.has(component.name)) {
      byName.set(component.name, component);
    }
  }
  return sortComponentsByName(Array.from(byName.values()));
}

/**
 * @param {object} [bundle={}]
 * @returns {string[]}
 */
export function getBundlePaths(bundle = {}) {
  const raw = Array.isArray(bundle.paths)
    ? bundle.paths
    : Array.isArray(bundle.path)
      ? bundle.path
      : bundle.path
        ? [bundle.path]
        : [];

  return Array.from(new Set(raw.filter(Boolean))).sort((a, b) => a.localeCompare(b));
}

/**
 * @param {object} bundle
 * @param {string[]} [paths=[]]
 */
export function setBundlePaths(bundle, paths = []) {
  const mergedPaths = Array.from(new Set((paths || []).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  if (mergedPaths.length === 0) {
    delete bundle.path;
    delete bundle.paths;
    return;
  }
  if (mergedPaths.length === 1) {
    bundle.path = mergedPaths[0];
    delete bundle.paths;
    return;
  }
  bundle.paths = mergedPaths;
  delete bundle.path;
}

/**
 * Merges dependency lists ensuring `'critical'` is always first and remaining
 * keys are deduplicated and deterministically sorted.
 * @param {...(string|string[])} dependencyLists
 * @returns {string[]}
 */
export function mergeBundleDependencies(...dependencyLists) {
  const merged = [];
  const append = (dep) => {
    if (!dep || merged.includes(dep)) return;
    if (dep === 'critical') {
      merged.unshift(dep);
      return;
    }
    merged.push(dep);
  };

  dependencyLists
    .flat()
    .forEach(append);

  if (!merged.includes('critical')) {
    merged.unshift('critical');
  }

  const rest = merged
    .filter((dep) => dep !== 'critical')
    .sort((a, b) => a.localeCompare(b));
  return ['critical', ...rest];
}

/**
 * @param {string} moduleName
 * @returns {string|null}
 */
export function getDependencyDefaultFallbackKey(moduleName) {
  const baseName = moduleName?.split('/').pop()?.replace(/\.[^.]+$/, '');
  return baseName ? `${baseName}Data` : null;
}

/**
 * RHS member access on a resolved dependency object: `.name` or `["weird-name"]`.
 * @param {string} name
 * @returns {string}
 */
export function describeMemberAccess(name) {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
}

/**
 * LHS export target on an exports object: `exp.name` or `exp["weird-name"]`.
 * @param {string} exportVar
 * @param {string} name
 * @returns {string}
 */
export function describeExportTarget(exportVar, name) {
  return /^[A-Za-z_$][\w$]*$/.test(name)
    ? `${exportVar}.${name}`
    : `${exportVar}[${JSON.stringify(name)}]`;
}
