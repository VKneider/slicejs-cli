// commands/utils/bundling/emit/BundleReport.js
import fs from 'fs-extra';
import path from 'path';
import zlib from 'zlib';

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Estimates embedded CSS and HTML payload bytes inside an emitted V2 bundle.
 * @param {string} source
 * @returns {{ cssBytes: number, htmlBytes: number }}
 */
export function measureEmbeddedAssets(source) {
  let cssBytes = 0;
  let htmlBytes = 0;
  if (typeof source !== 'string' || !source) return { cssBytes, htmlBytes };

  for (const match of source.matchAll(/registerComponentStyles\([^,]+,\s*"((?:[^"\\]|\\.)*)"\)/g)) {
    cssBytes += Buffer.byteLength(match[1], 'utf-8');
  }
  for (const match of source.matchAll(/\.innerHTML\s*=\s*"((?:[^"\\]|\\.)*)"/g)) {
    htmlBytes += Buffer.byteLength(match[1], 'utf-8');
  }
  return { cssBytes, htmlBytes };
}

/**
 * Resolves the full transitive set of bundle keys loaded for a route,
 * matching Controller.loadBundleWithDependencies semantics.
 * @param {object} config
 * @param {string[]} initialKeys
 * @returns {string[]}
 */
export function resolveTransitiveBundleKeys(config, initialKeys = []) {
  const visited = new Set();
  const ordered = [];

  const getDeps = (key) => {
    if (key === 'critical') return config?.bundles?.critical?.dependencies || [];
    if (key === 'vendor-shared') return [];
    if (key === 'framework') return [];
    return config?.bundles?.routes?.[key]?.dependencies || [];
  };

  const visit = (key) => {
    if (!key || visited.has(key)) return;
    visited.add(key);
    for (const dep of getDeps(key)) {
      visit(dep);
    }
    ordered.push(key);
  };

  for (const key of initialKeys) visit(key);
  return ordered;
}

/**
 * Computes a complete bundle size & First-Load JS attribution report from a
 * generated `bundle.config.json` manifest and its emitted directory.
 *
 * @param {object} config
 * @param {string} bundlesDir
 * @param {object} [options={}]
 * @param {Map<string, string>} [options.externalModulesByName]
 * @returns {object}
 */
export function buildBundleAnalysisReport(config, bundlesDir, options = {}) {
  const byKey = new Map();

  const inspectFile = (key, fileName, type) => {
    if (!fileName) return;
    const filePath = path.join(bundlesDir, fileName);
    if (!fs.existsSync(filePath)) return;
    const buf = fs.readFileSync(filePath);
    const source = buf.toString('utf-8');
    const rawBytes = buf.length;
    const gzipBytes = zlib.gzipSync(buf).length;
    const measured = options.esmAssetSizes instanceof Map && options.esmAssetSizes.has(key)
      ? options.esmAssetSizes.get(key)
      : measureEmbeddedAssets(source);
    const cssBytes = measured?.cssBytes || 0;
    const htmlBytes = measured?.htmlBytes || 0;
    const jsBytes = Math.max(0, rawBytes - cssBytes - htmlBytes);

    byKey.set(key, {
      key,
      file: fileName,
      type,
      rawBytes,
      gzipBytes,
      jsBytes,
      cssBytes,
      htmlBytes
    });
  };

  if (config?.bundles?.framework?.file && (config.bundles.framework.components?.length || 0) > 0) {
    inspectFile('framework', config.bundles.framework.file, 'framework');
  }
  if (config?.bundles?.vendorShared?.file) {
    inspectFile('vendor-shared', config.bundles.vendorShared.file, 'vendor-shared');
  }
  if (config?.bundles?.critical?.file && (config.bundles.critical.components?.length || 0) > 0) {
    inspectFile('critical', config.bundles.critical.file, 'critical');
  }
  for (const [key, entry] of Object.entries(config?.bundles?.routes || {})) {
    inspectFile(key, entry.file, key.startsWith('vendor-') ? 'vendor-isolated' : key.startsWith('shared-') ? 'shared' : 'route');
  }
  for (const [chunkKey, chunkEntry] of Object.entries(config?.bundles?.chunks || {})) {
    inspectFile(`chunk:${chunkKey}`, chunkEntry.file || chunkKey, 'esm-chunk');
  }

  const bundles = Array.from(byKey.values());
  const totals = bundles.reduce(
    (acc, item) => {
      acc.files += 1;
      acc.rawBytes += item.rawBytes;
      acc.gzipBytes += item.gzipBytes;
      acc.jsBytes += item.jsBytes;
      acc.cssBytes += item.cssBytes;
      acc.htmlBytes += item.htmlBytes;
      return acc;
    },
    { files: 0, rawBytes: 0, gzipBytes: 0, jsBytes: 0, cssBytes: 0, htmlBytes: 0 }
  );

  // Compute exact First-Load JS per route (framework + transitive route bundles + split ESM chunks)
  const frameworkInfo = byKey.get('framework');
  const getEsmChunksForKey = (key) => {
    if (key === 'critical') return config?.bundles?.critical?.esmChunks || [];
    return config?.bundles?.routes?.[key]?.esmChunks || [];
  };
  const routes = [];
  for (const [routePath, initialKeys] of Object.entries(config?.routeBundles || {})) {
    const resolvedKeys = resolveTransitiveBundleKeys(config, initialKeys);
    let rawBytes = frameworkInfo ? frameworkInfo.rawBytes : 0;
    let gzipBytes = frameworkInfo ? frameworkInfo.gzipBytes : 0;
    const loadedKeys = frameworkInfo ? ['framework'] : [];
    const seenChunks = new Set();

    for (const key of resolvedKeys) {
      const info = byKey.get(key);
      if (!info) continue;
      rawBytes += info.rawBytes;
      gzipBytes += info.gzipBytes;
      loadedKeys.push(key);

      for (const chunkFile of getEsmChunksForKey(key)) {
        if (seenChunks.has(chunkFile)) continue;
        seenChunks.add(chunkFile);
        const chunkInfo = byKey.get(`chunk:${chunkFile}`);
        if (!chunkInfo) continue;
        rawBytes += chunkInfo.rawBytes;
        gzipBytes += chunkInfo.gzipBytes;
        loadedKeys.push(chunkFile);
      }
    }

    routes.push({
      path: routePath,
      rawBytes,
      gzipBytes,
      bundleCount: loadedKeys.length,
      bundles: loadedKeys
    });
  }

  routes.sort((a, b) => b.gzipBytes - a.gzipBytes || a.path.localeCompare(b.path));
  const topBundles = [...bundles].sort((a, b) => b.rawBytes - a.rawBytes || a.key.localeCompare(b.key));

  const externalPackages = [];
  if (options.esmExternalPackages instanceof Map && options.esmExternalPackages.size > 0) {
    for (const [name, rawBytes] of options.esmExternalPackages.entries()) {
      externalPackages.push({
        name,
        rawBytes,
        gzipBytes: Math.round(rawBytes * 0.32)
      });
    }
    externalPackages.sort((a, b) => b.rawBytes - a.rawBytes || a.name.localeCompare(b.name));
  } else if (options.externalModulesByName instanceof Map) {
    for (const [name, expression] of options.externalModulesByName.entries()) {
      const buf = Buffer.from(String(expression || ''), 'utf-8');
      externalPackages.push({
        name,
        rawBytes: buf.length,
        gzipBytes: zlib.gzipSync(buf).length
      });
    }
    externalPackages.sort((a, b) => b.rawBytes - a.rawBytes || a.name.localeCompare(b.name));
  }

  return {
    totals,
    bundles,
    routes,
    externalPackages,
    topBundles: topBundles.slice(0, 10),
    topRoutes: routes.slice(0, 10)
  };
}

/**
 * Formats a bundle analysis report as compact, readable CLI lines.
 * @param {object} report
 * @param {object} [options={}]
 * @returns {string}
 */
export function formatBundleAnalysisReport(report, options = {}) {
  const limit = options.limit || 8;
  const lines = [];

  lines.push('Bundle attribution');
  lines.push(
    `  Total: ${formatKb(report.totals.rawBytes)} raw (${formatKb(report.totals.gzipBytes)} gzip) across ${report.totals.files} file(s)`
  );
  lines.push(
    `  Composition: JS ${formatKb(report.totals.jsBytes)} | CSS ${formatKb(report.totals.cssBytes)} | HTML ${formatKb(report.totals.htmlBytes)}`
  );

  if (report.topBundles.length > 0) {
    lines.push('');
    lines.push(`Heaviest bundles (top ${Math.min(limit, report.topBundles.length)})`);
    for (const b of report.topBundles.slice(0, limit)) {
      lines.push(
        `  ${b.file.padEnd(42)} ${formatKb(b.rawBytes).padStart(9)} raw  ${formatKb(b.gzipBytes).padStart(8)} gzip`
      );
    }
  }

  if (report.topRoutes.length > 0) {
    lines.push('');
    lines.push(`First-load JS by route (top ${Math.min(limit, report.topRoutes.length)})`);
    for (const r of report.topRoutes.slice(0, limit)) {
      lines.push(
        `  ${r.path.padEnd(36)} ${formatKb(r.rawBytes).padStart(9)} raw  ${formatKb(r.gzipBytes).padStart(8)} gzip  (${r.bundleCount} bundles)`
      );
    }
  }

  if (report.externalPackages.length > 0) {
    lines.push('');
    lines.push(`External npm packages (${report.externalPackages.length})`);
    for (const pkg of report.externalPackages.slice(0, limit)) {
      lines.push(
        `  ${pkg.name.padEnd(36)} ${formatKb(pkg.rawBytes).padStart(9)} raw  ${formatKb(pkg.gzipBytes).padStart(8)} gzip`
      );
    }
  }

  return lines.join('\n');
}
