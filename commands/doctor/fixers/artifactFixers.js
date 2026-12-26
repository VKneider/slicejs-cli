/**
 * Deterministic artifact fixers for `slice doctor --fix`.
 *
 * Each fixer is idempotent, supports `dryRun`, and invokes the existing
 * in-process CLI helpers directly without spawning subshells.
 */

import fs from 'fs-extra';
import path from 'node:path';
import { generateDocs } from '../../docs/index.js';
import { generateSeoFiles } from '../../seo/sitemap.js';
import { runGenerateTypes } from '../../types/types.js';

async function scanComponentsRegistryFromConfig(projectRoot) {
  const configPath = path.join(projectRoot, 'src', 'sliceConfig.json');
  if (!(await fs.pathExists(configPath))) {
    throw new Error('src/sliceConfig.json not found');
  }
  const config = await fs.readJson(configPath);
  const registry = {};

  for (const [category, meta] of Object.entries(config.paths?.components || {})) {
    const rawPath = typeof meta === 'string' ? meta : meta?.path;
    if (!rawPath) continue;
    const clean = rawPath.replace(/^[/\\]+/, '');
    const categoryDir = path.join(projectRoot, 'src', clean);
    if (!(await fs.pathExists(categoryDir))) continue;

    const entries = await fs.readdir(categoryDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const jsFile = path.join(categoryDir, entry.name, `${entry.name}.js`);
      if (await fs.pathExists(jsFile)) {
        registry[entry.name] = category;
      }
    }
  }

  const sorted = Object.fromEntries(
    Object.entries(registry).sort(([a], [b]) => a.localeCompare(b))
  );
  return `const components = ${JSON.stringify(sorted, null, 2)};\n\nexport default components;\n`;
}

export const docsDriftFixer = {
  code: 'docs.drift',
  kind: 'artifact',
  async run({ projectRoot, dryRun }) {
    if (dryRun) {
      return {
        applied: [{
          code: 'docs.drift',
          kind: 'artifact',
          file: 'AGENTS.md',
          action: 'Would run `slice docs generate` to refresh AGENTS.md inventories, generated types, and event docs.'
        }],
        skipped: []
      };
    }

    const result = await generateDocs({ projectRoot, target: 'all', silent: true });
    const count = Array.isArray(result?.written) ? result.written.length : 0;
    return {
      applied: [{
        code: 'docs.drift',
        kind: 'artifact',
        file: 'AGENTS.md',
        action: `Ran \`slice docs generate\` (${count} file(s) written).`
      }],
      skipped: []
    };
  }
};

export const seoSitemapFixer = {
  code: 'seo.sitemap-stale',
  kind: 'artifact',
  async run({ projectRoot, dryRun }) {
    const result = await generateSeoFiles({ projectRoot, yes: true, dryRun });
    if (result.errors?.length) {
      return {
        applied: [],
        skipped: [{
          code: 'seo.sitemap-stale',
          file: 'src/public/sitemap.xml',
          reason: result.errors[0]
        }]
      };
    }

    const changed = (result.files || []).filter((f) => f.status !== 'unchanged');
    if (changed.length === 0) {
      return { applied: [], skipped: [] };
    }

    return {
      applied: changed.map((entry) => ({
        code: 'seo.sitemap-stale',
        kind: 'artifact',
        file: path.relative(projectRoot, entry.file).replace(/\\/g, '/'),
        action: dryRun
          ? `Would update ${path.basename(entry.file)} from seo.json.`
          : `Updated ${path.basename(entry.file)} from seo.json (${entry.status}).`
      })),
      skipped: []
    };
  }
};

export const registryRescanFixer = {
  codes: ['registry.parse-error', 'component.missing-file'],
  kind: 'artifact',
  async run({ projectRoot, dryRun, triggeredCode }) {
    const code = triggeredCode || 'registry.parse-error';
    const registryPath = path.join(projectRoot, 'src', 'Components', 'components.js');
    const nextContent = await scanComponentsRegistryFromConfig(projectRoot);
    const prevContent = (await fs.pathExists(registryPath))
      ? await fs.readFile(registryPath, 'utf8')
      : null;

    if (prevContent === nextContent) {
      return { applied: [], skipped: [] };
    }

    if (!dryRun) {
      await fs.ensureDir(path.dirname(registryPath));
      await fs.writeFile(registryPath, nextContent, 'utf8');
    }

    return {
      applied: [{
        code,
        kind: 'artifact',
        file: 'src/Components/components.js',
        action: dryRun
          ? 'Would rescan configured component folders and rewrite src/Components/components.js.'
          : 'Rescanned configured component folders and updated src/Components/components.js.'
      }],
      skipped: []
    };
  }
};

export const typesGenerateFixer = {
  code: 'types.missing',
  kind: 'artifact',
  async run({ projectRoot, dryRun }) {
    const outRel = 'src/slice-build.generated.d.ts';
    if (dryRun) {
      return {
        applied: [{
          code: 'types.missing',
          kind: 'artifact',
          file: outRel,
          action: 'Would run `slice types generate` to create src/slice-build.generated.d.ts and src/slice-runtime.generated.d.ts.'
        }],
        skipped: []
      };
    }

    await runGenerateTypes({ projectRoot, silent: true });
    return {
      applied: [{
        code: 'types.missing',
        kind: 'artifact',
        file: outRel,
        action: 'Generated src/slice-build.generated.d.ts and src/slice-runtime.generated.d.ts.'
      }],
      skipped: []
    };
  }
};

export const ARTIFACT_FIXERS = Object.freeze([
  docsDriftFixer,
  seoSitemapFixer,
  registryRescanFixer,
  typesGenerateFixer
]);
