// slice seo check — the strict, exit-code-1 gate for CI:
//   1. validates seo.json (same validator the server uses),
//   2. cross-checks it against routes.js,
//   3. compares the committed sitemap against what the manifest would produce.
//
// `slice doctor` reports the same information in a friendlier table; this one
// is meant to fail a pipeline.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Print from '../Print.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';
import {
  MANIFEST_FILE,
  SITEMAP_FILE,
  loadFrameworkSeo,
  loadManifest,
  loadSeoTranslator
} from './support.js';

export async function loadRoutes(projectRoot) {
  const candidates = [
    path.join(projectRoot, 'src', 'routes.js'),
    path.join(projectRoot, 'dist', 'routes.js')
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const module = await import(pathToFileURL(candidate).href);
    const routes = module.default ?? module.routes ?? [];
    return Array.isArray(routes) ? routes : [];
  }
  return [];
}

/** @returns {Promise<{ errors: string[], warnings: string[], sitemap: string }>} */
export async function checkSeo(options = {}) {
  const { projectRoot } = options;
  const framework = options.framework || await loadFrameworkSeo(projectRoot);
  const manifest = options.manifest || loadManifest(projectRoot).manifest;

  if (!manifest) {
    return { errors: [`${MANIFEST_FILE} not found in ${projectRoot}`], warnings: [], sitemap: 'missing' };
  }

  const routes = options.routes || await loadRoutes(projectRoot);
  const translator = options.translator ?? await loadSeoTranslator(projectRoot, framework);
  const { errors, warnings } = framework.validateSeoManifest(manifest, {
    routes,
    publicDir: path.join(projectRoot, 'src', 'public'),
    translator
  });

  let sitemap = 'ok';
  if (manifest.sitemap === false) {
    sitemap = 'disabled';
  } else {
    const file = path.join(projectRoot, SITEMAP_FILE);
    if (!fs.existsSync(file)) {
      sitemap = 'missing';
      errors.push(`${SITEMAP_FILE} is missing: run \`slice seo sitemap\``);
    } else {
      const origin = framework.normalizeOrigin(manifest.origin);
      const expected = origin ? framework.buildSitemap({ manifest, origin, translator }) : null;
      if (expected !== null && fs.readFileSync(file, 'utf8') !== expected) {
        sitemap = 'drifted';
        errors.push(`${SITEMAP_FILE} is out of date: run \`slice seo sitemap\``);
      }
    }
  }

  return { errors, warnings, sitemap, routes: routes.length };
}

export default async function checkCommand(options = {}, projectRoot) {
  const asJson = Boolean(options?.json);
  try {
    const result = await checkSeo({ projectRoot, ...options });

    const findings = [
      ...result.errors.map((message) => {
        const isSitemap = message.includes(SITEMAP_FILE);
        return {
          severity: 'error',
          code: isSitemap ? 'seo.sitemap-drift' : 'seo.manifest-error',
          file: isSitemap ? SITEMAP_FILE : MANIFEST_FILE,
          line: null,
          component: 'SEO',
          prop: null,
          message,
          fix: isSitemap
            ? 'Run "slice seo sitemap --yes" and commit the updated sitemap.'
            : `Fix ${MANIFEST_FILE} (or src/routes.js) and re-run "slice seo check".`
        };
      }),
      ...result.warnings.map((message) => ({
        severity: 'warning',
        code: 'seo.warning',
        file: MANIFEST_FILE,
        line: null,
        component: 'SEO',
        prop: null,
        message,
        fix: `Review ${MANIFEST_FILE} and re-run "slice seo check".`
      }))
    ];

    const ok = result.errors.length === 0;
    reportCommandGate({
      ok,
      command: 'slice seo check',
      findings,
      data: { sitemap: result.sitemap, routes: result.routes ?? 0 },
      successMessage: `SEO OK: sitemap ${result.sitemap}, ${result.routes} route(s) cross-checked.`,
      json: asJson
    });
    return ok;
  } catch (error) {
    return reportAgenticError({
      command: 'slice seo check',
      code: 'seo.check-failed',
      file: MANIFEST_FILE,
      message: `slice seo check failed: ${error.message}`,
      fix: 'Verify src/public/seo.json and src/routes.js are valid, then re-run "slice seo check".',
      json: asJson
    });
  }
}
