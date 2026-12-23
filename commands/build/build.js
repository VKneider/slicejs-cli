import fs from 'fs-extra';
import path from 'path';
import bundle from '../bundle/bundle.js';
import buildProduction, { serveProductionBuild } from '../buildProduction/buildProduction.js';
import {
  validateProject,
  validateServerEntry,
  classifyValidation,
  formatAgenticIssue,
  buildAgenticNextSteps
} from '../utils/ProjectValidation.js';
import { getProjectRoot, getDistPath } from '../utils/PathHelper.js';
import { precompressDirectory } from '../utils/compressAssets.js';
import { checkDocs } from '../docs/index.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';
import Print from '../Print.js';

export default async function build(options = {}) {
  const minify = options.minify !== false;
  const obfuscate = options.obfuscate !== false;
  const asJson = Boolean(options.json);
  const silent = asJson || Boolean(options.silent);
  const buildStart = Date.now();
  const projectRoot = getProjectRoot(import.meta.url);
  const reportResult = (payload) => {
    if (typeof options.onResult === 'function') options.onResult(payload);
  };

  if (asJson && (options.preview || options.serve)) {
    return reportAgenticError({
      command: 'slice build',
      code: 'build.invalid-flag-combination',
      message: 'Cannot combine --json with --preview or --serve (long-running server modes).',
      fix: 'Run "slice build --json" without --preview/--serve, then start the server separately with "slice start".',
      json: true
    });
  }

  if (options.analyze) {
    const res = await bundle({ analyze: true, verbose: options.verbose, json: asJson, silent: options.silent });
    return res?.ok !== false;
  }

  if (options.serve) {
    await serveProductionBuild(options.port);
    return true;
  }

  // One static pass: config rules, components and routes. `slice doctor`
  // reports exactly this result, so a green doctor means the build's pre-flight
  // passes. `--no-validate` skips the component findings; config and routes
  // always run, because both produce a broken deployment rather than a style
  // issue.
  const validation = await validateProject({
    projectRoot,
    skipComponents: options.validate === false,
    // CSS scoping is a doctor advisory: it never blocks, and on an existing app
    // it can be dozens of lines that do not belong in a build log.
    includeCss: false
  });
  // The server entry is not part of the bundle, but a deploy with a broken
  // api/index.js is a broken deploy: it joins the same blocking list.
  const server = await validateServerEntry({ projectRoot });
  const { blocking, advisory } = classifyValidation({ ...validation, ...server });

  if (validation.configErrors.length > 0) {
    const configFindings = validation.configErrors.map((problem) => ({
      severity: 'error',
      code: problem.code || 'config.invalid-rule',
      file: problem.file || 'src/sliceConfig.json',
      line: problem.line ?? null,
      component: problem.path || null,
      prop: null,
      message: `${problem.path} ${problem.message}`,
      fix: problem.fix || 'Fix src/sliceConfig.json and run "slice build" again.'
    }));
    reportResult({ ok: false, findings: configFindings });
    if (asJson) {
      reportCommandGate({
        ok: false,
        command: 'slice build',
        findings: configFindings,
        nextSteps: ['Fix src/sliceConfig.json above, then re-run "slice doctor && slice build".'],
        json: true
      });
      return false;
    }
    if (!silent) {
      Print.error(`Build blocked: ${validation.configErrors.length} sliceConfig.json error(s) found.`);
      for (const finding of configFindings) {
        console.error(formatAgenticIssue(finding));
      }
      Print.newLine();
      Print.info('How to proceed: Fix src/sliceConfig.json above, then re-run "slice doctor && slice build".');
    }
    process.exitCode = 1;
    return false;
  }

  if (blocking.length > 0) {
    const steps = buildAgenticNextSteps({ blocking, advisory: [], command: 'slice build' });
    reportResult({ ok: false, findings: blocking });
    if (asJson) {
      reportCommandGate({
        ok: false,
        command: 'slice build',
        findings: [...blocking, ...advisory],
        nextSteps: steps,
        json: true
      });
      return false;
    }
    if (!silent) {
      Print.error(`Build blocked: ${blocking.length} issue(s) found.`);
      for (const issue of blocking) {
        console.error(formatAgenticIssue(issue));
      }
      Print.newLine();
      Print.subtitle('How to proceed');
      steps.forEach((step, idx) => Print.step(idx + 1, step));
      Print.info('Bypass component checks with "slice build --no-validate" (not recommended).');
    }
    process.exitCode = 1;
    return false;
  }

  const allFindings = [...advisory];

  if (!silent && advisory.length > 0) {
    Print.warning(`Build validation reported ${advisory.length} advisory warning(s):`);
    for (const issue of advisory) {
      console.error(formatAgenticIssue(issue));
    }
  }

  // Projects created with the documentation scaffold must keep their generated
  // docs current. Older projects without AGENTS.md/docs/events are untouched.
  if (
    await fs.pathExists(path.join(projectRoot, 'AGENTS.md')) &&
    await fs.pathExists(path.join(projectRoot, 'docs', 'events', 'index.md'))
  ) {
    const docs = await checkDocs({ projectRoot, target: 'all', silent: true });
    if (!docs.ok) {
      const docFindings = Array.isArray(docs.findings) ? docs.findings : [];
      const steps = [
        'Run "slice docs generate" to refresh AGENTS.md inventories, generated types, and event docs.',
        'Re-run "slice doctor && slice build" to verify.'
      ];
      reportResult({ ok: false, findings: [...allFindings, ...docFindings] });
      if (asJson) {
        reportCommandGate({
          ok: false,
          command: 'slice build',
          findings: [...allFindings, ...docFindings],
          nextSteps: steps,
          json: true
        });
        return false;
      }
      if (!silent) {
        for (const finding of docFindings) {
          console.error(formatAgenticIssue(finding));
        }
        Print.error(`Build blocked: ${docs.issues.length} generated documentation artifact(s) are out of date.`);
        Print.subtitle('How to proceed');
        steps.forEach((step, idx) => Print.step(idx + 1, step));
      }
      process.exitCode = 1;
      return false;
    }
    if (!silent) Print.success('Documentation is current (all).');
  }

  let prodDetails = null;
  const success = await buildProduction({
    ...options,
    minify,
    obfuscate,
    silent,
    onResult: (details) => { prodDetails = details; }
  });
  if (Array.isArray(prodDetails?.findings)) {
    allFindings.push(...prodDetails.findings);
  }
  if (!success) {
    reportResult({ ok: false, findings: allFindings });
    if (asJson) {
      reportCommandGate({
        ok: false,
        command: 'slice build',
        findings: allFindings,
        json: true
      });
    } else {
      process.exitCode = 1;
    }
    return false;
  }

  let bundleDetails;
  try {
    bundleDetails = await bundle({
      verbose: options.verbose && !silent,
      minify,
      obfuscate,
      output: 'dist',
      strictExternal: options.strictExternal,
      sourcemap: options.sourcemap,
      // Content-hashed filenames are enabled by default in production builds for
      // immutable CDN/browser caching; pass `--no-hash-filenames` to opt out.
      hashFilenames: options.hashFilenames !== false,
      includeDevtools: Boolean(options.includeDevtools),
      bundler: options.legacyBundler ? 'v2' : 'esm',
      silent
    });
  } catch (error) {
    const errFinding = {
      severity: 'error',
      code: 'bundle.failed',
      file: null,
      line: null,
      component: null,
      prop: null,
      message: error.message,
      fix: 'Fix the bundling error above and re-run "slice doctor && slice build".'
    };
    allFindings.push(errFinding);
    reportResult({ ok: false, findings: allFindings });
    if (asJson) {
      reportCommandGate({
        ok: false,
        command: 'slice build',
        findings: allFindings,
        json: true
      });
      return false;
    }
    throw error;
  }

  if (Array.isArray(bundleDetails?.warnings)) {
    allFindings.push(...bundleDetails.warnings);
  }

  let compressionStats = null;
  if (options.compress) {
    if (!silent) Print.info('Precompressing assets (gzip + brotli)...');
    const stats = await precompressDirectory(getDistPath(import.meta.url), { silent });
    compressionStats = {
      files: stats.files,
      originalBytes: stats.originalBytes,
      gzipBytes: stats.gzipBytes,
      brotliBytes: stats.brotliBytes
    };
    for (const err of stats.errors || []) {
      allFindings.push({
        severity: 'warning',
        code: 'build.compress-failed',
        file: path.relative(projectRoot, err.file).replace(/\\/g, '/'),
        line: null,
        component: null,
        prop: null,
        message: `Could not precompress ${path.relative(projectRoot, err.file).replace(/\\/g, '/')}: ${err.message}`,
        fix: 'Verify file permissions in dist/ and re-run "slice build --compress".'
      });
    }
    if (!silent) {
      if (stats.files > 0) {
        const pct = (n) => `${Math.round((1 - n / stats.originalBytes) * 100)}%`;
        Print.info(`Precompressed ${stats.files} file(s): ${(stats.originalBytes / 1024).toFixed(0)} KB → gzip ${(stats.gzipBytes / 1024).toFixed(0)} KB (${pct(stats.gzipBytes)}), brotli ${(stats.brotliBytes / 1024).toFixed(0)} KB (${pct(stats.brotliBytes)})`);
      } else {
        Print.info('No compressible assets found to precompress.');
      }
    }
  }

  const elapsedMs = Date.now() - buildStart;
  const elapsed = (elapsedMs / 1000).toFixed(1);
  const buildData = {
    elapsedMs,
    fileCount: prodDetails?.fileCount ?? null,
    envKeys: prodDetails?.envKeys ?? 0,
    size: prodDetails?.sizeStats ?? null,
    bundles: bundleDetails?.summary ?? null,
    ...(compressionStats ? { compression: compressionStats } : {})
  };
  reportResult({ ok: true, findings: allFindings, data: buildData });

  if (asJson) {
    reportCommandGate({
      ok: true,
      command: 'slice build',
      findings: allFindings,
      data: buildData,
      nextSteps: ['Serve the production build with "slice start".'],
      json: true
    });
    return true;
  }

  if (!silent) {
    Print.newLine();
    Print.success(`Build completed in ${elapsed}s`);

    if (options.preview) {
      await serveProductionBuild(options.port);
    } else {
      Print.newLine();
      Print.subtitle('Next steps');
      Print.commandExample('Serve the production build', 'slice start');
    }
  }

  return true;
}
