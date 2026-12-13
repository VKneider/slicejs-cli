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
import Print from '../Print.js';

export default async function build(options = {}) {
  const minify = options.minify !== false;
  const obfuscate = options.obfuscate !== false;
  const buildStart = Date.now();

  if (options.analyze) {
    return bundle({ analyze: true, verbose: options.verbose });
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
    projectRoot: getProjectRoot(import.meta.url),
    skipComponents: options.validate === false,
    // CSS scoping is a doctor advisory: it never blocks, and on an existing app
    // it can be dozens of lines that do not belong in a build log.
    includeCss: false
  });
  // The server entry is not part of the bundle, but a deploy with a broken
  // api/index.js is a broken deploy: it joins the same blocking list.
  const server = await validateServerEntry({ projectRoot: getProjectRoot(import.meta.url) });
  const { blocking, advisory } = classifyValidation({ ...validation, ...server });

  if (validation.configErrors.length > 0) {
    Print.error(`Build blocked: ${validation.configErrors.length} sliceConfig.json error(s) found.`);
    for (const problem of validation.configErrors) {
      console.error(formatAgenticIssue({
        severity: 'error',
        code: problem.code || 'config.invalid-rule',
        file: problem.file || 'src/sliceConfig.json',
        line: problem.line ?? null,
        component: problem.path,
        message: `${problem.path} ${problem.message}`,
        fix: problem.fix || 'Fix src/sliceConfig.json and run "slice build" again.'
      }));
    }
    Print.newLine();
    Print.info('How to proceed: Fix src/sliceConfig.json above, then re-run "slice doctor && slice build".');
    process.exit(1);
  }

  if (blocking.length > 0) {
    Print.error(`Build blocked: ${blocking.length} issue(s) found.`);
    for (const issue of blocking) {
      console.error(formatAgenticIssue(issue));
    }
    Print.newLine();
    const steps = buildAgenticNextSteps({ blocking, advisory: [], command: 'slice build' });
    Print.subtitle('How to proceed');
    steps.forEach((step, idx) => Print.step(idx + 1, step));
    Print.info('Bypass component checks with "slice build --no-validate" (not recommended).');
    process.exit(1);
  }

  if (advisory.length > 0) {
    Print.warning(`Build validation reported ${advisory.length} advisory warning(s):`);
    for (const issue of advisory) {
      console.log(formatAgenticIssue(issue));
    }
  }

  // Projects created with the documentation scaffold must keep their generated
  // docs current. Older projects without AGENTS.md/docs/events are untouched.
  const projectRoot = getProjectRoot(import.meta.url);
  if (
    await fs.pathExists(path.join(projectRoot, 'AGENTS.md')) &&
    await fs.pathExists(path.join(projectRoot, 'docs', 'events', 'index.md'))
  ) {
    const docs = await checkDocs({ projectRoot, target: 'all' });
    if (!docs.ok) {
      Print.error(`Build blocked: ${docs.issues.length} generated documentation artifact(s) are out of date.`);
      Print.subtitle('How to proceed');
      Print.step(1, 'Run "slice docs generate" to refresh AGENTS.md inventories, generated types, and event docs.');
      Print.step(2, 'Re-run "slice doctor && slice build" to verify.');
      process.exit(1);
    }
  }

  const success = await buildProduction({
    ...options,
    minify,
    obfuscate
  });
  if (!success) {
    return false;
  }

  await bundle({
    verbose: options.verbose,
    minify,
    obfuscate,
    output: 'dist',
    strictExternal: options.strictExternal,
    sourcemap: options.sourcemap,
    hashFilenames: options.hashFilenames
  });

  if (options.compress) {
    Print.info('Precompressing assets (gzip + brotli)...');
    const stats = await precompressDirectory(getDistPath(import.meta.url));
    if (stats.files > 0) {
      const pct = (n) => `${Math.round((1 - n / stats.originalBytes) * 100)}%`;
      Print.info(`Precompressed ${stats.files} file(s): ${(stats.originalBytes / 1024).toFixed(0)} KB → gzip ${(stats.gzipBytes / 1024).toFixed(0)} KB (${pct(stats.gzipBytes)}), brotli ${(stats.brotliBytes / 1024).toFixed(0)} KB (${pct(stats.brotliBytes)})`);
    } else {
      Print.info('No compressible assets found to precompress.');
    }
  }

  const elapsed = ((Date.now() - buildStart) / 1000).toFixed(1);
  Print.newLine();
  Print.success(`Build completed in ${elapsed}s`);

  if (options.preview) {
    await serveProductionBuild(options.port);
  } else {
    Print.newLine();
    Print.subtitle('Next steps');
    Print.commandExample('Serve the production build', 'slice start');
  }

  return true;
}
