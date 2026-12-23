// commands/utils/bundling/BundleGenerator.js
// Orchestrator for the Slice.js native ESM production bundler powered by esbuild.
import fs from 'fs-extra';
import path from 'path';
import { getSrcPath, getComponentsJsPath, getDistPath, getConfigPath } from '../PathHelper.js';

import {
  RESOLVABLE_MODULE_EXTENSIONS,
  resolveBuildTimestamp,
  hashBundleFileName,
  isImportInPublicDir,
  routeToFileName,
  sortComponentsByName,
  dedupeComponentsByName,
  getBundlePaths,
  setBundlePaths,
  mergeBundleDependencies
} from './shared/identifiers.js';

import {
  matchRoutePath,
  getComponentDependencies,
  getRouteComponents,
  getRouteComponentsForPath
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
      hashFilenames: !!options.hashFilenames
    };
    this.format = 'esm';
    this.esmChunks = new Map();
    this.esmExternalPackages = new Map();
    this.esmAssetSizes = new Map();
    this.sliceConfig = this.resolveSliceConfig();
    this.loadingPolicy = this.resolveLoadingPolicy();

    // Unresolved bare imports fail the build unless explicitly allowed (`--no-strict-external`).
    this.strictExternal = options.strictExternal !== false;

    this.config = {
      maxCriticalSize: 50 * 1024, // 50KB
      maxCriticalComponents: 15,
      minSharedUsage: 3, // Minimum routes to be considered "shared"
      sharedCoreCoverageThreshold: 0.5, // Heavy shared components below 50% coverage go to targeted lazy chunks
      minTargetedSharedSize: 25 * 1024, // 25KB unminified code threshold for targeted shared chunks
      maxRouteBundleSize: 120 * 1024,
      maxRouteRequests: 12,
      // Measured in unminified component codeSize (~2.5x minified), so 450 KB
      // yields ~160-200 KB minified (~40-50 KB gzipped) per shared-core part.
      maxSharedCoreSize: 450 * 1024,
      strategy: 'hybrid' // 'global', 'hybrid', 'per-route'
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

  recordImportWarning(baseMessage, sourceContext = null) {
    const message = sourceContext ? `${baseMessage} (in ${sourceContext})` : baseMessage;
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
      fix: 'Verify the import path or place static browser modules under src/public/.'
    });
    if (!this.silent) {
      console.warn(`Warning: ${message}`);
    }
  }

  /**
   * Generates all production ESM bundles, the ESM framework bundle, and the bundle manifest.
   */
  async generate() {
    await fs.ensureDir(this.bundlesPath);
    if (this.output === 'dist') {
      await fs.ensureDir(this.distPath);
    }

    this.determineStrategy();
    this.identifyCriticalComponents();
    this.assignRouteComponents();

    const files = await compileNativeEsmBundles(this);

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

  // ── Shared identifiers & graph utilities ────────────────────────────────────
  routeToFileName(routePath) { return routeToFileName(routePath); }
  sortComponentsByName(components) { return sortComponentsByName(components); }
  dedupeComponentsByName(components = []) { return dedupeComponentsByName(components); }
  getBundlePaths(bundle = {}) { return getBundlePaths(bundle); }
  setBundlePaths(bundle, paths = []) { return setBundlePaths(bundle, paths); }
  mergeBundleDependencies(...dependencyLists) { return mergeBundleDependencies(...dependencyLists); }
  isImportInPublicDir(importPath) { return isImportInPublicDir(this.srcPath, importPath); }
  hashBundleFileName(baseFileName, code) { return hashBundleFileName(baseFileName, code, this.options); }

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

  // ── Framework & manifest ────────────────────────────────────────────────────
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
