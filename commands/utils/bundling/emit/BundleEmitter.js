// commands/utils/bundling/emit/BundleEmitter.js
import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import { minifyCss, minifyHtml } from '../ExternalModuleBundler.js';
import {
  classFactoryName,
  dedupeComponentsByName,
  getDependencyDefaultFallbackKey,
  indentCodeBlock,
  routeToFileName,
  sortComponentsByName,
  toSafeIdentifier
} from '../shared/identifiers.js';
import {
  assertNoDependencyCycles,
  sortDependencyModulesTopologically
} from '../shared/graphUtils.js';
import {
  analyzeBareImports,
  analyzeDependencies,
  validateHoistedImportCollisions
} from '../transform/ImportRewriter.js';
import { transformDependencyContent } from '../transform/ExportRewriter.js';
import { cleanJavaScript } from '../transform/ComponentCleaner.js';

export function getBundleDependencyResolverLines() {
  return [
    "const __sliceSharedDeps = typeof window !== 'undefined' ? (window.__SLICE_SHARED_DEPS__ || {}) : {};",
    'const __sliceResolveBundleDependency = (depName) => Object.prototype.hasOwnProperty.call(__sliceSharedDeps, depName) ? __sliceSharedDeps[depName] : SLICE_BUNDLE_DEPENDENCIES[depName];'
  ];
}

export function getDefaultExportResolverLines() {
  return [
    'const __sliceDefaultExportWarningDeps = new Set();',
    "const __sliceDefaultExportPreferredKeys = ['module', 'exports', 'purify'];",
    'const __sliceDeterministicKeyCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);',
    'function __sliceResolveDefaultExport(dep, depName, preferredKey) {',
    '  if (dep?.default !== undefined) return dep.default;',
    "  if (dep === null || (typeof dep !== 'object' && typeof dep !== 'function')) return dep;",
    "  if (preferredKey && preferredKey !== 'default' && preferredKey !== '__esModule' && Object.prototype.hasOwnProperty.call(dep, preferredKey)) return dep[preferredKey];",
    "  const keys = Object.keys(dep).filter((key) => key !== 'default' && key !== '__esModule');",
    '  if (keys.length === 1) return dep[keys[0]];',
    '  if (keys.length > 1) {',
    '    const preferredMatches = __sliceDefaultExportPreferredKeys.filter((key) => keys.includes(key));',
    '    if (preferredMatches.length === 1) return dep[preferredMatches[0]];',
    '    const sortedKeys = [...keys].sort(__sliceDeterministicKeyCompare);',
    '    const fallbackKey = sortedKeys[0];',
    '    const warningDepName = depName || "<unknown dependency>";',
    '    if (!__sliceDefaultExportWarningDeps.has(warningDepName)) {',
    '      __sliceDefaultExportWarningDeps.add(warningDepName);',
    '      console.warn(`[Slice.js bundler] Ambiguous default export resolution for "${warningDepName}". Falling back to "${fallbackKey}". Keys: ${sortedKeys.join(\', \')}`);',
    '    }',
    '    return dep[fallbackKey];',
    '  }',
    '  return dep;',
    '}'
  ];
}

export function getDependencyExportVariableNames(dependencyModules = []) {
  return (dependencyModules || []).map((_, index) => `__sliceDepExports${index}`);
}

export function collectDependencyModules(componentsData) {
  const modules = new Map();
  Object.values(componentsData).forEach((component) => {
    Object.entries(component.externalDependencies || {}).forEach(([name, entry]) => {
      if (modules.has(name)) return;
      const content = typeof entry === 'string' ? entry : entry.content;
      modules.set(name, { name, content });
    });
  });
  return Array.from(modules.values());
}

export function collectDependencyModulesFromComponents(components = []) {
  const modules = new Map();
  for (const component of components || []) {
    const externalDependencies = component.externalDependencies || {};
    for (const [moduleName, entry] of Object.entries(externalDependencies)) {
      if (modules.has(moduleName)) continue;
      // External (node_modules) modules carry no inline content — they are
      // emitted from the pre-bundled esbuild expression keyed by bare name.
      if (entry && typeof entry === 'object' && entry.external) {
        modules.set(moduleName, { name: moduleName, external: true, content: null, moduleImports: [] });
        continue;
      }
      const content = typeof entry === 'string' ? entry : entry?.content;
      if (!content) continue;
      const moduleImports = (entry && typeof entry === 'object' ? entry.moduleImports : null) || [];
      modules.set(moduleName, { name: moduleName, content, moduleImports });
    }
  }
  return Array.from(modules.values());
}

export function buildDependencyBindings(externalDependencies, options = {}) {
  const lines = [];
  Object.entries(externalDependencies).forEach(([name, entry]) => {
    const bindings = typeof entry === 'string' ? [] : entry.bindings || [];
    const depVar = options.preferShared
      ? `__sliceResolveBundleDependency(${JSON.stringify(name)})`
      : `SLICE_BUNDLE_DEPENDENCIES[${JSON.stringify(name)}]`;

    bindings.forEach((binding) => {
      if (!binding?.localName) return;
      if (binding.type === 'default') {
        const preferredKey = getDependencyDefaultFallbackKey(name);
        lines.push(`const ${binding.localName} = __sliceResolveDefaultExport(${depVar}, ${JSON.stringify(name)}, ${JSON.stringify(preferredKey)});`);
      }
      if (binding.type === 'named') {
        lines.push(`const ${binding.localName} = ${depVar}.${binding.importedName};`);
      }
      if (binding.type === 'namespace') {
        lines.push(`const ${binding.localName} = ${depVar};`);
      }
    });
  });

  return lines.join('\n');
}

export function buildV2DependencyModuleBlockFromModules(modules = [], options = {}) {
  const omittedDependencies = options.omittedDependencies instanceof Set
    ? options.omittedDependencies
    : new Set(options.omittedDependencies || []);
  const externalModulesByName = options.externalModulesByName || new Map();
  const srcPath = options.srcPath || '';
  const onWarning = options.onWarning || null;
  const emittedModules = modules.filter((module) => !omittedDependencies.has(module.name));

  // A cycle has no topological order, and this emission strategy cannot
  // reproduce ESM's live bindings, so it must be reported rather than emitted.
  assertNoDependencyCycles(emittedModules);

  // Emit in topological order so a module is registered before any module
  // that depends on it (its transitive imports resolve at IIFE-eval time).
  const filteredModules = sortDependencyModulesTopologically(emittedModules);

  const moduleLines = [];
  let helperUsesDefaultResolver = false;
  let helperUsesSharedResolver = false;
  let helperUsesLocalRegistry = false;

  filteredModules.forEach((module, index) => {
    if (module.external) {
      const expression = externalModulesByName.get(module.name);
      moduleLines.push(`// External dependency: ${module.name}`);
      if (expression) {
        moduleLines.push(`SLICE_BUNDLE_DEPENDENCIES[${JSON.stringify(module.name)}] = ${expression};`);
      } else {
        moduleLines.push(`SLICE_BUNDLE_DEPENDENCIES[${JSON.stringify(module.name)}] = {};`);
      }
      helperUsesLocalRegistry = true;
      return;
    }

    const exportVar = `__sliceDepExports${index}`;
    const specifierToKey = new Map(
      (module.moduleImports || [])
        .filter((mi) => mi.specifier && mi.depName)
        .map((mi) => [mi.specifier, mi.depName])
    );
    const handledSpecifiers = new Set(
      (module.moduleImports || [])
        .map((mi) => (mi.external ? mi.depName : mi.specifier))
        .filter((specifier) => typeof specifier === 'string')
    );
    const transformedContent = transformDependencyContent(module.content, '__sliceExports', module.name, {
      srcPath,
      onWarning,
      preferShared: !!options.includeSharedResolver,
      specifierToKey,
      handledSpecifiers
    });
    const importBindings = buildDependencyBindings(
      Object.fromEntries(
        (module.moduleImports || [])
          .filter((mi) => mi.bindings && mi.bindings.length)
          .map((mi) => [mi.depName, { bindings: mi.bindings }])
      ),
      { preferShared: !!options.includeSharedResolver }
    );
    if (importBindings.includes('__sliceResolveDefaultExport(')) {
      helperUsesDefaultResolver = true;
    }
    if (
      importBindings.includes('__sliceResolveBundleDependency(') ||
      transformedContent.includes('__sliceResolveBundleDependency(')
    ) {
      helperUsesSharedResolver = true;
    }
    const body = transformedContent.trim();
    moduleLines.push(`const ${exportVar} = (() => {`);
    moduleLines.push('const __sliceExports = {};');
    if (importBindings) moduleLines.push(importBindings);
    if (body) moduleLines.push(body);
    moduleLines.push('return __sliceExports;');
    moduleLines.push('})();');
    moduleLines.push(`SLICE_BUNDLE_DEPENDENCIES[${JSON.stringify(module.name)}] = ${exportVar};`);
    helperUsesLocalRegistry = true;
  });

  const needsDefaultResolver = options.needsDefaultExportResolver !== undefined
    ? (options.needsDefaultExportResolver || helperUsesDefaultResolver)
    : (options.alwaysIncludeDefaultExportResolver !== false ? true : helperUsesDefaultResolver);
  const needsSharedResolver = !!options.includeSharedResolver && (
    options.needsSharedResolver !== undefined
      ? (options.needsSharedResolver || helperUsesSharedResolver)
      : true
  );
  const needsLocalRegistry = Boolean(
    options.alwaysDeclareRegistry ||
    helperUsesLocalRegistry ||
    needsSharedResolver ||
    options.needsLocalRegistry
  );

  const lines = [];
  if (needsLocalRegistry) {
    lines.push('const SLICE_BUNDLE_DEPENDENCIES = {};');
  }
  if (needsDefaultResolver) {
    lines.push(...getDefaultExportResolverLines());
  }
  if (needsSharedResolver) {
    lines.push(...getBundleDependencyResolverLines());
  }
  lines.push(...moduleLines);

  return lines.join('\n');
}

export function buildV2DependencyModuleBlock(components, options = {}) {
  const modules = collectDependencyModulesFromComponents(components);
  return buildV2DependencyModuleBlockFromModules(modules, options);
}

export function generateVendorChunkContent(bundleKey, selectedModules = [], externalModulesByName = new Map(), options = {}) {
  const dependencyModuleBlock = buildV2DependencyModuleBlockFromModules(selectedModules, {
    ...options,
    externalModulesByName,
    alwaysDeclareRegistry: true,
    alwaysIncludeDefaultExportResolver: false
  });
  const metadata = {
    version: '2',
    bundleKey,
    type: 'vendor-shared',
    registerVendorSharedDependencies: true,
    routes: [],
    componentCount: 0,
    dependencyCount: selectedModules.length
  };

  return `export const SLICE_BUNDLE_META = ${JSON.stringify(metadata, null, 2)};\n\n${dependencyModuleBlock}\n\nexport async function registerAll() {\n  return SLICE_BUNDLE_DEPENDENCIES;\n}\n`;
}

export function generateVendorSharedDependencyBundleContent(vendorShared, externalModulesByName, sharedDependencySet = new Set(), options = {}) {
  const selectedModules = Array.from(sharedDependencySet)
    .sort((a, b) => a.localeCompare(b))
    .map((dependencyName) => {
      const usageEntry = vendorShared.dependencyUsage.get(dependencyName);
      const collectedEntry = vendorShared.dependencyModules.get(dependencyName);
      const content = usageEntry?.content || collectedEntry?.content || '';
      const external = !!(usageEntry?.external || collectedEntry?.external);
      const moduleImports = usageEntry?.moduleImports || collectedEntry?.moduleImports || [];
      return { name: dependencyName, content, external, moduleImports };
    })
    .filter((entry) => !!entry.content);

  return generateVendorChunkContent('vendor-shared', selectedModules, externalModulesByName, options);
}

export function generateIsolatedVendorBundleContent(vendorEntry, vendorShared, externalModulesByName, options = {}) {
  const depName = vendorEntry?.depName;
  const usageEntry = vendorShared?.dependencyUsage?.get(depName);
  const collectedEntry = vendorShared?.dependencyModules?.get(depName);
  const content = usageEntry?.content || collectedEntry?.content || externalModulesByName?.get(depName) || '';
  const selectedModules = content
    ? [{ name: depName, content, external: true, moduleImports: [] }]
    : [];

  return generateVendorChunkContent(vendorEntry.key, selectedModules, externalModulesByName, options);
}

export function buildDependencyModuleBlock(componentsData, options = {}) {
  const dependencyModules = collectDependencyModules(componentsData);
  const lines = [
    'const SLICE_BUNDLE_DEPENDENCIES = {};',
    ...getDefaultExportResolverLines()
  ];
  if (dependencyModules.length === 0) {
    return `${lines.join('\n')}`;
  }

  dependencyModules.forEach((module, index) => {
    const exportVar = `__sliceDepExports${index}`;
    const content = transformDependencyContent(module.content, '__sliceExports', module.name, options);
    const body = content.trim();
    lines.push(`// Dependency: ${module.name}`);
    lines.push(`const ${exportVar} = (() => {`);
    lines.push('const __sliceExports = {};');
    if (body) lines.push(body);
    lines.push('return __sliceExports;');
    lines.push('})();');
    lines.push(`SLICE_BUNDLE_DEPENDENCIES[${JSON.stringify(module.name)}] = ${exportVar};`);
  });

  return `${lines.join('\n')}`;
}

export function buildComponentBundleBlock(componentsData) {
  const componentEntries = [];
  const componentDefs = [];
  const frameworkEntries = [];

  Object.entries(componentsData).forEach(([name, data]) => {
    const classVar = toSafeIdentifier(name);
    const bindings = buildDependencyBindings(data.externalDependencies || {});

    componentDefs.push(`const ${classVar} = (() => {\n${bindings}\n${data.js}\nreturn ${name};\n})();`);

    if (data.isFramework) {
      frameworkEntries.push(`${JSON.stringify(data.name)}: ${classVar}`);
    }

    componentEntries.push(
      `${JSON.stringify(name)}: {\n` +
        `  name: ${JSON.stringify(data.name)},\n` +
        `  category: ${JSON.stringify(data.category)},\n` +
        `  categoryType: ${JSON.stringify(data.categoryType)},\n` +
        `  componentDependencies: ${JSON.stringify(data.componentDependencies)},\n` +
        `  html: ${JSON.stringify(data.html)},\n` +
        `  css: ${JSON.stringify(data.css)},\n` +
        `  size: ${JSON.stringify(data.size)},\n` +
        `  class: ${classVar}\n` +
      `}`
    );
  });

  const frameworkBlock = frameworkEntries.length > 0
    ? `const SLICE_FRAMEWORK_CLASSES = {\n${frameworkEntries.join(',\n')}\n};\nwindow.SLICE_FRAMEWORK_CLASSES = SLICE_FRAMEWORK_CLASSES;`
    : '';

  return `${componentDefs.join('\n\n')}\n\nconst SLICE_BUNDLE_COMPONENTS = {\n${componentEntries.join(',\n')}\n};\n${frameworkBlock}`;
}

export function formatBundleFile(componentsData, metadata, options = {}) {
  const integrityPayload = {
    metadata: {
      ...metadata,
      generated: 'static'
    },
    components: Object.fromEntries(
      Object.entries(componentsData).map(([name, data]) => [
        name,
        {
          name: data.name,
          category: data.category,
          categoryType: data.categoryType,
          componentDependencies: data.componentDependencies
        }
      ])
    )
  };
  const integrity = `sha256:${crypto
    .createHash('sha256')
    .update(JSON.stringify(integrityPayload))
    .digest('hex')}`;

  const dependencyModules = collectDependencyModules(componentsData);
  const frameworkComponentKeys = Object.keys(componentsData || {});
  const frameworkClassIdentifiers = frameworkComponentKeys.map((key) => toSafeIdentifier(key));
  const frameworkReservedIdentifiers = new Set([
    'SLICE_BUNDLE',
    'SLICE_BUNDLE_COMPONENTS',
    'SLICE_BUNDLE_DEPENDENCIES',
    'SLICE_FRAMEWORK_CLASSES',
    ...frameworkClassIdentifiers,
    ...getDependencyExportVariableNames(dependencyModules)
  ]);
  const rawHoistedImports = Object.values(componentsData || {})
    .flatMap((component) => component?.hoistedImports || [])
    .map((statement) => String(statement).trim())
    .filter(Boolean);
  validateHoistedImportCollisions(rawHoistedImports, frameworkReservedIdentifiers);
  const hoistedImportBlock = Array.from(new Set(rawHoistedImports)).join('\n');

  const dependencyBlock = buildDependencyModuleBlock(componentsData, options);
  const componentBlock = buildComponentBundleBlock(componentsData);

  return `${hoistedImportBlock}${hoistedImportBlock ? '\n\n' : ''}/**
 * Slice.js Bundle
 * Type: ${metadata.type}
 * Generated: ${metadata.generated}
 * Strategy: ${metadata.strategy}
 * Components: ${metadata.componentCount}
 * Total Size: ${(metadata.totalSize / 1024).toFixed(1)} KB
 */

${dependencyBlock}
${componentBlock}

export const SLICE_BUNDLE = {
  metadata: ${JSON.stringify({ ...metadata, integrity }, null, 2)},
  components: SLICE_BUNDLE_COMPONENTS
};

// Auto-registration of components
if (window.slice && window.slice.controller) {
  slice.controller.registerBundle(SLICE_BUNDLE);
}
`;
}

export async function buildDependencyContents(jsContent, componentPath, options = {}) {
  const srcPath = options.srcPath || '';
  const isExternalEnabled = options.isExternalEnabled !== undefined ? options.isExternalEnabled : true;
  const isExternalAllowed = options.isExternalAllowed || (() => true);
  const dependencyContents = {};
  const visited = new Set();

  const resolveModule = async (content, basePath) => {
    const consumerImports = [];

    if (isExternalEnabled) {
      for (const bare of analyzeBareImports(content, { isExternalAllowed })) {
        consumerImports.push({ depName: bare.name, bindings: bare.bindings || [], external: true });
        if (!dependencyContents[bare.name]) {
          dependencyContents[bare.name] = { external: true, bindings: [], needsDefault: false };
        }
        dependencyContents[bare.name].needsDefault =
          dependencyContents[bare.name].needsDefault || bare.needsDefault;
      }
    }

    for (const dep of analyzeDependencies(content, basePath)) {
      const depName = path.relative(srcPath, dep.path).replace(/\\/g, '/');
      consumerImports.push({ depName, bindings: dep.bindings || [], specifier: dep.specifier });

      if (visited.has(depName)) continue;
      visited.add(depName);

      try {
        const depContent = await fs.readFile(dep.path, 'utf-8');
        const moduleImports = await resolveModule(depContent, path.dirname(dep.path));
        dependencyContents[depName] = { content: depContent, bindings: [], moduleImports };
      } catch (error) {
        console.warn(`Warning: Could not read dependency ${dep.path}:`, error.message);
      }
    }

    return consumerImports;
  };

  const directImports = await resolveModule(jsContent, componentPath);
  for (const { depName, bindings, external } of directImports) {
    const entry = dependencyContents[depName];
    if (!entry) continue;
    if (external) {
      entry.bindings = (entry.bindings || []).concat(bindings || []);
    } else {
      entry.bindings = bindings;
    }
  }

  return dependencyContents;
}

export function buildDependencyContentsSync(jsContent, componentPath, options = {}) {
  const srcPath = options.srcPath || '';
  const dependencies = analyzeDependencies(jsContent, componentPath);
  const dependencyContents = {};

  for (const dep of dependencies) {
    const depPath = dep.path;
    try {
      const depContent = fs.readFileSync(depPath, 'utf-8');
      const depName = path
        .relative(srcPath, depPath)
        .replace(/\\/g, '/');
      dependencyContents[depName] = {
        content: depContent,
        bindings: dep.bindings || []
      };
    } catch (error) {
      console.warn(`Warning: Could not read dependency ${depPath}:`, error.message);
    }
  }

  return dependencyContents;
}

export function generateBundleFileContent(fileName, type, components, routePath = null, bundleKeyOverride = null, options = {}) {
  const uniqueComponents = dedupeComponentsByName(components || []);
  const vendorShared = options.vendorShared || { criticalUsesShared: false, sharedDependencySet: new Set() };

  const bundleKey = type === 'critical'
    ? 'critical'
    : type === 'framework'
      ? 'framework'
      : routeToFileName(
          bundleKeyOverride
            || routePath
            || fileName.replace('slice-bundle.', '').replace('.js', '')
        );

  const dependencyModules = collectDependencyModulesFromComponents(uniqueComponents);
  const isRouteBundle = type === 'route';
  const usesVendorShared = isRouteBundle || (type === 'critical' && vendorShared.criticalUsesShared);

  // Determine which runtime helpers this bundle actually uses so pure view
  // bundles avoid emitting unused ~800 B dependency-resolver boilerplate.
  let hasAnyComponentBinding = false;
  let hasDefaultComponentBinding = false;
  let componentReferencesLocalRegistry = false;
  for (const component of uniqueComponents) {
    if (typeof component.js === 'string' && component.js.includes('SLICE_BUNDLE_DEPENDENCIES')) {
      componentReferencesLocalRegistry = true;
    }
    for (const entry of Object.values(component.externalDependencies || {})) {
      const bindings = typeof entry === 'string' ? [] : entry?.bindings || [];
      if (bindings.length > 0) hasAnyComponentBinding = true;
      if (bindings.some((b) => b?.type === 'default')) hasDefaultComponentBinding = true;
    }
  }

  let omittedDependencies = null;
  if (usesVendorShared) {
    const omitted = new Set(vendorShared.sharedDependencySet || []);
    for (const dep of vendorShared.extractedDependencySet || []) {
      omitted.add(dep);
    }
    omittedDependencies = omitted;
  }

  const dependencyModuleBlock = buildV2DependencyModuleBlock(uniqueComponents, {
    ...options,
    includeSharedResolver: usesVendorShared,
    omittedDependencies,
    needsDefaultExportResolver: hasDefaultComponentBinding,
    needsSharedResolver: usesVendorShared && hasAnyComponentBinding,
    needsLocalRegistry: hasAnyComponentBinding || componentReferencesLocalRegistry
  });
  const rawHoistedImports = uniqueComponents
    .flatMap((component) => component.hoistedImports || [])
    .map((statement) => String(statement).trim())
    .filter(Boolean);
  const reservedIdentifiers = new Set([
    'SLICE_BUNDLE_META',
    'SLICE_BUNDLE_DEPENDENCIES',
    ...uniqueComponents.map((component) => classFactoryName(component.name)),
    ...uniqueComponents.map((component) => `__templateElement_${toSafeIdentifier(component.name)}`),
    ...getDependencyExportVariableNames(dependencyModules)
  ]);
  validateHoistedImportCollisions(rawHoistedImports, reservedIdentifiers);
  const hoistedImports = Array.from(new Set(rawHoistedImports));
  const hoistedImportBlock = hoistedImports.join('\n');

  const classFactoryDefinitions = uniqueComponents
    .map((component) => {
      const factoryName = classFactoryName(component.name);
      const dependencyBindings = buildDependencyBindings(component.externalDependencies || {}, {
        preferShared: usesVendorShared
      });
      const body = component.js && component.js.trim()
        ? component.js
        : `return window[${JSON.stringify(component.name)}];`;
      const bodyWithBindings = dependencyBindings
        ? `${dependencyBindings}\n${body}`
        : body;
      const arrow = component.hasTopLevelAwait ? 'async () =>' : '() =>';
      return `const ${factoryName} = ${arrow} {\n${indentCodeBlock(bodyWithBindings, 2)}\n};`;
    })
    .join('\n\n');

  const templateDeclarations = uniqueComponents
    .map((component) => {
      const templateVarName = `__templateElement_${toSafeIdentifier(component.name)}`;
      return `const ${templateVarName} = document.createElement('template');\n${templateVarName}.innerHTML = ${JSON.stringify(component.html || '')};`;
    })
    .join('\n');

  const classRegistrations = uniqueComponents
    .map((component) => {
      const componentName = JSON.stringify(component.name);
      const call = component.hasTopLevelAwait
        ? `await ${classFactoryName(component.name)}()`
        : `${classFactoryName(component.name)}()`;
      return `  if (!controller.classes.has(${componentName})) {\n    controller.classes.set(${componentName}, ${call});\n  }`;
    })
    .join('\n');

  const templateRegistrations = uniqueComponents
    .map((component) => {
      const componentName = JSON.stringify(component.name);
      const templateVarName = `__templateElement_${toSafeIdentifier(component.name)}`;
      return `  if (!controller.templates.has(${componentName})) {\n    controller.templates.set(${componentName}, ${templateVarName});\n  }`;
    })
    .join('\n');

  const cssRegistrationInit = uniqueComponents.length
    ? `  if (!stylesManager.__sliceRegisteredComponentStyles) {\n    stylesManager.__sliceRegisteredComponentStyles = new Set();\n  }`
    : '';

  const cssRegistrations = uniqueComponents
    .map((component) => {
      const componentName = JSON.stringify(component.name);
      return `  if (!stylesManager.__sliceRegisteredComponentStyles.has(${componentName})) {\n    stylesManager.registerComponentStyles(${componentName}, ${JSON.stringify(component.css || '')});\n    stylesManager.__sliceRegisteredComponentStyles.add(${componentName});\n  }`;
    })
    .join('\n');

  const categoryRegistrations = uniqueComponents
    .map((component) => {
      const componentName = JSON.stringify(component.name);
      return `  if (!controller.componentCategories.has(${componentName})) {\n    controller.componentCategories.set(${componentName}, ${JSON.stringify(component.category)});\n  }`;
    })
    .join('\n');

  const metadata = {
    version: '2',
    bundleKey,
    type,
    routes: routePath ? [routePath] : [],
    componentCount: uniqueComponents.length
  };

  const sections = [];
  if (hoistedImportBlock) sections.push(hoistedImportBlock);
  sections.push(`export const SLICE_BUNDLE_META = ${JSON.stringify(metadata, null, 2)};`);
  if (dependencyModuleBlock) sections.push(dependencyModuleBlock);
  if (classFactoryDefinitions) sections.push(classFactoryDefinitions);
  if (templateDeclarations) sections.push(templateDeclarations);
  sections.push(
    `export async function registerAll(controller, stylesManager) {\n${classRegistrations}\n${templateRegistrations}\n${cssRegistrationInit}${cssRegistrationInit ? '\n' : ''}${cssRegistrations}\n${categoryRegistrations}\n}\n`
  );

  return sections.join('\n\n');
}

export async function generateBundleContent(components, type, routePath, bundleKey, fileName, options = {}) {
  const bundleComponents = [];
  const uniqueComponents = dedupeComponentsByName(components || []);

  for (const comp of uniqueComponents) {
    const fileBaseName = comp.fileName || comp.name;
    const jsPath = path.join(comp.path, `${fileBaseName}.js`);
    const jsContent = await fs.readFile(jsPath, 'utf-8');

    let htmlContent = null;
    let cssContent = null;

    const htmlPath = path.join(comp.path, `${fileBaseName}.html`);
    const cssPath = path.join(comp.path, `${fileBaseName}.css`);

    if (await fs.pathExists(htmlPath)) {
      htmlContent = await fs.readFile(htmlPath, 'utf-8');
      if (options.minify) {
        htmlContent = minifyHtml(htmlContent);
      }
    }

    if (await fs.pathExists(cssPath)) {
      cssContent = await fs.readFile(cssPath, 'utf-8');
      if (options.minify) {
        cssContent = await minifyCss(cssContent);
      }
    }

    const cleanedJavaScript = cleanJavaScript(jsContent, comp.name, {
      sourceContext: jsPath,
      srcPath: options.srcPath,
      onWarning: options.onWarning,
      classify: options.classify,
      isExternalEnabled: options.isExternalEnabled,
      isExternalAllowed: options.isExternalAllowed
    });

    const externalDependencies = await buildDependencyContents(jsContent, comp.path, {
      srcPath: options.srcPath,
      isExternalEnabled: options.isExternalEnabled,
      isExternalAllowed: options.isExternalAllowed
    });

    bundleComponents.push({
      name: comp.name,
      category: comp.category,
      categoryType: comp.categoryType,
      js: cleanedJavaScript.code,
      hoistedImports: cleanedJavaScript.hoistedImports,
      hasTopLevelAwait: cleanedJavaScript.hasTopLevelAwait,
      html: htmlContent,
      css: cssContent,
      externalDependencies,
      size: comp.size
    });
  }

  return generateBundleFileContent(
    fileName,
    type,
    sortComponentsByName(bundleComponents),
    routePath,
    bundleKey,
    options
  );
}
