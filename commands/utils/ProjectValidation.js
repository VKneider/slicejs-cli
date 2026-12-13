// One validation pass, two consumers.
//
// `slice build` blocks the bundle on it; `slice doctor` reports it. They used to
// disagree because each one picked different fields out of the same result:
// build blocked on source errors and prop errors, doctor showed only props and
// demoted everything to a warning. The rules live in `validateComponentProps`,
// `validateRoutes` and `validateConfigRules`; this module owns the composition,
// classification, and agentic diagnostic formatting so callers share one format.

import fs from 'fs-extra';
import path from 'node:path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import { validateComponentProps, parseComponentsRegistry } from '../types/types.js';
import { describeSyntaxError, findUnresolvedRelativeImports } from './SourceDiagnostics.js';
import { getComponentsJsPath, getConfigPath } from './PathHelper.js';

const REGISTRY_CATEGORIES = new Set(['Visual', 'Service']);

/**
 * Config combinations that build fine and misbehave at runtime. Pure function:
 * both commands feed it the same object, so the rule exists once.
 */
export function validateConfigRules(config) {
  const problems = [];

  if (config?.context?.enabled && !config?.events?.enabled) {
    problems.push({
      code: 'config.context-requires-events',
      file: 'src/sliceConfig.json',
      line: null,
      path: 'context.enabled',
      message:
        'requires events.enabled: ContextManager reactivity (setState → watch/bind) runs through '
        + 'EventManager, and EventManager is only bundled when events are enabled.',
      fix: 'Set "events": { "enabled": true } in src/sliceConfig.json (or disable context.enabled).'
    });
  }

  return problems;
}

/**
 * Static checks for `src/routes.js`.
 *
 * The router fetches this file at runtime instead of bundling it, so neither
 * the bundler nor a component-only check ever looks at it. That let `slice
 * build` ship `dist/routes.js` with an import of a file that does not exist.
 */
export async function validateRoutes({ projectRoot, registeredNames = new Set() }) {
  const file = path.join(projectRoot, 'src', 'routes.js');
  const routeErrors = [];
  const routeWarnings = [];
  const routeTargets = new Map(); // componentName -> { path, line }
  let routeCount = 0;

  let source;
  try {
    source = await fs.readFile(file, 'utf8');
  } catch {
    return { routeErrors, routeWarnings, routeCount, routeTargets }; // no routes file: nothing to check
  }

  const syntax = describeSyntaxError(source, file);
  if (!syntax.ok) {
    routeErrors.push({
      code: 'route.syntax-error',
      component: 'routes.js',
      file: 'src/routes.js',
      line: syntax.line ?? null,
      message: `Syntax error at ${syntax.message}`,
      fix: `Fix the syntax error in src/routes.js${syntax.line ? `:${syntax.line}` : ''}.`
    });
    return { routeErrors, routeWarnings, routeCount, routeTargets };
  }

  const unresolved = findUnresolvedRelativeImports(source, path.dirname(file));
  if (unresolved.length > 0) {
    routeErrors.push({
      code: 'route.unresolved-import',
      component: 'routes.js',
      file: 'src/routes.js',
      line: 1,
      message:
        `cannot resolve ${unresolved.map((spec) => `"${spec}"`).join(', ')}. routes.js is served as-is and `
        + 'loaded by the browser, so an unresolved import breaks the router module and nothing navigates.',
      fix: `Fix or remove the unresolved import(s) (${unresolved.join(', ')}) in src/routes.js.`
    });
  }

  // `{ path, component: 'Name' }`. A name that is not registered does not break
  // startup: `slice.build(name)` throws when the user navigates to that route.
  // Advisory, so an app with a stale route still builds.
  const reported = new Set();
  try {
    const ast = parse(source, { sourceType: 'module', plugins: ['jsx'] });
    traverse.default(ast, {
      ObjectExpression({ node }) {
        let routePath = null;
        let componentName = null;
        let componentLine = null;

        for (const property of node.properties) {
          if (property.type !== 'ObjectProperty' || property.computed) continue;
          const key = property.name ?? property.key?.name ?? property.key?.value;
          if (property.value?.type !== 'StringLiteral') continue;

          // `:id` looks like a parameter and is never matched: the router only
          // compiles patterns containing `${`.
          if (key === 'path') {
            routePath = property.value.value;
            const colon = routePath.match(/(?:^|\/):([A-Za-z_]\w*)/);
            if (colon) {
              const line = property.loc?.start?.line ?? null;
              const fixedPath = routePath.replace(/(^|\/):([A-Za-z_]\w*)/g, '$1${$2}');
              routeWarnings.push({
                code: 'route.colon-param',
                component: 'routes.js',
                file: 'src/routes.js',
                line,
                message:
                  `route "${routePath}" uses ":${colon[1]}", which Slice never matches. `
                  + `It only compiles "\${${colon[1]}}" patterns, so this path is treated as a literal.`,
                fix: `Replace "${routePath}" with "${fixedPath}" in src/routes.js${line ? `:${line}` : ''}.`
              });
            }
            continue;
          }

          if (key !== 'component') continue;

          routeCount += 1;
          componentName = property.value.value;
          componentLine = property.loc?.start?.line ?? null;

          if (!registeredNames.has(componentName) && !reported.has(componentName)) {
            reported.add(componentName);
            routeWarnings.push({
              code: 'route.unregistered-component',
              component: 'routes.js',
              file: 'src/routes.js',
              line: componentLine,
              message:
                `a route uses component "${componentName}", which is not registered in components.js. `
                + `slice.build("${componentName}") throws when that route is visited.`,
              fix: `Create "${componentName}" with "slice component create ${componentName} -c AppComponents" or run "slice component list" to update src/Components/components.js.`
            });
          }
        }

        if (componentName && !routeTargets.has(componentName)) {
          routeTargets.set(componentName, { path: routePath || '(nested)', line: componentLine });
        }
      }
    });
  } catch { /* the syntax check above already reported it */ }

  return { routeErrors, routeWarnings, routeCount, routeTargets };
}

/**
 * `api/index.js` is the deployment entrypoint. `slice build` bundles `src/` and
 * never executes it, so a syntax error there survived every check and surfaced
 * as a 500 in production.
 */
export async function validateServerEntry({ projectRoot }) {
  const file = path.join(projectRoot, 'api', 'index.js');

  let source;
  try {
    source = await fs.readFile(file, 'utf8');
  } catch {
    return { serverErrors: [], serverWarnings: [], hasServer: false }; // static app
  }

  const syntax = describeSyntaxError(source, file);
  if (!syntax.ok) {
    return {
      serverErrors: [{
        code: 'server.syntax-error',
        component: 'api/index.js',
        file: 'api/index.js',
        line: syntax.line ?? null,
        message: `Syntax error at ${syntax.message}`,
        fix: `Fix the syntax error in api/index.js${syntax.line ? `:${syntax.line}` : ''}.`
      }],
      serverWarnings: [],
      hasServer: true
    };
  }

  return { serverErrors: [], serverWarnings: [], hasServer: true };
}

/** Config, components and routes in one result. Both commands start here. */
export async function validateProject({ projectRoot, skipComponents = false, includeCss = true }) {
  const config = readConfig(projectRoot);
  const registry = readRegistry(projectRoot);

  let components;
  if (skipComponents) {
    components = {
      errors: [],
      warnings: [],
      sourceErrors: [],
      sourceWarnings: [],
      checkedCount: 0,
      registeredCount: registry.names.size,
      componentAudits: new Map()
    };
  } else {
    try {
      components = await validateComponentProps({ projectRoot, includeCss });
    } catch (error) {
      components = {
        errors: [],
        warnings: [],
        sourceErrors: [{
          code: 'registry.parse-error',
          component: 'components.js',
          file: 'src/Components/components.js',
          line: null,
          message: error.message,
          fix: 'Regenerate src/Components/components.js with "slice component list" or fix the syntax error.'
        }],
        sourceWarnings: [],
        checkedCount: 0,
        registeredCount: 0,
        componentAudits: new Map()
      };
    }
  }

  if (registry.error && !components.sourceErrors.some((issue) => issue.component === 'components.js')) {
    components.sourceErrors.push({
      code: 'registry.parse-error',
      component: 'components.js',
      file: 'src/Components/components.js',
      line: null,
      message: registry.error,
      fix: 'Regenerate src/Components/components.js with "slice component list".'
    });
  }

  const routes = await validateRoutes({ projectRoot, registeredNames: registry.names });

  // Cross-file check: app-owned leaf route views with dynamic work must implement update()
  // so cached MultiRoute/Router revisits do not display stale data.
  if (components.componentAudits && routes.routeTargets) {
    for (const [componentName, routeMeta] of routes.routeTargets.entries()) {
      const audit = components.componentAudits.get(componentName);
      if (!audit) continue;
      if (REGISTRY_CATEGORIES.has(audit.category)) continue;
      if (!audit.extendsHTMLElement || audit.isShell || audit.hasUpdate || !audit.hasDynamicWork) continue;
      routes.routeWarnings.push({
        code: 'route.missing-update',
        component: componentName,
        file: audit.file,
        line: audit.line,
        message: `routed view for "${routeMeta.path}" has no update() method: cached MultiRoute/Router revisits will show stale data.`,
        fix: `Implement \`async update()\` in ${audit.file}${audit.line ? `:${audit.line}` : ''} to refresh data when the route is revisited or its params change.`
      });
    }
  }

  return {
    configErrors: validateConfigRules(config),
    ...components,
    routeErrors: routes.routeErrors,
    routeWarnings: routes.routeWarnings,
    routeCount: routes.routeCount
  };
}

function readConfig(projectRoot) {
  try {
    return JSON.parse(fs.readFileSync(getConfigPath(import.meta.url, projectRoot), 'utf8'));
  } catch {
    return null;
  }
}

function readRegistry(projectRoot) {
  const file = getComponentsJsPath(import.meta.url, projectRoot);
  try {
    const map = parseComponentsRegistry(fs.readFileSync(file, 'utf8'), file);
    return { names: new Set(Object.keys(map)), error: null };
  } catch (error) {
    return { names: new Set(), error: fs.existsSync(file) ? error.message : null };
  }
}

function normalizeIssue(kind, severity, issue) {
  return {
    kind,
    severity,
    code: issue.code || `${kind}.issue`,
    component: issue.component || null,
    prop: issue.prop || null,
    file: issue.file || null,
    line: issue.line ?? null,
    message: issue.message,
    fix: issue.fix || null
  };
}

/**
 * Split a component validation result into what blocks a build and what is only
 * advice. A single place, so `slice doctor` and `slice build` cannot classify
 * the same problem differently.
 */
export function classifyValidation(result = {}) {
  const blocking = [
    ...(result.serverErrors || []).map((issue) => normalizeIssue('server', 'error', issue)),
    ...(result.sourceErrors || []).map((issue) => normalizeIssue('source', 'error', issue)),
    ...(result.routeErrors || []).map((issue) => normalizeIssue('route', 'error', issue)),
    ...(result.errors || []).map((issue) => normalizeIssue('prop', 'error', issue))
  ];

  const advisory = [
    ...(result.serverWarnings || []).map((issue) => normalizeIssue('server-warning', 'warning', issue)),
    ...(result.sourceWarnings || []).map((issue) => normalizeIssue('source-warning', 'warning', issue)),
    ...(result.routeWarnings || []).map((issue) => normalizeIssue('route-warning', 'warning', issue)),
    ...(result.warnings || []).map((issue) => normalizeIssue('prop-warning', 'warning', issue))
  ];

  return { blocking, advisory };
}

/** `Component.prop — message`, or `Component — message` for source findings. */
export function describeIssue(issue) {
  return issue.prop ? `${issue.component}.${issue.prop} — ${issue.message}` : `${issue.component} — ${issue.message}`;
}

/** Location string suitable for editors and coding agents: `path/to/file.js:42`. */
export function formatIssueLocation(issue) {
  if (issue.file) {
    return issue.line ? `${issue.file}:${issue.line}` : issue.file;
  }
  if (issue.prop && issue.component) return `${issue.component}.${issue.prop}`;
  return issue.component || 'project';
}

/**
 * Agent-focused, human-readable rendering of one diagnostic finding with
 * severity symbol, rule code, exact file:line location, message, and next action.
 */
export function formatAgenticIssue(issue) {
  const symbol = issue.severity === 'error' ? '✖' : '!';
  const code = issue.code ? `[${issue.code}] ` : '';
  const loc = formatIssueLocation(issue);
  const subject = issue.prop && issue.component
    ? ` (${issue.component}.${issue.prop})`
    : issue.component && issue.file && issue.component !== issue.file
      ? ` (${issue.component})`
      : '';
  const lines = [
    `${symbol} ${code}${loc}${subject}`,
    `  ${issue.message}`
  ];
  if (issue.fix) {
    lines.push(`  → Fix: ${issue.fix}`);
  }
  return lines.join('\n');
}

/**
 * Concise, ordered remediation plan for an agent or developer after running
 * `slice doctor` or `slice build`.
 */
export function buildAgenticNextSteps({ blocking = [], advisory = [], command = 'slice doctor' } = {}) {
  const steps = [];

  if (blocking.length > 0) {
    const first = formatIssueLocation(blocking[0]);
    steps.push(
      `Fix the ${blocking.length} blocking error(s) listed above (start at ${first}) — they block "slice build".`
    );
  }

  if (advisory.length > 0) {
    const hasDocsDrift = advisory.some((item) => item.code === 'docs.drift');
    const codeWarnings = advisory.filter((item) => item.file && item.code !== 'docs.drift');
    if (codeWarnings.length > 0) {
      const firstWarn = formatIssueLocation(codeWarnings[0]);
      steps.push(
        `Review ${codeWarnings.length} code/route warning(s) (first at ${firstWarn}) to prevent runtime leaks or stale views.`
      );
    }
    if (hasDocsDrift) {
      steps.push('Run "slice docs generate" to update stale AGENTS.md inventories, types, and event docs.');
    }
    if (codeWarnings.length === 0 && !hasDocsDrift) {
      const firstWarn = formatIssueLocation(advisory[0]);
      steps.push(
        `Review ${advisory.length} advisory warning(s) (first at ${firstWarn}).`
      );
    }
  }

  if (blocking.length > 0 || advisory.length > 0) {
    const verifyCmd = command === 'slice build'
      ? 'slice doctor && slice build'
      : 'slice doctor && slice build';
    steps.push(`Re-run "${verifyCmd}" to verify all blocking errors are cleared.`);
  }

  return steps;
}
