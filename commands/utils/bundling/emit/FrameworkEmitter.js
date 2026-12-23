// commands/utils/bundling/emit/FrameworkEmitter.js
//
// Compiles `slice-bundle.framework[.hash].js` as a native ESM esbuild bundle
// containing the active Structural framework managers (Controller, StylesManager,
// ThemeManager, Logger, EventManager, ContextManager, Router, Translator, etc.)
// with `/Components/components.js` inlined so production servers can keep
// `/Components` blocked.

import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import {
  buildNativeEsmBundleGraph,
  minifyCss,
  minifyHtml
} from '../ExternalModuleBundler.js';
import {
  dedupeComponentsByName,
  hashBundleFileName,
  resolveBuildTimestamp,
  sortComponentsByName
} from '../shared/identifiers.js';

const RUNTIME_EXTERNAL_PATTERNS = [
  /^\/Slice\//i,
  /^\/routes\.js$/i,
  /^\/slice-env(?:\.generated\.js|\.json)$/i,
  /^\/slice-events\.generated\.js$/i,
  /^\/bundles\//i,
  /^\/@slice-/i
];

export function extractStringValue(node) {
  if (!node) return null;

  if (node.type === 'StringLiteral') {
    return node.value;
  }

  if (node.type === 'Identifier') {
    return node.name;
  }

  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked).join('');
  }

  return null;
}

export function parseComponentsConfig(content) {
  try {
    const ast = parse(content, {
      sourceType: 'module',
      plugins: ['jsx']
    });

    let componentsNode = null;

    traverse.default(ast, {
      VariableDeclarator(pathNode) {
        if (pathNode.node.id?.type === 'Identifier' && pathNode.node.id.name === 'components') {
          componentsNode = pathNode.node.init;
          pathNode.stop();
        }
      }
    });

    if (!componentsNode || componentsNode.type !== 'ObjectExpression') {
      throw new Error('components object not found');
    }

    const config = {};
    for (const prop of componentsNode.properties) {
      if (prop.type !== 'ObjectProperty') continue;

      const key = extractStringValue(prop.key);
      const value = extractStringValue(prop.value);

      if (!key || !value) {
        throw new Error('Invalid components entry');
      }

      config[key] = value;
    }

    return config;
  } catch (error) {
    console.warn(`Could not parse components.js: ${error.message}`);
    return {};
  }
}

export async function loadComponentsMap(componentsPath) {
  const componentsConfigPath = path.join(componentsPath, 'components.js');
  if (!await fs.pathExists(componentsConfigPath)) {
    return {};
  }

  const content = await fs.readFile(componentsConfigPath, 'utf-8');
  return parseComponentsConfig(content);
}

export function collectFrameworkComponents(analysisData) {
  return (analysisData?.components || []).filter((comp) => comp.isFramework);
}

/**
 * Compiles the Structural framework components into a single native ESM bundle
 * via esbuild (`slice-bundle.framework[.hash].js`).
 */
export async function generateFrameworkBundleFile(ctx, components, fileName) {
  const uniqueComponents = sortComponentsByName(dedupeComponentsByName(components || []));
  const componentsMap = await loadComponentsMap(ctx.componentsPath);
  const projectRoot = path.resolve(ctx.srcPath, '..');

  const importLines = [];
  const classEntries = [];
  const assetEntries = [];

  for (let i = 0; i < uniqueComponents.length; i += 1) {
    const comp = uniqueComponents[i];
    const fileBaseName = comp.fileName || comp.name;
    const jsPath = path.join(comp.path, `${fileBaseName}.js`);
    const modIdent = `_fw${i}`;

    importLines.push(`import * as ${modIdent} from ${JSON.stringify(jsPath)};`);
    classEntries.push(
      `  ${JSON.stringify(comp.name)}: (${modIdent}.default !== undefined ? ${modIdent}.default : ${modIdent}[${JSON.stringify(comp.name)}])`
    );

    const htmlPath = path.join(comp.path, `${fileBaseName}.html`);
    const cssPath = path.join(comp.path, `${fileBaseName}.css`);
    let html = (await fs.pathExists(htmlPath)) ? await fs.readFile(htmlPath, 'utf-8') : null;
    let css = (await fs.pathExists(cssPath)) ? await fs.readFile(cssPath, 'utf-8') : null;
    if (ctx.options.minify) {
      if (html) html = minifyHtml(html);
      if (css) css = await minifyCss(css);
    }
    if (html !== null || css !== null) {
      assetEntries.push(
        `  ${JSON.stringify(comp.name)}: { html: ${JSON.stringify(html)}, css: ${JSON.stringify(css)} }`
      );
    }
  }

  const metadata = {
    version: '2.0.0',
    format: 'esm',
    type: 'framework',
    route: null,
    bundleKey: 'framework',
    file: fileName,
    generated: resolveBuildTimestamp(),
    componentCount: uniqueComponents.length,
    components: uniqueComponents.map((comp) => `Framework/Structural/${comp.name}`)
  };

  const entrySource = [
    ...importLines,
    '',
    `export const SLICE_BUNDLE_META = ${JSON.stringify(metadata)};`,
    '',
    'export const SLICE_FRAMEWORK_CLASSES = {',
    classEntries.join(',\n'),
    '};',
    ...(assetEntries.length > 0
      ? ['', 'export const SLICE_FRAMEWORK_ASSETS = {', assetEntries.join(',\n'), '};']
      : []),
    '',
    'if (typeof window !== "undefined") {',
    '  window.SLICE_FRAMEWORK_CLASSES = SLICE_FRAMEWORK_CLASSES;',
    ...(assetEntries.length > 0 ? ['  window.SLICE_FRAMEWORK_ASSETS = SLICE_FRAMEWORK_ASSETS;'] : []),
    '}',
    ''
  ].join('\n');

  const componentsMapSource = `export default ${JSON.stringify(componentsMap)};\n`;
  const entryBaseName = fileName.replace(/\.js$/i, '');

  const frameworkPlugin = {
    name: 'slice-framework-esm',
    setup(build) {
      build.onResolve({ filter: /^slice-framework-entry$/ }, (args) => ({
        path: args.path,
        namespace: 'slice-framework-entry'
      }));
      build.onLoad({ filter: /.*/, namespace: 'slice-framework-entry' }, () => ({
        contents: entrySource,
        loader: 'js',
        resolveDir: projectRoot
      }));

      // Inline the project's component category map (`src/Components/components.js`)
      // because `/Components` returns 404 in production and static export.
      build.onResolve({ filter: /^\/Components\/components\.js$/i }, (args) => ({
        path: args.path,
        namespace: 'slice-components-map'
      }));
      build.onLoad({ filter: /.*/, namespace: 'slice-components-map' }, () => ({
        contents: componentsMapSource,
        loader: 'js'
      }));

      // Keep runtime endpoints and external URLs external
      build.onResolve({ filter: /^(?:https?:|data:)/i }, (args) => ({
        path: args.path,
        external: true
      }));
      build.onResolve({ filter: /^\// }, (args) => {
        if (path.isAbsolute(args.path) && fs.existsSync(args.path)) {
          return { path: args.path };
        }
        if (RUNTIME_EXTERNAL_PATTERNS.some((re) => re.test(args.path))) {
          return { path: args.path, external: true };
        }
        return null;
      });
    }
  };

  const result = await buildNativeEsmBundleGraph({
    entryPoints: { [entryBaseName]: 'slice-framework-entry' },
    bundle: true,
    format: 'esm',
    splitting: false,
    platform: 'browser',
    target: ['es2022'],
    minifyWhitespace: Boolean(ctx.options.minify),
    minifySyntax: Boolean(ctx.options.minify),
    minifyIdentifiers: Boolean(ctx.options.minify || ctx.options.obfuscate),
    keepNames: true,
    sourcemap: Boolean(ctx.options.sourcemap),
    write: false,
    outdir: ctx.bundlesPath,
    entryNames: '[name]',
    legalComments: 'none',
    logLevel: 'silent',
    plugins: [frameworkPlugin]
  });

  const outputsByBase = new Map();
  for (const outFile of result.outputFiles || []) {
    outputsByBase.set(path.basename(outFile.path), outFile);
  }

  const jsOut = outputsByBase.get(fileName);
  if (!jsOut) {
    throw new Error(`esbuild did not emit framework bundle "${fileName}"`);
  }

  await fs.ensureDir(ctx.bundlesPath);
  let code = jsOut.text;
  const finalFileName = hashBundleFileName(fileName, code, {
    hashFilenames: ctx.options.hashFilenames
  });

  const mapOut = outputsByBase.get(`${fileName}.map`);
  if (mapOut) {
    const finalMapName = `${finalFileName}.map`;
    code = code.replace(
      new RegExp(`//# sourceMappingURL=${fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.map`, 'g'),
      `//# sourceMappingURL=${finalMapName}`
    );
    await fs.writeFile(path.join(ctx.bundlesPath, finalMapName), mapOut.text, 'utf-8');
  }

  const finalPath = path.join(ctx.bundlesPath, finalFileName);
  await fs.writeFile(finalPath, code, 'utf-8');

  const rawSize = Buffer.byteLength(code, 'utf-8');
  const hash = crypto.createHash('sha256').update(code).digest('hex');

  return {
    name: 'framework',
    file: finalFileName,
    path: finalPath,
    size: rawSize,
    hash,
    integrity: `sha256:${hash}`,
    componentCount: uniqueComponents.length,
    components: uniqueComponents.map((comp) => `Framework/Structural/${comp.name}`)
  };
}

export async function createFrameworkBundle(ctx, components) {
  return generateFrameworkBundleFile(ctx, components, 'slice-bundle.framework.js');
}
