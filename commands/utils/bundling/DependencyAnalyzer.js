// cli/utils/bundling/DependencyAnalyzer.js
import fs from 'fs-extra';
import path from 'path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import { getSrcPath, getComponentsJsPath, getConfigPath, getPath, joinRoot } from '../PathHelper.js';

export default class DependencyAnalyzer {
  static DEVTOOLS_COMPONENTS = new Set([
    'Debugger',
    'DevDock',
    'EventManagerDebugger',
    'ContextManagerDebugger',
    'TranslatorDebugger',
    'LeakInspector',
    'LogViewer'
  ]);

  constructor(moduleUrl, options = {}) {
    this.moduleUrl = moduleUrl;
    this.projectRoot = options.projectRoot || null;
    this.silent = Boolean(options.silent);
    this.includeDevtools = Boolean(options.includeDevtools);
    this.includeFramework = options.includeFramework !== false;
    this.allowMissingRoutes = Boolean(options.allowMissingRoutes);
    this.componentsPath = path.dirname(getComponentsJsPath(moduleUrl, this.projectRoot));
    this.frameworkComponentsPath = this.projectRoot
      ? joinRoot(this.projectRoot, 'node_modules', 'slicejs-web-framework', 'Slice', 'Components', 'Structural')
      : getPath(moduleUrl, 'node_modules', 'slicejs-web-framework', 'Slice', 'Components', 'Structural');
    this.routesPath = this.projectRoot
      ? joinRoot(this.projectRoot, 'src', 'routes.js')
      : getSrcPath(moduleUrl, 'routes.js');

    // Analysis storage
    this.components = new Map();
    this.routes = new Map();
    this.dependencyGraph = new Map();
    this.warnings = [];

    // Dynamic slice.build() calls found while parsing component files. They are
    // collected and reported as one line instead of one warning per call.
    this.dynamicBuildCalls = [];
    this.dynamicBuildKeys = new Set();
  }

  recordWarning({ code = 'bundle.analysis-warning', file = null, line = null, component = null, message, fix = null }) {
    this.warnings.push({
      severity: 'warning',
      code,
      file,
      line,
      component,
      prop: null,
      message,
      fix
    });
    if (!this.silent) {
      console.warn(message);
    }
  }

  /**
   * Executes complete project analysis
   */
  async analyze() {

    // 1. Load component configuration
    await this.loadComponentsConfig();

    // 2. Analyze component files
    await this.analyzeComponents();
    if (this.includeFramework) {
      await this.analyzeFrameworkComponents();
    }

    // 3. Load and analyze routes
    await this.analyzeRoutes();

    // 4. Build dependency graph
    this.buildDependencyGraph();

    // 5. Calculate metrics
    const metrics = this.calculateMetrics();

    return {
      components: Array.from(this.components.values()),
      routes: Array.from(this.routes.values()),
      dependencyGraph: this.dependencyGraph,
      routeGroups: this.routeGroups,
      metrics,
      warnings: this.warnings,
      dynamicBuildCalls: this.dynamicBuildCalls
    };
  }

  /**
   * Reports every dynamic `slice.build()` call as one line. They are valid at
   * runtime but cannot be linked into a bundle, so they used to produce one long
   * warning per call and drown the build result.
   */
  reportDynamicBuildWarnings() {
    if (this.dynamicBuildCalls.length === 0) return;

    const count = this.dynamicBuildCalls.length;
    const plural = count === 1 ? '' : 's';
    const locations = this.dynamicBuildCalls
      .map(({ file, line }) => `${file}${line ? `:${line}` : ''}`)
      .join(', ');

    const message =
      `! ${count} dynamic slice.build() call${plural} cannot be bundled (runtime-only): ${locations}. ` +
      'Use a string literal or a resolvable constant to bundle them.';

    this.recordWarning({
      code: 'bundle.dynamic-build',
      file: this.dynamicBuildCalls[0]?.file || null,
      line: this.dynamicBuildCalls[0]?.line ?? null,
      message,
      fix: 'Replace dynamic slice.build(expr) names with string literals or top-level constants so they are included in production bundles.'
    });
  }

  /**
   * Loads component configuration from components.js
   */
  async loadComponentsConfig() {
    const componentsConfigPath = path.join(this.componentsPath, 'components.js');
    const configPath = getConfigPath(this.moduleUrl, this.projectRoot);
    let sliceConfig = {};

    if (!await fs.pathExists(componentsConfigPath)) {
      throw new Error('components.js not found');
    }

    if (await fs.pathExists(configPath)) {
      try {
        sliceConfig = await fs.readJson(configPath);
      } catch (error) {
        console.warn('Warning: Could not read sliceConfig.json for component paths:', error.message);
      }
    }

    // Read and parse components.js
    const content = await fs.readFile(componentsConfigPath, 'utf-8');

    const config = this.parseComponentsConfig(content);

    // Group components by category
    const categoryMap = new Map();

    // Build category map from component assignments
    for (const [componentName, categoryName] of Object.entries(config)) {
      if (!categoryMap.has(categoryName)) {
        categoryMap.set(categoryName, []);
      }
      categoryMap.get(categoryName).push(componentName);
    }

    // Process each category
    for (const [categoryName, componentList] of categoryMap) {
      const configCategory = sliceConfig?.paths?.components?.[categoryName];

      // Determine category type based on config or category name
      let categoryType = configCategory?.type || 'Visual';
      if (categoryName === 'Service') categoryType = 'Service';
      if (categoryName === 'AppComponents') categoryType = 'Visual'; // AppComponents are visual

      // Resolve category path from config if available
      let categoryPath = path.join(this.componentsPath, categoryName);
      if (configCategory?.path) {
        categoryPath = this.projectRoot
          ? joinRoot(this.projectRoot, 'src', configCategory.path)
          : getSrcPath(this.moduleUrl, configCategory.path);
      }

      if (await fs.pathExists(categoryPath)) {
        const files = await fs.readdir(categoryPath);

        for (const file of files) {
          const componentPath = path.join(categoryPath, file);
          const stat = await fs.stat(componentPath);

          if (stat.isDirectory() && componentList.includes(file)) {
            this.components.set(file, {
              name: file,
              category: categoryName,
              categoryType: categoryType,
              path: componentPath,
              dependencies: new Set(),
              multiRouteTargets: [],
              usedBy: new Set(),
              routes: new Set(),
              size: 0
            });
          }
        }
      }
    }
  }

  /**
   * Parses components.js safely using AST (no eval).
   * @param {string} content
   * @returns {Record<string, string>}
   */
  parseComponentsConfig(content) {
    try {
      const ast = parse(content, {
        sourceType: 'module',
        plugins: ['jsx']
      });

      let componentsNode = null;

      traverse.default(ast, {
        VariableDeclarator(path) {
          if (path.node.id?.type === 'Identifier' && path.node.id.name === 'components') {
            componentsNode = path.node.init;
            path.stop();
          }
        }
      });

      if (!componentsNode || componentsNode.type !== 'ObjectExpression') {
        throw new Error('components object not found');
      }

      const config = {};
      for (const prop of componentsNode.properties) {
        if (prop.type !== 'ObjectProperty') continue;

        const key = this.extractStringValue(prop.key);
        const value = this.extractStringValue(prop.value);

        if (!key || !value) {
          throw new Error('Invalid components entry');
        }

        config[key] = value;
      }

      return config;
    } catch (error) {
      throw new Error(`Could not parse components.js: ${error.message}`, { cause: error });
    }
  }


  /**
   * Extracts string values from AST nodes.
   * @param {object} node
   * @returns {string|null}
   */
  extractStringValue(node) {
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

  /**
   * Analyzes each component's files
   */
  async analyzeComponents() {
    for (const [name, component] of this.components) {
      const jsFile = path.join(component.path, `${name}.js`);

      if (!await fs.pathExists(jsFile)) continue;

      // Read JavaScript file
      const content = await fs.readFile(jsFile, 'utf-8');

      // Calculate size. `size` is the whole component folder (used for stats);
      // `codeSize` is only the code that actually goes into a bundle (js/html/css),
      // which is what bundle budgeting must use — a large non-code asset in the
      // folder (image, demo dataset) must not inflate a bundle's budgeted size.
      const sizes = await this.calculateComponentSize(component.path);
      component.size = sizes.total;
      component.codeSize = sizes.code;

      // Parse and extract dependencies (MultiRoute path→component targets are
      // recorded separately so lazy sub-views are not hoisted as eager shell deps).
      component.multiRouteTargets = [];
      component.dependencies = await this.extractDependencies(content, jsFile, component.multiRouteTargets);
    }
  }

  async analyzeFrameworkComponents() {
    if (!await fs.pathExists(this.frameworkComponentsPath)) {
      return;
    }
    const frameworkConfigPath = getConfigPath(this.moduleUrl, this.projectRoot);
    let frameworkConfig = {};
    try {
      frameworkConfig = await fs.readJson(frameworkConfigPath);
    } catch (error) {
      console.warn('Warning: Could not read sliceConfig.json for framework bundling:', error.message);
    }

    const enabledStructural = this.getEnabledStructuralComponents(frameworkConfig);
    const componentEntries = await fs.readdir(this.frameworkComponentsPath);

    for (const componentName of componentEntries) {
      if (!enabledStructural.has(componentName)) {
        continue;
      }

      const componentPath = path.join(this.frameworkComponentsPath, componentName);
      const componentStat = await fs.stat(componentPath);
      if (!componentStat.isDirectory()) continue;

      const key = `Framework/Structural/${componentName}`;
      if (this.components.has(key)) continue;

      this.components.set(key, {
        name: componentName,
        category: 'Framework/Structural',
        categoryType: 'Visual',
        path: componentPath,
        dependencies: new Set(),
        usedBy: new Set(),
        routes: new Set(),
        size: 0,
        isFramework: true
      });
    }

    if (enabledStructural.has('EventManagerDebugger')) {
      this.addFrameworkFileComponent('EventManagerDebugger', 'EventManager');
    }

    if (enabledStructural.has('ContextManagerDebugger')) {
      this.addFrameworkFileComponent('ContextManagerDebugger', 'ContextManager');
    }

    if (enabledStructural.has('TranslatorDebugger')) {
      this.addFrameworkFileComponent('TranslatorDebugger', 'Translator');
    }

    if (enabledStructural.has('ThemeManager')) {
      this.addFrameworkFileComponent('ThemeManager', path.join('StylesManager', 'ThemeManager'));
    }

    if (enabledStructural.has('LogViewer')) {
      this.addFrameworkFileComponent('LogViewer', path.join('Logger', 'LogViewer'));
    }

    if (enabledStructural.has('LeakInspector')) {
      this.addFrameworkFileComponent('LeakInspector', 'LeakInspector');
    }

    if (enabledStructural.has('DevDock')) {
      this.addFrameworkFileComponent('DevDock', 'Debugger');
    }
  }

  addFrameworkFileComponent(componentName, folderName) {
    const componentPath = path.join(this.frameworkComponentsPath, folderName);
    const key = `Framework/Structural/${componentName}`;

    if (this.components.has(key)) return;

    this.components.set(key, {
      name: componentName,
      fileName: componentName,
      category: 'Framework/Structural',
      categoryType: 'Visual',
      path: componentPath,
      dependencies: new Set(),
      usedBy: new Set(),
      routes: new Set(),
      size: 0,
      isFramework: true
    });
  }

  getEnabledStructuralComponents(config) {
    // Translator is always created by Slice.js (with `enabled: false` it loads nothing and
    // slice.t() returns the key), so it ships with the core like the Router.
    const enabled = new Set(['Controller', 'Router', 'StylesManager', 'Translator']);

    if (config?.logger?.enabled) {
      enabled.add('Logger');
    }

    if (config?.events?.enabled) {
      enabled.add('EventManager');
    }

    if (config?.context?.enabled) {
      enabled.add('ContextManager');
    }

    if (config?.themeManager?.enabled) {
      enabled.add('ThemeManager');
    }

    // Dev-only Structural UI panels are gated behind `!slice.isProduction()` in
    // Slice.js and never mounted in production builds. Exclude them by default
    // unless explicitly requested via `includeDevtools: true` (--include-devtools).
    if (this.includeDevtools) {
      if (config?.logger?.ui?.enabled) {
        enabled.add('LogViewer');
      }

      if (config?.debugger?.enabled) {
        enabled.add('Debugger');
      }

      if (config?.events?.ui?.enabled) {
        enabled.add('EventManagerDebugger');
      }

      if (config?.context?.ui?.enabled) {
        enabled.add('ContextManagerDebugger');
      }

      if (config?.translator?.ui?.enabled) {
        enabled.add('TranslatorDebugger');
      }

      if (config?.debugger?.leakInspector?.enabled) {
        enabled.add('LeakInspector');
      }

      const anyDevPanel = Boolean(
        config?.debugger?.enabled ||
        config?.events?.ui?.enabled ||
        config?.context?.ui?.enabled ||
        config?.translator?.ui?.enabled ||
        config?.debugger?.leakInspector?.enabled ||
        config?.logger?.ui?.enabled
      );
      if (config?.debugger?.dock?.enabled === true || (config?.debugger?.dock?.enabled !== false && anyDevPanel)) {
        enabled.add('DevDock');
      }
    }

    return enabled;
  }

  /**
   * Extracts dependencies from a component file
   * @param {string} code
   * @param {string|null} [componentFilePath]
   * @param {Array<{ path: string, component: string }>|null} [multiRouteTargetsOut]
   */
  async extractDependencies(code, componentFilePath = null, multiRouteTargetsOut = null) {
    const dependencies = new Set();
    const seenMultiRouteTargets = new Set();
    const recordMultiRouteTarget = (routePath, componentName) => {
      if (!componentName) return;
      if (routePath && Array.isArray(multiRouteTargetsOut)) {
        const key = `${routePath}::${componentName}`;
        if (!seenMultiRouteTargets.has(key)) {
          seenMultiRouteTargets.add(key);
          multiRouteTargetsOut.push({ path: routePath, component: componentName });
        }
        return;
      }
      dependencies.add(componentName);
    };
    // `path` is shadowed by the Babel NodePath param inside visitors, so derive
    // the label here where `path` is still the node module.
    const componentLabel = componentFilePath ? path.basename(componentFilePath) : '';
    // Babel visitor methods are plain functions, so `this` is not the analyzer.
    const analyzer = this;

    const resolveRoutesArray = (node, scope) => {
      if (!node) return null;

      if (node.type === 'ArrayExpression') {
        return node;
      }

      if (node.type === 'CallExpression') {
        const calleeName = node.callee?.name || null;
        if (calleeName && node.arguments?.length) {
          const firstArg = node.arguments[0];
          const resolvedObject = resolveObjectExpression(firstArg, scope);
          if (resolvedObject) {
            return resolvedObject;
          }
        }
      }

      if (node.type === 'ObjectExpression') {
        const routesProp = node.properties.find(p => p.key?.name === 'routes');
        if (routesProp?.value) {
          return resolveRoutesArray(routesProp.value, scope);
        }
      }

      if (node.type === 'Identifier' && scope) {
        const binding = scope.getBinding(node.name);
        if (!binding) return null;
        const bindingNode = binding.path?.node;

        if (bindingNode?.type === 'VariableDeclarator') {
          const init = bindingNode.init;
          if (init?.type === 'ArrayExpression') {
            return init;
          }

          if (init?.type === 'CallExpression') {
            return resolveRoutesArray(init, binding.path.scope);
          }

          if (init?.type === 'Identifier') {
            return resolveRoutesArray(init, binding.path.scope);
          }

          if (init?.type === 'ObjectExpression') {
            return resolveRoutesArray(init, binding.path.scope);
          }

          if (init?.type === 'MemberExpression') {
            return resolveRoutesArray(init, binding.path.scope);
          }
        }

        if (bindingNode?.type === 'ImportSpecifier' || bindingNode?.type === 'ImportDefaultSpecifier') {
          const parent = binding.path.parentPath?.node;
          if (parent?.type === 'ImportDeclaration') {
            const importedName = bindingNode.type === 'ImportDefaultSpecifier'
              ? 'default'
              : bindingNode.imported?.name;
            const importedNode = resolveImportedValue(parent.source.value, importedName, componentFilePath);
            return resolveRoutesArray(importedNode, null);
          }
        }
      }

      if (node.type === 'MemberExpression' && scope) {
        const objectNode = resolveObjectExpression(node.object, scope);
        if (objectNode) {
          const propName = node.property?.name || node.property?.value;
          if (propName) {
            const prop = objectNode.properties.find(p => p.key?.name === propName || p.key?.value === propName);
            if (prop?.value) {
              return resolveRoutesArray(prop.value, scope);
            }
          }
        }
      }

      return null;
    };

    const resolveObjectExpression = (node, scope) => {
      if (!node) return null;
      if (node.type === 'ObjectExpression') return node;

      if (node.type === 'Identifier' && scope) {
        const binding = scope.getBinding(node.name);
        const bindingNode = binding?.path?.node;
        if (bindingNode?.type === 'VariableDeclarator') {
          const init = bindingNode.init;
          if (init?.type === 'ObjectExpression') {
            return init;
          }
          if (init?.type === 'Identifier') {
            return resolveObjectExpression(init, binding.path.scope);
          }
        }

        if (bindingNode?.type === 'ImportSpecifier' || bindingNode?.type === 'ImportDefaultSpecifier') {
          const parent = binding.path.parentPath?.node;
          if (parent?.type === 'ImportDeclaration') {
            const importedName = bindingNode.type === 'ImportDefaultSpecifier'
              ? 'default'
              : bindingNode.imported?.name;
            const importedNode = resolveImportedValue(parent.source.value, importedName, componentFilePath);
            return resolveObjectExpression(importedNode, null);
          }
        }
      }

      return null;
    };

    const resolveStringValue = (node, scope) => {
      if (!node) return null;
      if (node.type === 'StringLiteral') return node.value;
      if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
        return node.quasis.map(q => q.value.cooked).join('');
      }

      if (node.type === 'Identifier' && scope) {
        const binding = scope.getBinding(node.name);
        const bindingNode = binding?.path?.node;
        if (bindingNode?.type === 'VariableDeclarator') {
          return resolveStringValue(bindingNode.init, binding.path.scope);
        }

        if (bindingNode?.type === 'ImportSpecifier' || bindingNode?.type === 'ImportDefaultSpecifier') {
          const parent = binding.path.parentPath?.node;
          if (parent?.type === 'ImportDeclaration') {
            const importedName = bindingNode.type === 'ImportDefaultSpecifier'
              ? 'default'
              : bindingNode.imported?.name;
            const importedNode = resolveImportedValue(parent.source.value, importedName, componentFilePath);
            return resolveStringValue(importedNode, null);
          }
        }
      }

      if (node.type === 'MemberExpression' && scope) {
        const objectNode = resolveObjectExpression(node.object, scope);
        if (objectNode) {
          const propName = node.property?.name || node.property?.value;
          if (propName) {
            const prop = objectNode.properties.find(p => p.key?.name === propName || p.key?.value === propName);
            if (prop?.value) {
              return resolveStringValue(prop.value, scope);
            }
          }
        }
      }

      return null;
    };

    const resolveImportedValue = (importPath, importedName, fromFilePath) => {
      if (!fromFilePath) return null;

      const baseDir = path.dirname(fromFilePath);
      const resolvedPath = resolveImportPath(importPath, baseDir);
      if (!resolvedPath) {
        analyzer.recordWarning({
          code: 'bundle.multiroute-import-unresolved',
          file: fromFilePath ? path.basename(fromFilePath) : null,
          message: `Cannot resolve import "${importPath}" for MultiRoute routes in ${fromFilePath ? path.basename(fromFilePath) : 'component'}.`,
          fix: `Verify "${importPath}" resolves to a local module relative to ${fromFilePath ? path.basename(fromFilePath) : 'the component'}.`
        });
        return null;
      }

      const cacheKey = `${resolvedPath}:${importedName || 'default'}`;
      if (!resolveImportedValue.cache) {
        resolveImportedValue.cache = new Map();
      }
      if (resolveImportedValue.cache.has(cacheKey)) {
        return resolveImportedValue.cache.get(cacheKey);
      }

      try {
        const source = fs.readFileSync(resolvedPath, 'utf-8');
        const importAst = parse(source, {
          sourceType: 'module',
          plugins: ['jsx']
        });

        const topLevelBindings = new Map();
        for (const node of importAst.program.body) {
          if (node.type === 'VariableDeclaration') {
            node.declarations.forEach(decl => {
              if (decl.id?.type === 'Identifier') {
                topLevelBindings.set(decl.id.name, decl.init);
              }
            });
          }
        }

        let exportNode = null;
        for (const node of importAst.program.body) {
          if (node.type === 'ExportDefaultDeclaration' && importedName === 'default') {
            exportNode = node.declaration;
            break;
          }

          if (node.type === 'ExportNamedDeclaration') {
            if (node.declaration?.type === 'VariableDeclaration') {
              for (const decl of node.declaration.declarations) {
                if (decl.id?.name === importedName) {
                  exportNode = decl.init;
                  break;
                }
              }
            }

            if (!exportNode && node.specifiers?.length) {
              const specifier = node.specifiers.find(s => s.exported?.name === importedName);
              if (specifier && specifier.local?.name) {
                exportNode = topLevelBindings.get(specifier.local.name) || null;
              }
            }
          }

          if (exportNode) break;
        }

        if (exportNode?.type === 'Identifier') {
          exportNode = topLevelBindings.get(exportNode.name) || exportNode;
        }

        resolveImportedValue.cache.set(cacheKey, exportNode || null);
        return exportNode || null;
      } catch (error) {
        analyzer.recordWarning({
          code: 'bundle.import-parse-failed',
          file: fromFilePath ? path.basename(fromFilePath) : null,
          message: `Error resolving import ${importPath} from ${fromFilePath ? path.basename(fromFilePath) : 'component'}: ${error.message}`,
          fix: `Fix the syntax error in "${importPath}" and re-run "slice build".`
        });
        resolveImportedValue.cache.set(cacheKey, null);
        return null;
      }
    };

    const resolveImportPath = (importPath, baseDir) => {
      if (!importPath.startsWith('.')) return null;

      const resolvedBase = path.resolve(baseDir, importPath);
      const extensions = ['.js', '.mjs', '.cjs', '.json'];

      if (fs.existsSync(resolvedBase) && fs.statSync(resolvedBase).isFile()) {
        return resolvedBase;
      }

      if (!path.extname(resolvedBase)) {
        for (const ext of extensions) {
          const candidate = resolvedBase + ext;
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }

      return null;
    };

    const addRouteConfigDependencies = (routesConfigNode, scope) => {
      if (!routesConfigNode || routesConfigNode.type !== 'ObjectExpression') return;

      const processObject = (node) => {
        if (!node || node.type !== 'ObjectExpression') return;

        const componentProp = node.properties.find(p => p.key?.name === 'component' || p.key?.value === 'component');
        const pathProp = node.properties.find(p => p.key?.name === 'path' || p.key?.value === 'path');
        if (componentProp?.value) {
          const componentName = resolveStringValue(componentProp.value, scope);
          const routePath = pathProp?.value ? resolveStringValue(pathProp.value, scope) : null;
          if (componentName) {
            recordMultiRouteTarget(routePath, componentName);
          }
        }

        const itemsProp = node.properties.find(p => p.key?.name === 'items' || p.key?.value === 'items');
        if (itemsProp?.value) {
          const itemsNode = resolveRoutesArray(itemsProp.value, scope);
          addMultiRouteDependencies(itemsNode, scope);
        }

        node.properties.forEach((prop) => {
          const valueNode = prop.value;
          if (valueNode?.type === 'ObjectExpression') {
            processObject(valueNode);
          }
        });
      };

      processObject(routesConfigNode);
    };

    const addMultiRouteDependencies = (routesArrayNode, scope) => {
      if (!routesArrayNode) return;

      if (routesArrayNode.type === 'ObjectExpression') {
        addRouteConfigDependencies(routesArrayNode, scope);
        return;
      }

      if (routesArrayNode.type !== 'ArrayExpression') return;

      routesArrayNode.elements.forEach(routeElement => {
        if (!routeElement) return;

        if (routeElement.type === 'SpreadElement') {
          const spreadArray = resolveRoutesArray(routeElement.argument, scope);
          addMultiRouteDependencies(spreadArray, scope);
          return;
        }

        const routeObject = resolveObjectExpression(routeElement, scope) || routeElement;
        if (routeObject?.type === 'ObjectExpression') {
          const componentProp = routeObject.properties.find(p => p.key?.name === 'component' || p.key?.value === 'component');
          const pathProp = routeObject.properties.find(p => p.key?.name === 'path' || p.key?.value === 'path');
          if (componentProp?.value) {
            const componentName = resolveStringValue(componentProp.value, scope);
            const routePath = pathProp?.value ? resolveStringValue(pathProp.value, scope) : null;
            if (componentName) {
              recordMultiRouteTarget(routePath, componentName);
            }
          }

          const itemsProp = routeObject.properties.find(p => p.key?.name === 'items' || p.key?.value === 'items');
          if (itemsProp?.value) {
            const itemsNode = resolveRoutesArray(itemsProp.value, scope);
            addMultiRouteDependencies(itemsNode, scope);
          }
        }
      });
    };

    try {
      const ast = parse(code, {
        sourceType: 'module',
        plugins: ['jsx']
      });

      traverse.default(ast, {
        // Detect slice.build() calls
        CallExpression(path) {
          const { callee, arguments: args } = path.node;

          // slice.build('MultiRoute', { routes: [...] })
          if (
            callee.type === 'MemberExpression' &&
            callee.object.name === 'slice' &&
            callee.property.name === 'build' &&
            args[0]?.type === 'StringLiteral' &&
            args[0].value === 'MultiRoute' &&
            args[1]?.type === 'ObjectExpression'
          ) {
            // Add MultiRoute itself
            dependencies.add('MultiRoute');

            // Extract routes from MultiRoute props
            const routesProp = args[1].properties.find(p => p.key?.name === 'routes');
            if (routesProp) {
              const routesArrayNode = resolveRoutesArray(routesProp.value, path.scope);
              addMultiRouteDependencies(routesArrayNode, path.scope);
            }
          }
          // DomService.reconcile(container, items, { component: 'Row', ... })
          else if (
            callee.type === 'MemberExpression' &&
            callee.property?.name === 'reconcile' &&
            args.length >= 3
          ) {
            const optsNode = resolveObjectExpression(args[2], path.scope);
            if (optsNode?.type === 'ObjectExpression') {
              const compProp = optsNode.properties.find(
                (p) => p.type === 'ObjectProperty' && (p.key?.name === 'component' || p.key?.value === 'component')
              );
              if (compProp?.value) {
                const resolvedName = resolveStringValue(compProp.value, path.scope);
                if (resolvedName) {
                  dependencies.add(resolvedName);
                }
              }
            }
          }
          // Regular slice.build() calls. Resolve the component name statically:
          // a string literal, a template with no expressions, or an identifier /
          // member that resolves to one of those (imported const, config object).
          else if (
            callee.type === 'MemberExpression' &&
            callee.object.name === 'slice' &&
            callee.property.name === 'build'
          ) {
            const resolvedName = args[0] ? resolveStringValue(args[0], path.scope) : null;
            if (resolvedName) {
              dependencies.add(resolvedName);
            } else if (args[0]) {
              // The component name is computed at runtime, so it cannot be linked
              // into the route/critical bundle graph. The component still loads
              // individually at runtime — warn so it's not a silent optimization
              // gap. Deduped per source expression within this component.
              const snippet = typeof args[0].start === 'number'
                ? code.slice(args[0].start, args[0].end)
                : '<expr>';
              const line = args[0].loc?.start?.line;
              const key = `${componentFilePath || componentLabel}:${line ?? '?'}:${snippet}`;
              if (!analyzer.dynamicBuildKeys.has(key)) {
                analyzer.dynamicBuildKeys.add(key);
                analyzer.dynamicBuildCalls.push({ file: componentLabel || 'unknown', line, snippet });
              }
            }
          }
        },

        // Detect direct imports (less common but possible)
        ImportDeclaration(path) {
          const importPath = path.node.source.value;
          if (importPath.includes('/Components/')) {
            const componentName = importPath.split('/').pop();
            dependencies.add(componentName);
          }
        }
      });
    } catch (error) {
      this.recordWarning({
        code: 'bundle.component-parse-failed',
        file: componentLabel || null,
        line: error?.loc?.line ?? null,
        message: `Error parsing component ${componentLabel || '(unknown)'}: ${error.message}`,
        fix: `Fix the JavaScript syntax error in ${componentLabel || 'the component'} and re-run "slice build".`
      });
    }

    return dependencies;
  }

  /**
   * Analyzes the routes file and detects route groups
   */
  async analyzeRoutes() {
    if (!await fs.pathExists(this.routesPath)) {
      if (this.allowMissingRoutes) {
        this.routeGroups = new Map();
        return;
      }
      throw new Error(`routes.js not found at expected path: ${this.routesPath}. Ensure your routes.js file exists in the src directory.`);
    }

    const content = await fs.readFile(this.routesPath, 'utf-8');

    try {
      const ast = parse(content, {
        sourceType: 'module',
        plugins: ['jsx']
      });

      const self = this; // Save reference to instance
      const normalizeFullPath = (base, segment) => {
        const merged = `${base || ''}${segment || ''}`.replace(/\/+/g, '/');
        return merged.length > 1 ? merged.replace(/\/+$/, '') || '/' : '/';
      };
      const readProp = (obj, propName) =>
        obj?.properties?.find((p) => p.type === 'ObjectProperty' && (p.key?.name === propName || p.key?.value === propName))?.value || null;

      const registerRouteObject = (objNode, basePath = '', parentComponent = null) => {
        if (!objNode || objNode.type !== 'ObjectExpression') return;
        const pathVal = self.extractStringValue(readProp(objNode, 'path'));
        const compVal = self.extractStringValue(readProp(objNode, 'component'));
        const fullPath = pathVal !== null ? normalizeFullPath(basePath, pathVal) : basePath;

        if (pathVal !== null && compVal) {
          const entry = {
            path: fullPath,
            component: compVal,
            parentComponent,
            dependencies: new Set(parentComponent ? [parentComponent, compVal] : [compVal])
          };
          self.routes.set(fullPath, entry);

          if (self.components.has(compVal)) {
            self.components.get(compVal).routes.add(fullPath);
          }
          if (parentComponent && self.components.has(parentComponent)) {
            const parentComp = self.components.get(parentComponent);
            parentComp.routes.add(fullPath);
            // Record nested `children` entries as pathed MultiRoute targets on the parent shell
            // so `slice.build('MultiRoute', { parentPath })` bundles each child view lazily per route.
            if (!Array.isArray(parentComp.multiRouteTargets)) {
              parentComp.multiRouteTargets = [];
            }
            const alreadyRecorded = parentComp.multiRouteTargets.some(
              (t) => t.path === fullPath && t.component === compVal
            );
            if (!alreadyRecorded) {
              parentComp.multiRouteTargets.push({ path: fullPath, component: compVal });
            }
          }
        }

        const childrenVal = readProp(objNode, 'children');
        if (childrenVal?.type === 'ArrayExpression') {
          for (const child of childrenVal.elements || []) {
            if (child?.type === 'ObjectExpression') {
              registerRouteObject(child, fullPath, compVal || parentComponent);
            }
          }
        }
      };

      // Prefer walking the top-level routes array so nested `children` get their
      // composed fullPath (e.g. '/Documentation' + '/Slice' -> '/Documentation/Slice').
      const topBindings = new Map();
      let exportedRoutesArray = null;
      for (const stmt of ast.program.body || []) {
        if (stmt.type === 'VariableDeclaration') {
          for (const decl of stmt.declarations || []) {
            if (decl.id?.type === 'Identifier' && decl.init) {
              topBindings.set(decl.id.name, decl.init);
            }
          }
        } else if (stmt.type === 'ExportDefaultDeclaration') {
          const d = stmt.declaration;
          if (d?.type === 'ArrayExpression') exportedRoutesArray = d;
          else if (d?.type === 'Identifier' && topBindings.get(d.name)?.type === 'ArrayExpression') {
            exportedRoutesArray = topBindings.get(d.name);
          }
        } else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration') {
          for (const decl of stmt.declaration.declarations || []) {
            if (decl.id?.type === 'Identifier' && decl.id.name === 'routes' && decl.init?.type === 'ArrayExpression') {
              exportedRoutesArray = decl.init;
            }
          }
        }
      }

      if (exportedRoutesArray) {
        for (const el of exportedRoutesArray.elements || []) {
          if (el?.type === 'ObjectExpression') {
            registerRouteObject(el, '', null);
          }
        }
      } else {
        traverse.default(ast, {
          ObjectExpression(path) {
            const properties = path.node.properties;
            const pathProp = properties.find(p => p.key?.name === 'path');
            const componentProp = properties.find(p => p.key?.name === 'component');

            if (pathProp && componentProp) {
              const routePath = pathProp.value.value;
              const componentName = componentProp.value.value;

              self.routes.set(routePath, {
                path: routePath,
                component: componentName,
                parentComponent: null,
                dependencies: new Set([componentName])
              });

              if (self.components.has(componentName)) {
                self.components.get(componentName).routes.add(routePath);
              }
            }
          }
        });
      }

      // Detect and store route groups based on MultiRoute usage
      this.routeGroups = this.detectRouteGroups();

    } catch (error) {
      console.warn(`Error parsing routes at ${this.routesPath}: ${error.message}`);
    }
  }

  /**
   * Builds the complete dependency graph
   */
  buildDependencyGraph() {
    // Propagate transitive dependencies
    for (const [name, component] of this.components) {
      this.dependencyGraph.set(name, this.getAllDependencies(name, new Set()));
    }

    // Calculate usedBy (inverse dependencies)
    for (const [name, deps] of this.dependencyGraph) {
      for (const dep of deps) {
        if (this.components.has(dep)) {
          this.components.get(dep).usedBy.add(name);
        }
      }
    }
  }

  /**
   * Detects route groups based on MultiRoute usage
   */
  detectRouteGroups() {
    const routeGroups = new Map();

    for (const [componentName, component] of this.components) {
      // Check if component uses MultiRoute
      const hasMultiRoute = Array.from(component.dependencies).includes('MultiRoute');

      if (hasMultiRoute) {
        // Find all routes that point to this shell (either directly or via nested `children`)
        const relatedRoutes = Array.from(this.routes.values())
          .filter(route => route.component === componentName || route.parentComponent === componentName);

        if (relatedRoutes.length > 1) {
          // Group these routes together
          const groupKey = `multiroute-${componentName}`;
          routeGroups.set(groupKey, {
            component: componentName,
            routes: relatedRoutes.map(r => r.path),
            type: 'multiroute'
          });

          // Mark component as multiroute handler
          component.isMultiRouteHandler = true;
          component.multiRoutePaths = relatedRoutes.map(r => r.path);
        }
      }
    }

    return routeGroups;
  }

  /**
   * Gets all dependencies of a component (recursive)
   */
  getAllDependencies(componentName, visited = new Set()) {
    if (visited.has(componentName)) return new Set();
    visited.add(componentName);

    const component = this.components.get(componentName);
    if (!component) return new Set();

    const allDeps = new Set(component.dependencies);

    for (const dep of component.dependencies) {
      const transitiveDeps = this.getAllDependencies(dep, visited);
      for (const transDep of transitiveDeps) {
        allDeps.add(transDep);
      }
    }

    return allDeps;
  }

  /**
   * Calculates the total size of a component (JS + HTML + CSS)
   */
  async calculateComponentSize(componentPath) {
    let totalSize = 0;
    let codeSize = 0;
    const files = await fs.readdir(componentPath);

    for (const file of files) {
      const filePath = path.join(componentPath, file);
      const stat = await fs.stat(filePath);

      if (stat.isFile()) {
        totalSize += stat.size;
        // Only .js/.html/.css are inlined into a bundle; everything else in the
        // folder is a sidecar asset that never contributes to the bundle size.
        if (/\.(js|html|css)$/i.test(file)) {
          codeSize += stat.size;
        }
      }
    }

    return { total: totalSize, code: codeSize };
  }

  /**
   * Calculates project metrics
   */
  calculateMetrics() {
    const totalComponents = this.components.size;
    const totalRoutes = this.routes.size;

    // Shared components (used in multiple routes)
    const sharedComponents = Array.from(this.components.values())
      .filter(c => c.routes.size >= 2);

    // Total size
    const totalSize = Array.from(this.components.values())
      .reduce((sum, c) => sum + c.size, 0);

    // Components by category
    const byCategory = {};
    for (const comp of this.components.values()) {
      byCategory[comp.category] = (byCategory[comp.category] || 0) + 1;
    }

    // Top components by usage
    const topByUsage = Array.from(this.components.values())
      .sort((a, b) => b.routes.size - a.routes.size)
      .slice(0, 10)
      .map(c => ({
        name: c.name,
        routes: c.routes.size,
        size: c.size
      }));

    return {
      totalComponents,
      totalRoutes,
      sharedComponentsCount: sharedComponents.length,
      sharedPercentage: (sharedComponents.length / totalComponents * 100).toFixed(1),
      totalSize,
      averageSize: Math.round(totalSize / totalComponents),
      byCategory,
      topByUsage
    };
  }

  /**
   * Generates a visual report of the analysis
   */
  generateReport(metrics) {
    console.log('\nProject analysis\n');
    console.log(`Total components: ${metrics.totalComponents}`);
    console.log(`Total routes: ${metrics.totalRoutes}`);
    console.log(`Shared components: ${metrics.sharedComponentsCount} (${metrics.sharedPercentage}%)`);
    console.log(`Total size: ${(metrics.totalSize / 1024).toFixed(1)} KB`);
    console.log(`Average size: ${(metrics.averageSize / 1024).toFixed(1)} KB per component`);

    console.log('\nBy category:');
    for (const [category, count] of Object.entries(metrics.byCategory)) {
      console.log(`  ${category}: ${count} components`);
    }

    console.log('\nTop 10 most used components:');
    metrics.topByUsage.forEach((comp, i) => {
      console.log(`  ${i + 1}. ${comp.name} - ${comp.routes} routes - ${(comp.size / 1024).toFixed(1)} KB`);
    });
  }
}
