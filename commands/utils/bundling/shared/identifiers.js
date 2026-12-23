// commands/utils/bundling/shared/identifiers.js
import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';

export const RESOLVABLE_MODULE_EXTENSIONS = ['.js', '.json', '.mjs', '.cjs'];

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
 * Inserts an 8-char content hash into a bundle filename for cache-busting
 * (`slice-bundle.home.js` -> `slice-bundle.home.a1b2c3d4.js`).
 * Only active under `--hash-filenames`.
 * @param {string} baseFileName
 * @param {string} code
 * @param {object} [options={}]
 * @returns {string}
 */
export function hashBundleFileName(baseFileName, code, options = {}) {
  if (!options.hashFilenames) return baseFileName;
  const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 8);
  return baseFileName.replace(/\.js$/, `.${hash}.js`);
}

/**
 * Checks whether an absolute URL import path resolves to a static asset under
 * `<srcPath>/public/` (served directly at runtime, kept external in bundles).
 * @param {string} srcPath
 * @param {string} importPath
 * @returns {boolean}
 */
export function isImportInPublicDir(srcPath, importPath) {
  if (!srcPath || typeof importPath !== 'string' || !importPath.startsWith('/')) {
    return false;
  }
  const cleanedPath = importPath.split(/[?#]/)[0].replace(/^\/+/, '');
  if (!cleanedPath) return false;

  const publicDir = path.resolve(srcPath, 'public');
  const candidate = path.resolve(publicDir, cleanedPath);
  if (candidate !== publicDir && !candidate.startsWith(`${publicDir}${path.sep}`)) {
    return false;
  }
  try {
    return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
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
