/**
 * Modular project-level diagnostic rules for `slice doctor`.
 *
 * Each exported checker returns an array of normalized finding objects so new
 * project-wide checks plug cleanly into `doctor.js`.
 */

import fs from 'fs-extra';
import path from 'node:path';
import { parseJs, traverseAst, serializeExpr, isLineIgnored } from './astUtils.js';
import { collectEventRegistry, collectEventGraph } from '../../types/types.js';

const AUTO_DECLARED_EVENTS = new Set([
  'router:change',
  'router:beforeChange',
  'theme:change'
]);

const IGNORED_COMPONENT_SUBDIRS = new Set(['shared', '.git', 'node_modules']);

/**
 * Synchronous detector for duplicate component directory names across distinct
 * categories configured in `sliceConfig.json` (`paths.components`).
 * Shared by both `slice component list` and `checkDuplicateComponentNames`.
 *
 * @returns {Array<{ name: string, locations: Array<{ category: string, relDir: string, absDir: string }> }>}
 */
export function findDuplicateComponents({ projectRoot, config }) {
  const categories = config?.paths?.components;
  if (!projectRoot || !categories || typeof categories !== 'object') return [];

  const seenCategoryDirs = new Set();
  const byName = new Map();

  for (const [category, meta] of Object.entries(categories)) {
    const rawPath = typeof meta === 'string' ? meta : meta?.path;
    if (!rawPath) continue;
    const clean = rawPath.replace(/^[/\\]+/, '');
    const categoryDir = path.resolve(projectRoot, 'src', clean);
    if (seenCategoryDirs.has(categoryDir)) continue;
    seenCategoryDirs.add(categoryDir);

    if (!fs.existsSync(categoryDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(categoryDir, { withFileTypes: true });
    } catch {
      /* intentional: unreadable category directory reported by missing/permission checks */
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || IGNORED_COMPONENT_SUBDIRS.has(entry.name)) continue;

      const absDir = path.join(categoryDir, entry.name);
      const relDir = path.relative(projectRoot, absDir).replace(/\\/g, '/');
      if (!byName.has(entry.name)) byName.set(entry.name, []);
      byName.get(entry.name).push({ category, relDir, absDir });
    }
  }

  const duplicates = [];
  for (const [name, locations] of byName.entries()) {
    if (locations.length > 1) {
      duplicates.push({ name, locations });
    }
  }
  return duplicates.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Rule: `component.duplicate-name`
 * Blocking error whenever the same component name exists in two or more
 * configured categories in `sliceConfig.json`.
 */
export async function checkDuplicateComponentNames({ projectRoot, config }) {
  const duplicates = findDuplicateComponents({ projectRoot, config });
  return duplicates.map((dup) => {
    const [primary, secondary] = dup.locations;
    const locationsText = dup.locations.map((l) => `${l.category} (${l.relDir})`).join(', ');
    const prefixHint = secondary.category.replace(/(?:Visual|Service)$/, '') || secondary.category;
    const suggestedName = `${prefixHint}${dup.name}`;
    return {
      severity: 'error',
      code: 'component.duplicate-name',
      file: secondary.relDir,
      line: null,
      component: dup.name,
      prop: null,
      message: `component "${dup.name}" exists in multiple categories (${locationsText}); the later category silently overwrites the earlier one in components.js.`,
      fix: `Rename the custom/library component with a domain prefix (e.g. "${suggestedName}"), or delete the duplicate at "${secondary.relDir}" to reuse "${dup.name}" from ${primary.category}, then run "slice component list".`
    };
  });
}

/**
 * Rule: `registry.orphan-folder`
 * Detects directories under `src/Components/` that are not mapped to any
 * category in `sliceConfig.json` (`paths.components`).
 */
export async function checkOrphanComponentFolders({ projectRoot, config }) {
  const componentsRoot = path.join(projectRoot, 'src', 'Components');
  if (!config?.paths?.components || !(await fs.pathExists(componentsRoot))) return [];

  const configuredDirs = new Set();
  for (const meta of Object.values(config.paths.components)) {
    const rawPath = typeof meta === 'string' ? meta : meta?.path;
    if (!rawPath) continue;
    const clean = rawPath.replace(/^[/\\]+/, '');
    const resolved = path.resolve(projectRoot, 'src', clean);
    configuredDirs.add(resolved);
    // Also mark top-level folder under src/Components/ as owned
    const rel = path.relative(componentsRoot, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const top = rel.split(path.sep)[0];
      if (top) configuredDirs.add(path.join(componentsRoot, top));
    }
  }

  const entries = await fs.readdir(componentsRoot, { withFileTypes: true }).catch(() => []);
  const findings = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || IGNORED_COMPONENT_SUBDIRS.has(entry.name)) continue;
    const fullPath = path.join(componentsRoot, entry.name);
    if (configuredDirs.has(fullPath)) continue;

    // Only flag folders that actually contain files/subdirs (skip completely empty placeholders)
    const children = await fs.readdir(fullPath).catch(() => []);
    if (children.length === 0) continue;

    const relDir = `src/Components/${entry.name}`;
    findings.push({
      severity: 'warning',
      code: 'registry.orphan-folder',
      file: relDir,
      line: null,
      component: entry.name,
      prop: null,
      message: `folder "${relDir}" is not configured under \`paths.components\` in src/sliceConfig.json, so components inside it are invisible to \`slice component list\` and fail at runtime.`,
      fix: `Move components out of "${relDir}" into a configured category in src/sliceConfig.json, or add "${entry.name}" to \`paths.components\`.`
    });
  }

  return findings;
}

/**
 * Rule: `events.undeclared-event`
 * When the project opts into `slice.events.register(...)`, reports literal
 * event names emitted or subscribed without a matching declaration.
 */
export async function checkUndeclaredEvents({ projectRoot }) {
  let registry;
  let graph;
  try {
    registry = await collectEventRegistry({ projectRoot, silent: true });
    if (!registry || Object.keys(registry).length === 0) return [];
    graph = await collectEventGraph({ projectRoot, silent: true });
  } catch {
    return [];
  }

  const declared = new Set(Object.keys(registry));
  const findings = [];

  for (const [eventName, refs] of Object.entries(graph?.events || {})) {
    if (declared.has(eventName)) continue;
    if (AUTO_DECLARED_EVENTS.has(eventName) || eventName.startsWith('context:')) continue;

    const first = refs.emitters?.[0] || refs.listeners?.[0] || null;
    const relFile = first?.file ? String(first.file).replace(/\\/g, '/') : 'src/';
    const line = first?.line ?? null;

    if (first?.file && line) {
      const absFile = path.isAbsolute(first.file)
        ? first.file
        : path.join(projectRoot, first.file);
      const raw = await fs.readFile(absFile, 'utf8').catch(() => null);
      if (raw && isLineIgnored(raw.split(/\r?\n/), line, 'events.undeclared-event')) {
        continue;
      }
    }

    findings.push({
      severity: 'warning',
      code: 'events.undeclared-event',
      file: relFile,
      line,
      component: first?.component || eventName,
      prop: null,
      message: `event "${eventName}" is emitted/subscribed but not declared with \`slice.events.register("${eventName}", ...)\`.`,
      fix: `Register "${eventName}" via \`slice.events.register({ "${eventName}": { payload: { ... } } })\` (or fix the event name typo) at ${relFile}${line ? `:${line}` : ''}.`
    });
  }

  return findings;
}

function majorVersionOf(raw) {
  const match = String(raw || '').match(/(\d+)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

/**
 * Rule: `server.express5-sendfile-abs`
 * Flags `res.sendFile(path.join(...))` / `res.sendFile(path.resolve(...))`
 * without `{ root }` when Express >= 5 is installed or declared.
 */
export async function checkExpress5SendFile({ projectRoot }) {
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!(await fs.pathExists(pkgPath))) return [];

  let expressVersion = null;
  const installedExpress = path.join(projectRoot, 'node_modules', 'express', 'package.json');
  if (await fs.pathExists(installedExpress)) {
    const expPkg = await fs.readJson(installedExpress).catch(() => null);
    expressVersion = expPkg?.version || null;
  }
  if (!expressVersion) {
    const pkg = await fs.readJson(pkgPath).catch(() => null);
    expressVersion = pkg?.dependencies?.express || pkg?.devDependencies?.express || null;
  }

  const major = majorVersionOf(expressVersion);
  if (major === null || major < 5) return [];

  const apiDir = path.join(projectRoot, 'api');
  if (!(await fs.pathExists(apiDir))) return [];

  const entries = await fs.readdir(apiDir, { withFileTypes: true }).catch(() => []);
  const findings = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:js|mjs)$/.test(entry.name)) continue;
    const absFile = path.join(apiDir, entry.name);
    const relFile = `api/${entry.name}`;
    const source = await fs.readFile(absFile, 'utf8').catch(() => null);
    if (!source) continue;

    let ast;
    try {
      ast = parseJs(source);
    } catch {
      continue;
    }

    const lines = source.split(/\r?\n/);
    traverseAst(ast, {
      CallExpression(pathRef) {
        const callee = pathRef.node.callee;
        if (callee?.type !== 'MemberExpression' || callee.computed || callee.property?.name !== 'sendFile') return;

        const arg0 = pathRef.node.arguments?.[0];
        if (arg0?.type !== 'CallExpression') return;
        const arg0Name = serializeExpr(arg0.callee) || '';
        if (arg0Name !== 'path.join' && arg0Name !== 'path.resolve') return;

        // Safe when options object contains `root`
        const arg1 = pathRef.node.arguments?.[1];
        const hasRootOption =
          arg1?.type === 'ObjectExpression' &&
          arg1.properties.some(
            (p) => p.type === 'ObjectProperty' && !p.computed && (p.key?.name === 'root' || p.key?.value === 'root')
          );
        if (hasRootOption) return;

        const line = pathRef.node.loc?.start?.line ?? 1;
        if (isLineIgnored(lines, line, 'server.express5-sendfile-abs')) return;

        findings.push({
          severity: 'warning',
          code: 'server.express5-sendfile-abs',
          file: relFile,
          line,
          component: relFile,
          prop: null,
          message: `Express 5 rejects absolute paths passed to \`res.sendFile(${arg0Name}(...))\` without \`{ root }\` (500 Not Found in production).`,
          fix: `Pass a relative filename plus \`{ root: <dir> }\`, e.g. \`res.sendFile('index.html', { root: dir })\`, at ${relFile}:${line}.`
        });
      }
    });
  }

  return findings;
}

/**
 * Rule: `skill.version-drift`
 * Checks installed coding-agent skill copies (`.claude/skills/slice-js-developer`
 * or `.opencode/skills/slice-js-developer`) against installed framework major.
 */
export async function checkSkillVersionDrift({ projectRoot }) {
  const candidates = [
    '.claude/skills/slice-js-developer/VERSION',
    '.opencode/skills/slice-js-developer/VERSION'
  ];

  const installedFwPath = path.join(projectRoot, 'node_modules', 'slicejs-web-framework', 'package.json');
  let fwVersion = null;
  if (await fs.pathExists(installedFwPath)) {
    const fwPkg = await fs.readJson(installedFwPath).catch(() => null);
    fwVersion = fwPkg?.version || null;
  }
  if (!fwVersion) {
    const pkg = await fs.readJson(path.join(projectRoot, 'package.json')).catch(() => null);
    fwVersion = pkg?.dependencies?.['slicejs-web-framework'] || pkg?.devDependencies?.['slicejs-web-framework'] || null;
  }
  const fwMajor = majorVersionOf(fwVersion);
  if (fwMajor === null) return [];

  const findings = [];
  for (const rel of candidates) {
    const abs = path.join(projectRoot, rel);
    if (!(await fs.pathExists(abs))) continue;
    const raw = await fs.readFile(abs, 'utf8').catch(() => '');
    const targetsLine = raw.split(/\r?\n/).find((l) => l.trim().toLowerCase().startsWith('targets:'));
    if (!targetsLine) continue;
    const targetsValue = targetsLine.slice(targetsLine.indexOf(':') + 1).trim();
    const targetMajor = majorVersionOf(targetsValue);
    if (targetMajor !== null && targetMajor !== fwMajor) {
      findings.push({
        severity: 'warning',
        code: 'skill.version-drift',
        file: rel,
        line: 1,
        component: 'slice-js-developer',
        prop: null,
        message: `Installed skill at ${rel} targets "${targetsValue}", but this project uses slicejs-web-framework@${fwVersion}.`,
        fix: 'Run "slice skill add --force" to update the coding-agent skill to match your framework version.'
      });
    }
  }

  return findings;
}

/**
 * Rule: `types.missing`
 * Advises when a project has components + typecheck/jsconfig setup (or a
 * slice:types script) but `src/slice-build.generated.d.ts` has not been generated yet.
 */
export async function checkGeneratedTypesPresence({ projectRoot }) {
  const registryPath = path.join(projectRoot, 'src', 'Components', 'components.js');
  if (!(await fs.pathExists(registryPath))) return [];

  const generatedPath = path.join(projectRoot, 'src', 'slice-build.generated.d.ts');
  if (await fs.pathExists(generatedPath)) return [];

  const hasJsConfig = await fs.pathExists(path.join(projectRoot, 'jsconfig.json'));
  const hasTsConfig = await fs.pathExists(path.join(projectRoot, 'tsconfig.json'));
  const pkg = await fs.readJson(path.join(projectRoot, 'package.json')).catch(() => null);
  const hasTypesScript = Boolean(pkg?.scripts?.['slice:types'] || pkg?.scripts?.typecheck);

  if (!hasJsConfig && !hasTsConfig && !hasTypesScript) return [];

  return [{
    severity: 'warning',
    code: 'types.missing',
    file: 'src/slice-build.generated.d.ts',
    line: null,
    component: 'Types',
    prop: null,
    message: 'Generated Slice declarations (src/slice-build.generated.d.ts) are missing; IDE autocomplete and `slice typecheck` cannot validate component props or events.',
    fix: 'Run "slice doctor --fix --only types.missing" or "slice types generate".'
  }];
}
