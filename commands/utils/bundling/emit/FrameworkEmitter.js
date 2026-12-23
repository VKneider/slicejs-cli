// commands/utils/bundling/emit/FrameworkEmitter.js
import fs from 'fs-extra';
import path from 'path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import { minifyCss, minifyHtml } from '../ExternalModuleBundler.js';
import { resolveBuildTimestamp } from '../shared/identifiers.js';
import { cleanJavaScript } from '../transform/ComponentCleaner.js';
import { buildDependencyContentsSync, formatBundleFile } from './BundleEmitter.js';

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

export async function generateFrameworkBundleFile(ctx, components, fileName) {
  const componentsData = {};
  const componentsMap = await loadComponentsMap(ctx.componentsPath);
  const metadata = {
    version: '2.0.0',
    type: 'framework',
    route: null,
    bundleKey: 'framework',
    file: fileName,
    generated: resolveBuildTimestamp(),
    totalSize: components.reduce((sum, c) => sum + c.size, 0),
    componentCount: components.length,
    strategy: ctx.config.strategy,
    minified: ctx.options.minify,
    obfuscated: ctx.options.obfuscate
  };

  for (const comp of components) {
    const componentKey = `Framework/Structural/${comp.name}`;
    const fileBaseName = comp.fileName || comp.name;
    const jsPath = path.join(comp.path, `${fileBaseName}.js`);
    const jsContent = fs.readFileSync(jsPath, 'utf-8');
    const dependencyContents = buildDependencyContentsSync(jsContent, comp.path, { srcPath: ctx.srcPath });
    const cleanedJavaScript = cleanJavaScript(jsContent, comp.name, {
      sourceContext: jsPath,
      srcPath: ctx.srcPath,
      onWarning: (msg, source) => ctx.recordImportWarning(msg, source),
      classify: (imp) => ctx.classifyImport(imp),
      isExternalEnabled: ctx.isExternalDependenciesEnabled(),
      isExternalAllowed: (name) => ctx.isExternalAllowed(name)
    });

    let html = fs.existsSync(path.join(comp.path, `${fileBaseName}.html`))
      ? fs.readFileSync(path.join(comp.path, `${fileBaseName}.html`), 'utf-8')
      : null;
    let css = fs.existsSync(path.join(comp.path, `${fileBaseName}.css`))
      ? fs.readFileSync(path.join(comp.path, `${fileBaseName}.css`), 'utf-8')
      : null;
    if (ctx.options.minify) {
      if (html) html = minifyHtml(html);
      if (css) css = await minifyCss(css);
    }

    componentsData[componentKey] = {
      name: comp.name,
      category: comp.category,
      categoryType: comp.categoryType,
      isFramework: true,
      js: cleanedJavaScript.code,
      hoistedImports: cleanedJavaScript.hoistedImports,
      hasTopLevelAwait: cleanedJavaScript.hasTopLevelAwait,
      externalDependencies: dependencyContents,
      componentDependencies: Array.from(comp.dependencies),
      html,
      css,
      size: comp.size
    };
  }

  const prelude = `const components = ${JSON.stringify(componentsMap)};`;
  const bundleContent = `${prelude}\n${formatBundleFile(componentsData, metadata, {
    srcPath: ctx.srcPath,
    onWarning: (msg, source) => ctx.recordImportWarning(msg, source)
  })}`;
  const { file, hash, rawSize } = await ctx.emitBundleArtifact(fileName, bundleContent);
  const integrity = `sha256:${hash}`;

  return {
    name: 'framework',
    file,
    size: rawSize,
    hash,
    integrity,
    componentCount: components.length,
    components: components.map((comp) => `Framework/Structural/${comp.name}`)
  };
}

export async function createFrameworkBundle(ctx, components) {
  const fileName = 'slice-bundle.framework.js';
  return generateFrameworkBundleFile(ctx, components, fileName);
}
