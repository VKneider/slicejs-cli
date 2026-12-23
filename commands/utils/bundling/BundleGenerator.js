// commands/utils/bundling/BundleGenerator.js
// Orchestrator & backward-compatible facade for the modular Slice.js production bundler.
import fs from 'fs-extra';
import path from 'path';
import { getSrcPath, getComponentsJsPath, getDistPath, getConfigPath, getProjectRoot } from '../PathHelper.js';
import ExternalModuleBundler from './ExternalModuleBundler.js';

import {
  resolveBuildTimestamp,
  toSafeIdentifier,
  componentNameFromFactory,
  classFactoryName,
  routeToFileName,
  indentCodeBlock,
  sortComponentsByName,
  dedupeComponentsByName,
  getBundlePaths,
  setBundlePaths,
  mergeBundleDependencies,
  getDependencyDefaultFallbackKey,
  describeMemberAccess,
  describeExportTarget
} from './shared/identifiers.js';

import {
  matchRoutePath,
  getComponentDependencies,
  getRouteComponents,
  getRouteComponentsForPath,
  findDependencyCycle,
  assertNoDependencyCycles,
  sortDependencyModulesTopologically
} from './shared/graphUtils.js';

import {
  budgetSizeOf,
  componentsBudgetSize,
  rebalanceBundlesByBudget,
  splitOversizedSharedCore
} from './planner/BudgetRebalancer.js';

import {
  determineStrategy,
  isComponentAllowedByLoadingPolicy,
  identifyCriticalComponents,
  assignRouteComponents,
  assignPerRouteBundles,
  assignHybridBundles,
  ensureUnassignedMultiRouteTargets,
  extractSharedComponents,
  categorizeRoute
} from './planner/RoutePlanner.js';

import {
  isolatedVendorBundleKey,
  partitionIsolatedVendors,
  collectReachableBareImports,
  prepareExternalModules,
  collectRouteExternalDependencyIndex,
  indexExternalDependencyUsage,
  expandSharedSetWithDependencyClosure,
  computeSharedDependencySet,
  prepareVendorSharedDependencies
} from './planner/SharedDepsPlanner.js';

import {
  RESOLVABLE_MODULE_EXTENSIONS,
  normalizeImportPath,
  isRelativeImport,
  isAbsoluteImport,
  isImportInPublicDir,
  classifyImport,
  buildImportWarningMessage,
  extractLocalBindingsFromImportStatement,
  validateHoistedImportCollisions,
  parseImportsFromCode,
  parseImportsWithFallbackScanner,
  stripImportsWithFallbackRegex,
  stripImports,
  analyzeBareImports,
  rewriteDynamicExternalImports,
  collectComponentBareDependencies,
  assertRelativeImportsResolve,
  analyzeDependencies
} from './transform/ImportRewriter.js';

import {
  parseModuleExportsFromCode,
  rewriteModuleExportStatement,
  stripModuleExportsWithFallbackRegex,
  stripModuleExports,
  transformJsonModule,
  resolveRelativeModuleKey,
  reexportDependencyExpression,
  collectPatternIdentifiers,
  transformExportedDeclaration,
  transformDependencyStatement,
  transformDependencyContentRegexFallback,
  transformDependencyContent
} from './transform/ExportRewriter.js';

import {
  assertComponentSourceParses,
  resolveDefaultExportBinding,
  hasModuleTopLevelAwait,
  cleanJavaScript
} from './transform/ComponentCleaner.js';

import {
  applyBundleTransforms,
  hashBundleFileName,
  saveFailedBundle,
  describeBundleOwner,
  validateGeneratedBundle,
  emitBundleArtifact
} from './emit/ArtifactWriter.js';

import {
  getBundleDependencyResolverLines,
  getDefaultExportResolverLines,
  getDependencyExportVariableNames,
  collectDependencyModules,
  collectDependencyModulesFromComponents,
  buildDependencyBindings,
  buildV2DependencyModuleBlockFromModules,
  buildV2DependencyModuleBlock,
  generateVendorChunkContent,
  generateVendorSharedDependencyBundleContent,
  generateIsolatedVendorBundleContent,
  buildDependencyModuleBlock,
  buildComponentBundleBlock,
  formatBundleFile,
  buildDependencyContents,
  buildDependencyContentsSync,
  generateBundleFileContent,
  generateBundleContent
} from './emit/BundleEmitter.js';

import {
  extractStringValue,
  parseComponentsConfig,
  loadComponentsMap,
  collectFrameworkComponents,
  generateFrameworkBundleFile,
  createFrameworkBundle
} from './emit/FrameworkEmitter.js';

import {
  computeBundleIntegrity,
  generateBundleConfig,
  collectBundleReferentialIssues,
  generateBundleConfigJS,
  saveBundleConfig
} from './emit/ManifestBuilder.js';

import { compileNativeEsmBundles } from './emit/EsmBundleCompiler.js';

export { resolveBuildTimestamp };

export default class BundleGenerator {
  static RESOLVABLE_MODULE_EXTENSIONS = RESOLVABLE_MODULE_EXTENSIONS;

  constructor(moduleUrl, analysisData, options = {}) {
    this.moduleUrl = moduleUrl;
    this.analysisData = analysisData || { components: [], routes: [], metrics: {} };
    this.srcPath = getSrcPath(moduleUrl);
    this.distPath = getDistPath(moduleUrl);
    this.output = options.output || 'dist';
    this.silent = !!options.silent;
    this.verbose = !!options.verbose && !this.silent;
    // Import warnings are deduped: the same missing import can be reached from
    // several bundled modules, and each occurrence is not a new problem.
    this.warningMessages = new Set();
    this.findings = [];
    this.bundlesPath = this.output === 'dist'
      ? path.join(this.distPath, 'bundles')
      : path.join(this.srcPath, 'bundles');
    this.componentsPath = path.dirname(getComponentsJsPath(moduleUrl));
    this.options = {
      minify: !!options.minify,
      obfuscate: !!options.obfuscate,
      sourcemap: !!options.sourcemap,
      hashFilenames: !!options.hashFilenames,
      bundler: options.bundler === 'v2' ? 'v2' : 'esm'
    };
    this.format = this.options.bundler === 'esm' ? 'esm' : 'v2';
    this.esmChunks = new Map();
    this.esmExternalPackages = new Map();
    this.sliceConfig = this.resolveSliceConfig();
    this.loadingPolicy = this.resolveLoadingPolicy();

    // Unresolved bare imports fail the build unless explicitly allowed (`--no-strict-external`).
    this.strictExternal = options.strictExternal !== false;

    this.externalBundler = null;
    this.externalModulesByName = new Map();
    this.externalResolutionErrors = new Map();

    // Configuration
    this.config = {
      maxCriticalSize: 50 * 1024, // 50KB
      maxCriticalComponents: 15,
      minSharedUsage: 3, // Minimum routes to be considered "shared"
      sharedCoreCoverageThreshold: 0.5, // Heavy shared components below 50% coverage go to targeted lazy chunks
      minTargetedSharedSize: 25 * 1024, // 25KB unminified code threshold for targeted shared chunks
      minVendorSharedUsage: 2,
      minVendorSharedTransformedSize: 2 * 1024,
      minIsolatedVendorSize: 50 * 1024, // Heavy external packages (>= 50KB) used by a subset of routes get isolated vendor-<pkg> chunks
      maxRouteBundleSize: 120 * 1024,
      maxRouteRequests: 12,
      // Measured in unminified component codeSize (~2.5x minified), so 450 KB
      // yields ~160-200 KB minified (~40-50 KB gzipped) per shared-core part.
      maxSharedCoreSize: 450 * 1024,
      strategy: 'hybrid' // 'global', 'hybrid', 'per-route'
    };

    this.vendorShared = {
      file: 'slice-bundle.vendor-shared.js',
      dependencyModules: new Map(),
      dependencyUsage: new Map(),
      sharedDependencySet: new Set(),
      isolatedVendors: new Map(),
      extractedDependencySet: new Set(),
      bundleKeysUsingSharedDependencies: new Set(),
      criticalUsesShared: false,
      criticalVendorDependencies: new Set(),
      bundle: null
    };

    this.bundles = {
      critical: {
        components: [],
        size: 0,
        file: 'slice-bundle.critical.js'
      },
      routes: {}
    };
  }

  resolveSliceConfig() {
    if (this.analysisData?.sliceConfig && typeof this.analysisData.sliceConfig === 'object') {
      return this.analysisData.sliceConfig;
    }

    try {
      const configPath = getConfigPath(this.moduleUrl);
      if (fs.existsSync(configPath)) {
        return fs.readJsonSync(configPath);
      }
    } catch (error) {
      console.warn('Warning: Could not read sliceConfig.json for loading policy:', error.message);
    }

    return {};
  }

  resolveLoadingPolicy() {
    return this.sliceConfig?.loading?.enabled ? 'enabled' : 'disabled';
  }

  /**
   * Generates all production bundles, framework bundle, and bundle manifest.
   */
  async generate() {
    await fs.ensureDir(this.bundlesPath);
    if (this.output === 'dist') {
      await fs.ensureDir(this.distPath);
    }

    this.determineStrategy();
    if (this.options.bundler !== 'esm') {
      await this.prepareExternalModules();
    }
    this.identifyCriticalComponents();
    this.assignRouteComponents();

    const files = await this.generateBundleFiles();

    const frameworkComponents = this.collectFrameworkComponents();
    let frameworkBundle = null;
    if (frameworkComponents.length > 0) {
      frameworkBundle = await this.createFrameworkBundle(frameworkComponents);
      files.push(frameworkBundle);
    }

    const config = this.generateBundleConfig(frameworkBundle);

    const integrity = this.collectBundleReferentialIssues(config);
    if (integrity.dangling.length > 0) {
      console.warn(`Warning: bundle config references missing bundle(s): ${integrity.dangling.join(', ')}`);
    }
    if (integrity.orphans.length > 0) {
      console.warn(`Warning: emitted bundle(s) never referenced by any route: ${integrity.orphans.join(', ')}`);
    }

    return {
      bundles: this.bundles,
      config,
      files
    };
  }

  /**
   * Generates the physical bundle files (vendor-shared, critical, route bundles).
   */
  async generateBundleFiles() {
    if (this.options.bundler === 'esm') {
      return compileNativeEsmBundles(this);
    }

    const files = [];

    await this.prepareVendorSharedDependencies();

    if (this.vendorShared.sharedDependencySet.size > 0) {
      const vendorSharedFile = await this.createVendorSharedDependencyBundleFile(this.vendorShared.sharedDependencySet);
      this.vendorShared.bundle = vendorSharedFile;
      files.push(vendorSharedFile);
    }

    if (this.vendorShared.isolatedVendors instanceof Map) {
      for (const vendorEntry of this.vendorShared.isolatedVendors.values()) {
        const isolatedFile = await this.createIsolatedVendorBundleFile(vendorEntry);
        vendorEntry.bundle = isolatedFile;
        files.push(isolatedFile);
      }
    }

    if (this.bundles.critical.components.length > 0) {
      const criticalFile = await this.createBundleFile(
        this.bundles.critical.components,
        'critical',
        null
      );
      this.bundles.critical.file = criticalFile.file;
      this.bundles.critical.integrity = `sha256:${criticalFile.hash}`;
      this.bundles.critical.hash = criticalFile.hash;
      files.push(criticalFile);
    }

    for (const [routeKey, bundle] of Object.entries(this.bundles.routes)) {
      const routeIdentifier = Array.isArray(bundle.path || bundle.paths)
        ? routeKey
        : (bundle.path || bundle.paths || routeKey);

      const routeFile = await this.createBundleFile(
        bundle.components,
        'route',
        routeIdentifier,
        routeKey
      );
      bundle.file = routeFile.file;
      bundle.hash = routeFile.hash;
      bundle.integrity = `sha256:${routeFile.hash}`;
      files.push(routeFile);
    }

    return files;
  }

  // ── Shared identifiers & graph utilities ────────────────────────────────────
  toSafeIdentifier(name) { return toSafeIdentifier(name); }
  componentNameFromFactory(factoryIdentifier) { return componentNameFromFactory(factoryIdentifier); }
  classFactoryName(componentName) { return classFactoryName(componentName); }
  routeToFileName(routePath) { return routeToFileName(routePath); }
  indentCodeBlock(code, spaces = 2) { return indentCodeBlock(code, spaces); }
  sortComponentsByName(components) { return sortComponentsByName(components); }
  dedupeComponentsByName(components = []) { return dedupeComponentsByName(components); }
  getBundlePaths(bundle = {}) { return getBundlePaths(bundle); }
  setBundlePaths(bundle, paths = []) { return setBundlePaths(bundle, paths); }
  mergeBundleDependencies(...dependencyLists) { return mergeBundleDependencies(...dependencyLists); }
  getDependencyDefaultFallbackKey(moduleName) { return getDependencyDefaultFallbackKey(moduleName); }
  describeMemberAccess(name) { return describeMemberAccess(name); }
  describeExportTarget(exportVar, name) { return describeExportTarget(exportVar, name); }

  matchRoutePath(pattern, actualPath) { return matchRoutePath(pattern, actualPath); }
  getComponentDependencies(component, visited = new Set()) {
    return getComponentDependencies(this.analysisData.components, component, visited);
  }
  getRouteComponents(componentName) {
    return getRouteComponents(this.analysisData.components, componentName);
  }
  getRouteComponentsForPath(componentName, routePath = null, parentComponent = null) {
    return getRouteComponentsForPath(this.analysisData.components, componentName, routePath, parentComponent);
  }
  findDependencyCycle(modules = []) { return findDependencyCycle(modules); }
  assertNoDependencyCycles(modules = []) { return assertNoDependencyCycles(modules); }
  sortDependencyModulesTopologically(modules = []) { return sortDependencyModulesTopologically(modules); }

  // ── Planning & budget rebalancing ───────────────────────────────────────────
  determineStrategy() { return determineStrategy(this); }
  isComponentAllowedByLoadingPolicy(component) { return isComponentAllowedByLoadingPolicy(component, this.loadingPolicy); }
  identifyCriticalComponents() { return identifyCriticalComponents(this); }
  assignRouteComponents() { return assignRouteComponents(this); }
  assignPerRouteBundles(criticalNames) { return assignPerRouteBundles(this, criticalNames); }
  assignHybridBundles(criticalNames) { return assignHybridBundles(this, criticalNames); }
  ensureUnassignedMultiRouteTargets(criticalNames) { return ensureUnassignedMultiRouteTargets(this, criticalNames); }
  extractSharedComponents(criticalNames) { return extractSharedComponents(this, criticalNames); }
  categorizeRoute(routePath) { return categorizeRoute(this.analysisData, routePath); }
  budgetSizeOf(component) { return budgetSizeOf(component); }
  componentsBudgetSize(components = []) { return componentsBudgetSize(components); }
  rebalanceBundlesByBudget(bundles, limits = {}) {
    return rebalanceBundlesByBudget(bundles, {
      maxBundleSize: this.config.maxRouteBundleSize,
      maxRequests: this.config.maxRouteRequests,
      ...limits
    });
  }
  splitOversizedSharedCore(bundles, options = {}) {
    return splitOversizedSharedCore(bundles, {
      maxBundleSize: this.config.maxSharedCoreSize,
      ...options
    });
  }

  // ── External & vendor-shared dependencies ───────────────────────────────────
  isExternalDependenciesEnabled() { return true; }
  isExternalAllowed() { return true; }

  getExternalBundler() {
    if (!this.externalBundler) {
      this.externalBundler = new ExternalModuleBundler({
        resolveDir: getProjectRoot(this.moduleUrl),
        minify: this.options.minify
      });
    }
    return this.externalBundler;
  }

  prepareExternalModules() { return prepareExternalModules(this); }
  collectReachableBareImports(entryPath) {
    return collectReachableBareImports(entryPath, { isExternalAllowed: (n) => this.isExternalAllowed(n) });
  }
  prepareVendorSharedDependencies() { return prepareVendorSharedDependencies(this); }
  collectRouteExternalDependencyIndex() { return collectRouteExternalDependencyIndex(this); }
  indexExternalDependencyUsage(routeDependencyIndex = {}) { return indexExternalDependencyUsage(routeDependencyIndex); }
  computeSharedDependencySet(usageIndex = new Map()) { return computeSharedDependencySet(this, usageIndex); }
  expandSharedSetWithDependencyClosure(shared) { return expandSharedSetWithDependencyClosure(this, shared); }

  // ── Imports, exports & component cleaning ───────────────────────────────────
  normalizeImportPath(importPath) { return normalizeImportPath(importPath); }
  isRelativeImport(importPath) { return isRelativeImport(importPath); }
  isAbsoluteImport(importPath) { return isAbsoluteImport(importPath); }
  isImportInPublicDir(importPath) { return isImportInPublicDir(this.srcPath, importPath); }
  classifyImport(importPath) { return classifyImport(this.srcPath, importPath); }
  buildImportWarningMessage(baseMessage, sourceContext) { return buildImportWarningMessage(baseMessage, sourceContext); }

  recordImportWarning(baseMessage, sourceContext) {
    const message = this.buildImportWarningMessage(baseMessage, sourceContext);
    if (this.warningMessages.has(message)) return;
    this.warningMessages.add(message);
    this.findings.push({
      severity: 'warning',
      code: 'bundle.import-warning',
      file: sourceContext || null,
      line: null,
      component: null,
      prop: null,
      message,
      fix: 'Verify the imported module path exists or is served from src/public/.'
    });
    if (!this.silent) {
      console.warn(message);
    }
  }

  extractLocalBindingsFromImportStatement(statement) { return extractLocalBindingsFromImportStatement(statement); }
  validateHoistedImportCollisions(importStatements, reservedIdentifiers = new Set()) {
    return validateHoistedImportCollisions(importStatements, reservedIdentifiers);
  }
  parseImportsFromCode(code) { return parseImportsFromCode(code); }
  parseImportsWithFallbackScanner(code) { return parseImportsWithFallbackScanner(code); }
  stripImportsWithFallbackRegex(code, sourceContext, collectHoistedImports) {
    return stripImportsWithFallbackRegex(code, {
      srcPath: this.srcPath,
      sourceContext,
      collectHoistedImports,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      classify: (imp) => this.classifyImport(imp)
    });
  }
  stripImports(code, options = {}) {
    return stripImports(code, {
      ...options,
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      classify: (imp) => this.classifyImport(imp)
    });
  }
  analyzeBareImports(code) {
    return analyzeBareImports(code, { isExternalAllowed: (n) => this.isExternalAllowed(n) });
  }
  rewriteDynamicExternalImports(code) {
    return rewriteDynamicExternalImports(code, {
      isExternalEnabled: this.isExternalDependenciesEnabled(),
      isExternalAllowed: (n) => this.isExternalAllowed(n)
    });
  }
  collectComponentBareDependencies(code) {
    return collectComponentBareDependencies(code, {
      isExternalEnabled: this.isExternalDependenciesEnabled(),
      isExternalAllowed: (n) => this.isExternalAllowed(n)
    });
  }
  analyzeDependencies(jsContent, componentPath, sourceFile = null) {
    return analyzeDependencies(jsContent, componentPath, sourceFile);
  }
  assertRelativeImportsResolve(specifiers, componentPath, sourceFile = null) {
    return assertRelativeImportsResolve(specifiers, componentPath, sourceFile);
  }

  parseModuleExportsFromCode(code) { return parseModuleExportsFromCode(code); }
  rewriteModuleExportStatement(node, code, sourceContext) {
    return rewriteModuleExportStatement(node, code, {
      sourceContext,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
    });
  }
  stripModuleExportsWithFallbackRegex(code) { return stripModuleExportsWithFallbackRegex(code); }
  stripModuleExports(code, sourceContext = null) {
    return stripModuleExports(code, {
      sourceContext,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
    });
  }
  transformJsonModule(content, exportVar) { return transformJsonModule(content, exportVar); }
  resolveRelativeModuleKey(moduleName, spec) { return resolveRelativeModuleKey(this.srcPath, moduleName, spec); }
  reexportDependencyExpression(moduleName, src, preferShared, specifierToKey = null) {
    return reexportDependencyExpression(this.srcPath, moduleName, src, preferShared, specifierToKey);
  }
  collectPatternIdentifiers(node, acc = []) { return collectPatternIdentifiers(node, acc); }
  transformExportedDeclaration(decl, content, exportVar) { return transformExportedDeclaration(decl, content, exportVar); }
  transformDependencyStatement(node, content, exportVar, moduleName, fallbackKey, options = {}) {
    return transformDependencyStatement(node, content, exportVar, moduleName, fallbackKey, {
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      ...options
    });
  }
  transformDependencyContentRegexFallback(content, exportVar, moduleName) {
    return transformDependencyContentRegexFallback(content, exportVar, moduleName);
  }
  transformDependencyContent(content, exportVar, moduleName, options = {}) {
    return transformDependencyContent(content, exportVar, moduleName, {
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      ...options
    });
  }

  assertComponentSourceParses(code, componentName, sourceContext) {
    return assertComponentSourceParses(code, componentName, sourceContext);
  }
  resolveDefaultExportBinding(code, componentName, sourceContext) {
    return resolveDefaultExportBinding(code, componentName, sourceContext);
  }
  hasModuleTopLevelAwait(code) { return hasModuleTopLevelAwait(code); }
  cleanJavaScript(code, componentName, sourceContext = componentName) {
    return cleanJavaScript(code, componentName, {
      sourceContext,
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      classify: (imp) => this.classifyImport(imp),
      isExternalEnabled: this.isExternalDependenciesEnabled(),
      isExternalAllowed: (n) => this.isExternalAllowed(n)
    });
  }

  // ── Bundle emission, artifact writing, framework & manifest ─────────────────
  getBundleDependencyResolverLines() { return getBundleDependencyResolverLines(); }
  getDefaultExportResolverLines() { return getDefaultExportResolverLines(); }
  getDependencyExportVariableNames(dependencyModules = []) { return getDependencyExportVariableNames(dependencyModules); }
  collectDependencyModules(componentsData) { return collectDependencyModules(componentsData); }
  collectDependencyModulesFromComponents(components = []) { return collectDependencyModulesFromComponents(components); }
  buildDependencyBindings(externalDependencies, options = {}) { return buildDependencyBindings(externalDependencies, options); }
  buildDependencyModuleBlock(componentsData) {
    return buildDependencyModuleBlock(componentsData, {
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
    });
  }
  buildComponentBundleBlock(componentsData) { return buildComponentBundleBlock(componentsData); }
  formatBundleFile(componentsData, metadata) {
    return formatBundleFile(componentsData, metadata, {
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
    });
  }
  buildV2DependencyModuleBlockFromModules(modules = [], options = {}) {
    return buildV2DependencyModuleBlockFromModules(modules, {
      externalModulesByName: this.externalModulesByName,
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      ...options
    });
  }
  buildV2DependencyModuleBlock(components, options = {}) {
    return buildV2DependencyModuleBlock(components, {
      externalModulesByName: this.externalModulesByName,
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      ...options
    });
  }
  generateVendorSharedDependencyBundleContent(sharedDependencySet = new Set()) {
    return generateVendorSharedDependencyBundleContent(
      this.vendorShared,
      this.externalModulesByName,
      sharedDependencySet,
      {
        srcPath: this.srcPath,
        onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
      }
    );
  }
  async createVendorSharedDependencyBundleFile(sharedDependencySet) {
    const baseFileName = this.vendorShared.file;
    const bundleContent = this.generateVendorSharedDependencyBundleContent(sharedDependencySet);
    const { file, path: filePath, hash, rawSize } = await this.emitBundleArtifact(baseFileName, bundleContent);

    return {
      name: 'vendor-shared',
      file,
      path: filePath,
      size: rawSize,
      hash,
      integrity: `sha256:${hash}`,
      componentCount: 0
    };
  }
  generateIsolatedVendorBundleContent(vendorEntry) {
    return generateIsolatedVendorBundleContent(
      vendorEntry,
      this.vendorShared,
      this.externalModulesByName,
      {
        srcPath: this.srcPath,
        onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
      }
    );
  }
  async createIsolatedVendorBundleFile(vendorEntry) {
    const baseFileName = vendorEntry.file;
    const bundleContent = this.generateIsolatedVendorBundleContent(vendorEntry);
    const { file, path: filePath, hash, rawSize } = await this.emitBundleArtifact(baseFileName, bundleContent);

    return {
      name: vendorEntry.key,
      file,
      path: filePath,
      size: rawSize,
      hash,
      integrity: `sha256:${hash}`,
      componentCount: 0
    };
  }
  buildDependencyContents(jsContent, componentPath) {
    return buildDependencyContents(jsContent, componentPath, {
      srcPath: this.srcPath,
      isExternalEnabled: this.isExternalDependenciesEnabled(),
      isExternalAllowed: (n) => this.isExternalAllowed(n)
    });
  }
  buildDependencyContentsSync(jsContent, componentPath) {
    return buildDependencyContentsSync(jsContent, componentPath, { srcPath: this.srcPath });
  }
  generateBundleFileContent(fileName, type, components, routePath = null, bundleKeyOverride = null) {
    return generateBundleFileContent(fileName, type, components, routePath, bundleKeyOverride, {
      vendorShared: this.vendorShared,
      externalModulesByName: this.externalModulesByName,
      srcPath: this.srcPath,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx)
    });
  }
  generateBundleContent(components, type, routePath, bundleKey, fileName) {
    return generateBundleContent(components, type, routePath, bundleKey, fileName, {
      minify: this.options.minify,
      srcPath: this.srcPath,
      vendorShared: this.vendorShared,
      externalModulesByName: this.externalModulesByName,
      onWarning: (msg, ctx) => this.recordImportWarning(msg, ctx),
      classify: (imp) => this.classifyImport(imp),
      isExternalEnabled: this.isExternalDependenciesEnabled(),
      isExternalAllowed: (n) => this.isExternalAllowed(n)
    });
  }
  async createBundleFile(components, type, routePath, bundleKey = null) {
    const routeKey = bundleKey
      ? this.routeToFileName(bundleKey)
      : (routePath ? this.routeToFileName(routePath) : 'critical');
    const baseFileName = `slice-bundle.${routeKey}.js`;

    const bundleContent = await this.generateBundleContent(
      components,
      type,
      routePath,
      routeKey,
      baseFileName
    );

    const { file, path: filePath, hash, rawSize } = await this.emitBundleArtifact(baseFileName, bundleContent);

    return {
      name: routeKey,
      file,
      path: filePath,
      size: rawSize,
      hash,
      componentCount: components.length
    };
  }

  applyBundleTransforms(bundleContent, fileName) {
    return applyBundleTransforms(bundleContent, fileName, this.options);
  }
  hashBundleFileName(baseFileName, code) {
    return hashBundleFileName(baseFileName, code, this.options);
  }
  validateGeneratedBundle(bundleContent, fileName) {
    return validateGeneratedBundle(bundleContent, fileName);
  }
  saveFailedBundle(bundleContent, fileName, prefix) {
    return saveFailedBundle(bundleContent, fileName, prefix);
  }
  describeBundleOwner(bundleContent, position) {
    return describeBundleOwner(bundleContent, position);
  }
  emitBundleArtifact(baseFileName, rawContent) {
    return emitBundleArtifact(this.bundlesPath, baseFileName, rawContent, {
      ...this.options,
      validate: (content, name) => this.validateGeneratedBundle(content, name),
      transform: (content, name) => this.applyBundleTransforms(content, name),
      hashName: (name, code) => this.hashBundleFileName(name, code)
    });
  }

  collectFrameworkComponents() { return collectFrameworkComponents(this.analysisData); }
  createFrameworkBundle(components) { return createFrameworkBundle(this, components); }
  generateFrameworkBundleFile(components, fileName) {
    return generateFrameworkBundleFile(this, components, fileName);
  }
  loadComponentsMap() { return loadComponentsMap(this.componentsPath); }
  parseComponentsConfig(content) { return parseComponentsConfig(content); }
  extractStringValue(node) { return extractStringValue(node); }

  computeBundleIntegrity(components, type, routePath, bundleKey, fileName) {
    return computeBundleIntegrity(components, type, routePath, bundleKey, fileName, this.config.strategy);
  }
  generateBundleConfig(frameworkBundle = null) { return generateBundleConfig(this, frameworkBundle); }
  collectBundleReferentialIssues(config) { return collectBundleReferentialIssues(config); }
  generateBundleConfigJS(config) { return generateBundleConfigJS(config); }
  saveBundleConfig(config) { return saveBundleConfig(this.bundlesPath, config, { verbose: this.verbose }); }
}
