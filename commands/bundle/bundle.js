// cli/commands/bundle/bundle.js
import path from 'path';
import fs from 'fs-extra';
import DependencyAnalyzer from '../utils/bundling/DependencyAnalyzer.js';
import BundleGenerator from '../utils/bundling/BundleGenerator.js';
import { buildBundleAnalysisReport, formatBundleAnalysisReport } from '../utils/bundling/emit/BundleReport.js';
import Print from '..//Print.js';
import { getProjectRoot, getSrcPath, getDistPath } from '../utils/PathHelper.js';

import { emitJsonResult, reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';

/**
 * Main bundling command
 */
export default async function bundle(options = {}) {
  const startTime = Date.now();
  const projectRoot = getProjectRoot(import.meta.url);
  const asJson = Boolean(options.json);
  const silent = asJson || Boolean(options.silent);

  try {
    // Validate that it's a Slice.js project
    await validateProject(projectRoot);

    if (!silent) {
      if (options.analyze) {
        Print.title('Build analysis');
        Print.newLine();
      } else {
        Print.buildProgress('Generating bundles...');
      }
    }

    // Phase 1: Analysis
    const analyzer = new DependencyAnalyzer(import.meta.url, {
      silent,
      includeDevtools: Boolean(options.includeDevtools)
    });
    const analysisData = await analyzer.analyze();
    analyzer.reportDynamicBuildWarnings();

    // Show report if in verbose mode
    if (!silent && (options.verbose || options.analyze)) {
      Print.newLine();
      analyzer.generateReport(analysisData.metrics);
      Print.newLine();
    }

    // If only analysis is requested, finish here
    if (options.analyze) {
      const distBundlesDir = path.join(getDistPath(import.meta.url), 'bundles');
      const existingConfigPath = path.join(distBundlesDir, 'bundle.config.json');
      let bundleReport = null;
      if (await fs.pathExists(existingConfigPath)) {
        try {
          const existingConfig = await fs.readJson(existingConfigPath);
          bundleReport = buildBundleAnalysisReport(existingConfig, distBundlesDir);
        } catch {
          // intentional: stale or partial dist/bundles config is non-fatal for --analyze
        }
      }

      if (asJson) {
        reportCommandGate({
          ok: true,
          command: 'slice build --analyze',
          findings: analyzer.warnings,
          data: {
            metrics: analysisData.metrics,
            components: analysisData.components.length,
            routes: analysisData.routes.length,
            dynamicBuildCalls: analyzer.dynamicBuildCalls,
            ...(bundleReport ? { bundleReport } : {})
          },
          json: true
        });
      } else if (!silent) {
        if (bundleReport) {
          console.log(formatBundleAnalysisReport(bundleReport));
          Print.newLine();
        }
        Print.success('Analysis completed');
      }
      return { ok: true, analysisData, bundleReport, warnings: analyzer.warnings };
    }

    // Phase 2: Bundle generation
    const generator = new BundleGenerator(import.meta.url, analysisData, {
      minify: !!options.minify,
      obfuscate: !!options.obfuscate,
      output: options.output || 'dist',
      strictExternal: options.strictExternal !== false,
      sourcemap: !!options.sourcemap,
      hashFilenames: !!options.hashFilenames,
      bundler: options.bundler === 'v2' ? 'v2' : 'esm',
      verbose: !!options.verbose && !silent,
      silent
    });
    const result = await generator.generate();

    // Phase 3: Save configuration
    await generator.saveBundleConfig(result.config);

    // Phase 4: Summary
    const bundleReport = (options.verbose || asJson)
      ? buildBundleAnalysisReport(result.config, generator.bundlesPath, {
          externalModulesByName: generator.externalModulesByName,
          esmExternalPackages: generator.esmExternalPackages,
          esmAssetSizes: generator.esmAssetSizes
        })
      : null;

    if (!silent) {
      Print.newLine();
      printSummary(result, startTime, options);
      if (options.verbose && bundleReport) {
        Print.newLine();
        console.log(formatBundleAnalysisReport(bundleReport));
      }
    }

    const warnings = [...analyzer.warnings, ...(generator.findings || [])];
    const summaryData = {
      strategy: result.config.strategy,
      totalComponents: result.config.stats.totalComponents,
      totalRoutes: result.config.stats.totalRoutes,
      bundlesCount: result.files.length,
      criticalComponents: result.bundles.critical?.components?.length || 0,
      criticalBytes: result.bundles.critical?.size || 0,
      totalBytes: result.config.stats.totalSize,
      files: result.files,
      ...(bundleReport ? { bundleReport } : {})
    };

    if (asJson) {
      reportCommandGate({
        ok: true,
        command: 'slice bundle',
        findings: warnings,
        data: summaryData,
        json: true
      });
    }

    return { ok: true, result, summary: summaryData, warnings };

  } catch (error) {
    if (asJson) {
      reportAgenticError({
        command: options.analyze ? 'slice build --analyze' : 'slice bundle',
        code: 'bundle.failed',
        message: error.message,
        fix: 'Fix the bundling error above and re-run "slice doctor && slice build".',
        json: true
      });
      return { ok: false, error, warnings: [] };
    }
    if (!silent) {
      Print.error(`Error generating bundles: ${error.message}`);
      Print.stack(error);
      if (error.code) {
        Print.verbose(`Error code: ${error.code}`);
      }
    }
    throw error;
  }
}

/**
 * Validates that the project has the correct structure
 */
async function validateProject(projectRoot) {
  const requiredPaths = [
    getSrcPath(import.meta.url, 'Components', 'components.js'),
    getSrcPath(import.meta.url, 'routes.js')
  ];

  for (const fullPath of requiredPaths) {
    if (!await fs.pathExists(fullPath)) {
      const relativePath = path.relative(projectRoot, fullPath);
      throw new Error(`Required file not found: ${relativePath}`);
    }
  }
}

/**
 * Prints summary of generated bundles
 */
function printSummary(result, startTime, options = {}) {
  const { bundles, config, files } = result;
  const duration = ((Date.now() - startTime) / 1000).toFixed(2);
  const beforeRequests = config.stats.totalComponents;
  const afterRequests = files.length;
  const improvement = beforeRequests > 0
    ? Math.round((1 - afterRequests / beforeRequests) * 100)
    : 0;
  const routeCount = Object.keys(bundles.routes).length;

  Print.success(`Bundles generated in ${duration}s`);
  Print.newLine();

  if (options.verbose) {
    // Critical bundle
    if (bundles.critical.components.length > 0) {
      Print.subtitle('Critical bundle');
      console.log(`  Components: ${bundles.critical.components.length}`);
      console.log(`  Size: ${(bundles.critical.size / 1024).toFixed(1)} KB`);
      console.log(`  File: ${bundles.critical.file}`);
      Print.newLine();
    }

    // Route bundles
    if (routeCount > 0) {
      Print.subtitle(`Route bundles (${routeCount})`);

      for (const [key, bundle] of Object.entries(bundles.routes)) {
        console.log(`  ${key}`);
        const routeDisplay = Array.isArray(bundle.path) ? `${bundle.path.length} routes` : (bundle.path || key);
        console.log(`    Route: ${routeDisplay}`);
        console.log(`    Components: ${bundle.components.length}`);
        console.log(`    Size: ${(bundle.size / 1024).toFixed(1)} KB`);
        console.log(`    File: ${bundle.file}`);
      }
      Print.newLine();
    }
  }

  // One summary for both modes. The per-route detail above is opt-in because a
  // large app has dozens of bundles and the list drowns the build result.
  Print.subtitle('Bundles');
  console.log(`  Strategy: ${config.strategy}`);
  console.log(`  Components: ${config.stats.totalComponents}`);
  console.log(`  Bundles: ${files.length}`);
  if (bundles.critical.components.length > 0) {
    console.log(`  Critical: ${bundles.critical.components.length} components, ${(bundles.critical.size / 1024).toFixed(1)} KB`);
  }
  if (routeCount > 0) {
    console.log(`  Routes: ${routeCount}`);
  }
  console.log(`  Requests: ${beforeRequests} → ${afterRequests} (${improvement}% fewer)`);
}

/**
 * Subcommand: Clean bundles
 */
export async function cleanBundles(options = {}) {
  const asJson = Boolean(options?.json);
  const bundlesPath = getDistPath(import.meta.url, 'bundles');
  const legacyPath = getSrcPath(import.meta.url, 'bundles');
  const findings = [];

  try {
    if (!asJson) Print.title('Cleaning bundles');

    // Checked before any early return: a project that upgraded and never rebuilt
    // only has the old folder, and that is the case the hint exists for.
    const hasLegacy = await fs.pathExists(legacyPath);
    if (hasLegacy) {
      if (asJson) {
        findings.push({
          severity: 'warning',
          code: 'bundle.legacy-dir',
          file: 'src/bundles',
          line: null,
          component: null,
          prop: null,
          message: 'Found a legacy src/bundles folder. Bundles live in dist/bundles now.',
          fix: 'Remove src/bundles when convenient.'
        });
      } else {
        Print.info('Found a legacy src/bundles folder. Bundles live in dist/bundles now; remove it when convenient.');
      }
    }

    if (!await fs.pathExists(bundlesPath)) {
      if (asJson) {
        reportCommandGate({
          ok: true,
          command: 'slice build clean',
          findings,
          data: { deleted: [], count: 0, hasLegacy },
          json: true
        });
        return true;
      }
      Print.warning('No bundles found to clean');
      return true;
    }

    const files = await fs.readdir(bundlesPath);
    // Includes the .br/.gz siblings `slice build --compress` writes; leaving them
    // behind keeps the server answering /bundles/bundle.config.json from a stale
    // precompressed copy.
    const generated = files.filter(
      (file) => file.startsWith('slice-bundle.') || file.startsWith('slice-chunk.') || file.startsWith('bundle.config.')
    );

    if (generated.length === 0) {
      if (asJson) {
        reportCommandGate({
          ok: true,
          command: 'slice build clean',
          findings,
          data: { deleted: [], count: 0, hasLegacy },
          json: true
        });
        return true;
      }
      Print.warning('No bundles found to clean');
      return true;
    }

    const deleted = [];
    for (const file of generated) {
      await fs.remove(path.join(bundlesPath, file));
      deleted.push(`dist/bundles/${file}`);
      if (!asJson) console.log(`   Deleted: bundles/${file}`);
    }

    // Only remove the folder when this command emptied it: dist/bundles may hold
    // something else the project put there.
    if ((await fs.readdir(bundlesPath)).length === 0) {
      await fs.remove(bundlesPath);
    }

    if (asJson) {
      reportCommandGate({
        ok: true,
        command: 'slice build clean',
        findings,
        data: { deleted, count: deleted.length, hasLegacy },
        json: true
      });
      return true;
    }

    Print.newLine();
    Print.success(`${generated.length} files deleted`);
    return true;

  } catch (error) {
    if (asJson) {
      return reportAgenticError({
        command: 'slice build clean',
        code: 'bundle.clean-failed',
        file: 'dist/bundles',
        message: `Error cleaning bundles: ${error.message}`,
        fix: 'Verify write permissions on dist/bundles and re-run "slice build clean".',
        json: true
      });
    }
    Print.stack(error);
    throw error;
  }
}

/**
 * Subcommand: Bundle information
 */
export async function bundleInfo(options = {}) {
  const asJson = Boolean(options?.json);
  const configPath = getDistPath(import.meta.url, 'bundles', 'bundle.config.json');

  try {
    if (!await fs.pathExists(configPath)) {
      return reportAgenticError({
        command: 'slice build info',
        code: 'bundle.config-missing',
        file: 'dist/bundles/bundle.config.json',
        message: 'Bundle configuration not found.',
        fix: 'Run "slice build" first to generate production bundles.',
        json: asJson,
        setExitCode: false
      });
    }

    const config = await fs.readJson(configPath);

    if (asJson) {
      emitJsonResult({
        ok: true,
        command: 'slice build info',
        summary: { errors: 0, warnings: 0 },
        findings: [],
        nextSteps: [],
        data: config
      });
      return true;
    }

    Print.title('Bundle information');
    Print.newLine();

    Print.info('Configuration:');
    console.log(`   Version: ${config.version}`);
    console.log(`   Strategy: ${config.strategy}`);
    console.log(`   Generated: ${new Date(config.generated).toLocaleString()}`);
    Print.newLine();

    Print.info('Statistics:');
    console.log(`   Total components: ${config.stats.totalComponents}`);
    console.log(`   Total routes: ${config.stats.totalRoutes}`);
    console.log(`   Shared components: ${config.stats.sharedComponents} (${config.stats.sharedPercentage}%)`);
    console.log(`   Total size: ${(config.stats.totalSize / 1024).toFixed(1)} KB`);
    Print.newLine();

    Print.info('Bundles:');

    // Critical
    if (config.bundles.critical) {
      console.log(`   Critical: ${config.bundles.critical.components.length} components, ${(config.bundles.critical.size / 1024).toFixed(1)} KB`);
    }

    // Routes
    const routeCount = Object.keys(config.bundles.routes).length;
    console.log(`   Routes: ${routeCount} bundles`);

    for (const [key, bundle] of Object.entries(config.bundles.routes)) {
      console.log(`     ${key}: ${bundle.components.length} components, ${(bundle.size / 1024).toFixed(1)} KB`);
    }
    return true;
  } catch (error) {
    return reportAgenticError({
      command: 'slice build info',
      code: 'bundle.info-failed',
      file: 'dist/bundles/bundle.config.json',
      message: `Error reading bundle information: ${error.message}`,
      fix: 'Run "slice build" to regenerate dist/bundles/bundle.config.json.',
      json: asJson,
      setExitCode: false
    });
  }
}
