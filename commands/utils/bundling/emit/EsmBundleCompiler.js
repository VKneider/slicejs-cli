// commands/utils/bundling/emit/EsmBundleCompiler.js
//
// Phase 2 native ESM production bundler powered by esbuild (`format: 'esm'`,
// `splitting: true`). Compiles all planned route/critical/shared component
// entries in a single esbuild graph pass so:
//   - Browser-native ES module imports replace custom IIFE/window.__SLICE_SHARED_DEPS__ glue.
//   - esbuild performs symbol-level tree-shaking and automatic optimal shared-chunk
//     splitting across both `node_modules` packages and local relative helper modules.
//   - No regex/Babel import or export rewriting is needed for component or helper code.
//   - Zero `new Function` / strict CSP (`script-src 'self'`) compatible.

import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import {
  buildNativeEsmBundleGraph,
  minifyCss,
  minifyHtml
} from '../ExternalModuleBundler.js';
import { hashBundleFileName } from './ArtifactWriter.js';
import {
  dedupeComponentsByName,
  resolveBuildTimestamp,
  routeToFileName,
  sortComponentsByName
} from '../shared/identifiers.js';
import {
  isImportInPublicDir,
  RESOLVABLE_MODULE_EXTENSIONS
} from '../transform/ImportRewriter.js';

const RUNTIME_EXTERNAL_PATTERNS = [
  /^\/Slice\//i,
  /^\/routes\.js$/i,
  /^\/slice-env(?:\.generated\.js|\.json)$/i,
  /^\/slice-events\.generated\.js$/i,
  /^\/bundles\//i,
  /^\/@slice-/i
];

function isRuntimeExternalPath(spec) {
  if (/^(?:https?:|data:)/i.test(spec)) return true;
  return RUNTIME_EXTERNAL_PATTERNS.some((re) => re.test(spec));
}

function resolveExistingFile(baseCandidate) {
  const candidates = [baseCandidate];
  if (!path.extname(baseCandidate)) {
    for (const ext of RESOLVABLE_MODULE_EXTENSIONS) {
      candidates.push(`${baseCandidate}${ext}`);
      candidates.push(path.join(baseCandidate, `index${ext}`));
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

function extractPackageNameFromMetaInput(inputPath) {
  const normalized = String(inputPath || '').replace(/\\/g, '/');
  // Use the LAST `node_modules/` segment so pnpm virtual store paths like
  // `node_modules/.pnpm/chart.js@4.5.1/node_modules/chart.js/...` attribute to `chart.js`.
  const marker = 'node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/');
  if (parts[0]?.startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] || null;
}

/**
 * Generates the virtual ESM entry source for a single planned Slice bundle.
 * Imports each component's real `.js` file directly so esbuild bundles, tree-shakes,
 * and splits all transitive local helpers and `node_modules` packages natively.
 */
async function buildVirtualEntrySource({
  bundleKey,
  type,
  routePath,
  components,
  minifyAssets
}) {
  const uniqueComponents = sortComponentsByName(dedupeComponentsByName(components || []));
  const importLines = [];
  const registerCalls = [];

  const prepared = await Promise.all(
    uniqueComponents.map(async (comp, i) => {
      const fileBase = comp.fileName || comp.name;
      const jsPath = path.join(comp.path, `${fileBase}.js`);
      const htmlPath = path.join(comp.path, `${fileBase}.html`);
      const cssPath = path.join(comp.path, `${fileBase}.css`);
      const modIdent = `_m${i}`;

      const [hasJs, hasHtml, hasCss] = await Promise.all([
        fs.pathExists(jsPath),
        fs.pathExists(htmlPath),
        fs.pathExists(cssPath)
      ]);

      let html = undefined;
      let css = undefined;
      if (hasHtml) {
        const rawHtml = await fs.readFile(htmlPath, 'utf-8');
        html = minifyAssets ? minifyHtml(rawHtml) : rawHtml;
      }
      if (hasCss) {
        const rawCss = await fs.readFile(cssPath, 'utf-8');
        css = minifyAssets ? await minifyCss(rawCss) : rawCss;
      }

      return { comp, jsPath, modIdent, hasJs, html, css };
    })
  );

  let cssBytes = 0;
  let htmlBytes = 0;

  for (const { comp, jsPath, modIdent, hasJs, html, css } of prepared) {
    if (hasJs) {
      importLines.push(`import * as ${modIdent} from ${JSON.stringify(jsPath)};`);
    }
    if (typeof html === 'string') htmlBytes += Buffer.byteLength(html, 'utf-8');
    if (typeof css === 'string') cssBytes += Buffer.byteLength(css, 'utf-8');

    const clsExpr = hasJs
      ? `(${modIdent}.default !== undefined ? ${modIdent}.default : ${modIdent}[${JSON.stringify(comp.name)}])`
      : 'null';

    registerCalls.push(
      `  _r(${JSON.stringify(comp.name)}, ${JSON.stringify(comp.category || 'AppComponents')}, ${clsExpr}, ${
        html === undefined ? 'undefined' : JSON.stringify(html)
      }, ${css === undefined ? 'undefined' : JSON.stringify(css)});`
    );
  }

  const meta = {
    version: '2.0.0',
    format: 'esm',
    type,
    bundleKey,
    route: routePath ?? null,
    generated: resolveBuildTimestamp(),
    components: uniqueComponents.map((c) => c.name),
    componentCount: uniqueComponents.length
  };

  const source = [
    ...importLines,
    '',
    `export const SLICE_BUNDLE_META = ${JSON.stringify(meta)};`,
    '',
    'export async function registerAll(controller, stylesManager) {',
    '  if (stylesManager && !stylesManager.__sliceRegisteredComponentStyles) {',
    '    stylesManager.__sliceRegisteredComponentStyles = new Set();',
    '  }',
    '  const _r = (name, category, cls, html, css) => {',
    '    if (cls && !controller.classes.has(name)) controller.classes.set(name, cls);',
    '    if (category && controller.componentCategories && !controller.componentCategories.has(name)) {',
    '      controller.componentCategories.set(name, category);',
    '    }',
    '    if (typeof html === "string" && !controller.templates.has(name)) {',
    '      const t = document.createElement("template");',
    '      t.innerHTML = html;',
    '      controller.templates.set(name, t);',
    '    }',
    '    if (stylesManager && !stylesManager.__sliceRegisteredComponentStyles.has(name)) {',
    '      stylesManager.registerComponentStyles(name, typeof css === "string" ? css : "");',
    '      stylesManager.__sliceRegisteredComponentStyles.add(name);',
    '      if (controller.requestedStyles) controller.requestedStyles.add(name);',
    '    }',
    '  };',
    ...registerCalls,
    '}',
    ''
  ].join('\n');

  return { source, cssBytes, htmlBytes };
}

/**
 * Compiles all planned bundles (critical + routes + shared component bundles)
 * in a single native ESM esbuild pass with `splitting: true`.
 *
 * @param {object} ctx BundleGenerator context
 * @returns {Promise<Array<object>>} emitted file descriptors
 */
export async function compileNativeEsmBundles(ctx) {
  const projectRoot = path.resolve(ctx.srcPath, '..');
  const entrySpecs = [];

  if (ctx.bundles.critical.components.length > 0) {
    entrySpecs.push({
      bundleKey: 'critical',
      entryName: 'slice-bundle.critical',
      type: 'critical',
      routePath: null,
      components: ctx.bundles.critical.components,
      target: ctx.bundles.critical
    });
  }

  for (const [routeKey, bundle] of Object.entries(ctx.bundles.routes)) {
    const routeIdentifier = Array.isArray(bundle.path || bundle.paths)
      ? routeKey
      : (bundle.path || bundle.paths || routeKey);
    // Always key the entry filename by `routeKey` (matching BundleGenerator.createBundleFile)
    // so budget-split parts like `comparar--p1`, `comparar--p2` never collide on `bundle.path`.
    const baseName = `slice-bundle.${routeToFileName(routeKey)}`;
    entrySpecs.push({
      bundleKey: routeKey,
      entryName: baseName,
      type: 'route',
      routePath: routeIdentifier,
      components: bundle.components || [],
      target: bundle
    });
  }

  if (entrySpecs.length === 0) {
    ctx.esmChunks = new Map();
    ctx.esmAssetSizes = new Map();
    return [];
  }

  const virtualEntries = new Map();
  const entryPoints = {};
  const entryByOutputBase = new Map();
  const esmAssetSizes = new Map();

  const builtEntries = await Promise.all(
    entrySpecs.map(async (spec) => ({
      spec,
      built: await buildVirtualEntrySource({
        bundleKey: spec.bundleKey,
        type: spec.type,
        routePath: spec.routePath,
        components: spec.components,
        minifyAssets: Boolean(ctx.options.minify)
      })
    }))
  );

  for (const { spec, built } of builtEntries) {
    const virtualId = `slice-entry:${spec.bundleKey}`;
    virtualEntries.set(virtualId, built.source);
    entryPoints[spec.entryName] = virtualId;
    entryByOutputBase.set(`${spec.entryName}.js`, spec);
    esmAssetSizes.set(spec.bundleKey, { cssBytes: built.cssBytes, htmlBytes: built.htmlBytes });
  }

  const slicePlugin = {
    name: 'slice-native-esm',
    setup(build) {
      build.onResolve({ filter: /^slice-entry:/ }, (args) => ({
        path: args.path,
        namespace: 'slice-entry'
      }));

      build.onLoad({ filter: /.*/, namespace: 'slice-entry' }, (args) => ({
        contents: virtualEntries.get(args.path) || '',
        loader: 'js',
        resolveDir: projectRoot
      }));

      // Handle browser-absolute paths (`/public/...`, `/App/...`, `/Slice/...`, etc.)
      build.onResolve({ filter: /^\// }, (args) => {
        if (path.isAbsolute(args.path) && fs.existsSync(args.path)) {
          // Real OS filesystem absolute path (e.g. from virtual entry import)
          return { path: args.path };
        }

        if (isRuntimeExternalPath(args.path)) {
          return { path: args.path, external: true };
        }

        // Files served directly from src/public/ stay external (runtime URL)
        if (isImportInPublicDir(ctx.srcPath, args.path)) {
          return { path: args.path, external: true };
        }

        const rel = args.path.replace(/^\/+/, '');
        const fromSrc = resolveExistingFile(path.join(ctx.srcPath, rel));
        if (fromSrc) return { path: fromSrc };

        // Known non-existent absolute imports (e.g. /Components/components.js in prod)
        if (/^\/Components\/components\.js$/i.test(args.path)) {
          ctx.recordImportWarning?.(
            `Removing absolute import not found under public/: ${args.path}`,
            args.importer ? path.relative(ctx.srcPath, args.importer) : null
          );
          return { path: args.path, namespace: 'slice-empty-shim' };
        }

        ctx.recordImportWarning?.(
          `Keeping unresolved absolute import external: ${args.path}`,
          args.importer ? path.relative(ctx.srcPath, args.importer) : null
        );
        return { path: args.path, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: 'slice-empty-shim' }, () => ({
        contents: 'export default {};\n',
        loader: 'js'
      }));

      // Externalize URLs (http/https/data)
      build.onResolve({ filter: /^(?:https?:|data:)/i }, (args) => ({
        path: args.path,
        external: true
      }));

      // When --no-strict-external is passed, externalize unresolvable bare imports
      // instead of failing the build.
      if (ctx.strictExternal === false) {
        build.onResolve({ filter: /^[^./\0]/ }, async (args) => {
          if (args.pluginData?.sliceResolveGuard) return null;
          if (/^(?:slice-entry:|https?:|data:|[A-Za-z]:[\\/])/i.test(args.path)) return null;
          const resolved = await build.resolve(args.path, {
            kind: args.kind,
            resolveDir: args.resolveDir,
            pluginData: { sliceResolveGuard: true }
          });
          if (resolved.errors && resolved.errors.length > 0) {
            ctx.recordImportWarning?.(
              `Keeping unresolved external package import as-is (--no-strict-external): ${args.path}`,
              args.importer ? path.relative(ctx.srcPath, args.importer) : null
            );
            return { path: args.path, external: true };
          }
          return resolved;
        });
      }
    }
  };

  const result = await buildNativeEsmBundleGraph({
    entryPoints,
    bundle: true,
    format: 'esm',
    splitting: true,
    platform: 'browser',
    target: ['es2020'],
    minifyWhitespace: Boolean(ctx.options.minify),
    minifySyntax: Boolean(ctx.options.minify),
    minifyIdentifiers: Boolean(ctx.options.minify || ctx.options.obfuscate),
    // Slice.js runtime resolves component templates/styles via `this.constructor.name`
    // (e.g. `slice.attachTemplate(this)`), so class & function names MUST be preserved.
    keepNames: true,
    sourcemap: Boolean(ctx.options.sourcemap),
    metafile: true,
    write: false,
    outdir: ctx.bundlesPath,
    entryNames: '[name]',
    chunkNames: 'slice-chunk.[name].[hash]',
    nodePaths: [path.join(projectRoot, 'node_modules')],
    resolveExtensions: ['.js', '.mjs', '.cjs', '.json'],
    legalComments: 'none',
    logLevel: 'silent',
    plugins: [slicePlugin]
  });

  // Index output files & metafile by basename
  const metaOutputs = result.metafile?.outputs || {};
  const metaByBase = new Map();
  for (const [outKey, meta] of Object.entries(metaOutputs)) {
    metaByBase.set(path.basename(outKey), meta);
  }

  const outputsByBase = new Map();
  for (const outFile of result.outputFiles || []) {
    outputsByBase.set(path.basename(outFile.path), outFile);
  }

  // Helper to resolve transitive `slice-chunk.*.js` imports of an output from metafile
  const collectTransitiveChunks = (baseFileName) => {
    const visited = new Set();
    const chunks = [];
    const walk = (fileName) => {
      const meta = metaByBase.get(fileName);
      if (!meta) return;
      for (const imp of meta.imports || []) {
        if (imp.external) continue;
        const targetBase = path.basename(imp.path);
        if (!targetBase.startsWith('slice-chunk.') || visited.has(targetBase)) continue;
        visited.add(targetBase);
        walk(targetBase);
        chunks.push(targetBase);
      }
    };
    walk(baseFileName);
    return chunks;
  };

  const emittedFiles = [];
  const esmChunks = new Map();

  // 1. Write shared native ESM split chunks (`slice-chunk.*.js`)
  for (const [baseName, outFile] of outputsByBase.entries()) {
    if (!baseName.startsWith('slice-chunk.') || !baseName.endsWith('.js')) continue;

    const code = outFile.text;
    const chunkPath = path.join(ctx.bundlesPath, baseName);
    await fs.writeFile(chunkPath, code, 'utf-8');

    const mapBase = `${baseName}.map`;
    if (outputsByBase.has(mapBase)) {
      await fs.writeFile(path.join(ctx.bundlesPath, mapBase), outputsByBase.get(mapBase).text, 'utf-8');
    }

    const size = Buffer.byteLength(code, 'utf-8');
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    const meta = metaByBase.get(baseName);
    const packages = new Set();
    for (const inputPath of Object.keys(meta?.inputs || {})) {
      const pkg = extractPackageNameFromMetaInput(inputPath);
      if (pkg) packages.add(pkg);
    }

    esmChunks.set(baseName, {
      file: baseName,
      size,
      hash,
      integrity: `sha256:${hash}`,
      packages: Array.from(packages).sort((a, b) => a.localeCompare(b)),
      importers: []
    });

    emittedFiles.push({
      file: baseName,
      path: chunkPath,
      size,
      hash,
      type: 'esm-chunk',
      bundleKey: baseName
    });
  }

  // 2. Write entry bundles (`slice-bundle.<key>[.<8-hex>].js`)
  for (const [baseName, spec] of entryByOutputBase.entries()) {
    const outFile = outputsByBase.get(baseName);
    if (!outFile) continue;

    let code = outFile.text;
    const finalFileName = hashBundleFileName(baseName, code, {
      hashFilenames: ctx.options.hashFilenames
    });

    const mapBase = `${baseName}.map`;
    const mapOut = outputsByBase.get(mapBase);
    if (mapOut) {
      const finalMapName = `${finalFileName}.map`;
      code = code.replace(
        new RegExp(`//# sourceMappingURL=${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.map`, 'g'),
        `//# sourceMappingURL=${finalMapName}`
      );
      await fs.writeFile(path.join(ctx.bundlesPath, finalMapName), mapOut.text, 'utf-8');
    }

    const finalPath = path.join(ctx.bundlesPath, finalFileName);
    await fs.writeFile(finalPath, code, 'utf-8');

    const size = Buffer.byteLength(code, 'utf-8');
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    const transitiveChunks = collectTransitiveChunks(baseName);

    for (const chunkFile of transitiveChunks) {
      const chunkEntry = esmChunks.get(chunkFile);
      if (chunkEntry && !chunkEntry.importers.includes(spec.bundleKey)) {
        chunkEntry.importers.push(spec.bundleKey);
      }
    }

    spec.target.file = finalFileName;
    spec.target.size = size;
    spec.target.hash = hash;
    spec.target.integrity = `sha256:${hash}`;
    spec.target.esmChunks = transitiveChunks;

    emittedFiles.push({
      file: finalFileName,
      path: finalPath,
      size,
      hash,
      type: spec.type,
      bundleKey: spec.bundleKey,
      esmChunks: transitiveChunks
    });
  }

  for (const chunkEntry of esmChunks.values()) {
    chunkEntry.importers.sort((a, b) => a.localeCompare(b));
  }

  // Attribute bundled node_modules input bytes from esbuild metafile
  const externalPackageBytes = new Map();
  for (const outMeta of Object.values(metaOutputs)) {
    for (const [inputPath, info] of Object.entries(outMeta?.inputs || {})) {
      const pkg = extractPackageNameFromMetaInput(inputPath);
      if (!pkg) continue;
      externalPackageBytes.set(pkg, (externalPackageBytes.get(pkg) || 0) + (info?.bytesInOutput || 0));
    }
  }

  ctx.esmChunks = esmChunks;
  ctx.esmExternalPackages = externalPackageBytes;
  ctx.esmAssetSizes = esmAssetSizes;
  return emittedFiles;
}
