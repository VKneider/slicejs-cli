// slice setup lint — add linting to a project that already exists.
//
// `slice init` does not decide this for you: ESLint is a choice (some projects
// use another linter, some none), and init only runs once. This command is
// idempotent, never overwrites an eslint config you wrote, and works on any
// Slice project.

import fs from 'fs-extra';
import path from 'node:path';
import { execSync } from 'node:child_process';
import Print from '../Print.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';
import { installCommand, resolvePackageManager, runScriptCommand } from '../utils/PackageManager.js';
import { runGenerateTypes } from '../types/types.js';

export const ESLINT_CONFIG_FILE = 'eslint.config.js';

/** The config written when the project has none. */
export const eslintConfigContent = `import slice from 'slicejs-cli/eslint-config.js';

export default [...slice];
`;

const LINT_SCRIPTS = {
  lint: 'slice lint',
  'lint:fix': 'slice lint --fix'
};

const TYPE_SCRIPTS = {
  // Same command init writes, so a project set up later has the script too.
  'slice:types': 'node ./node_modules/slicejs-cli/client.js types generate',
  typecheck: 'slice typecheck'
};

const hasLocalPackage = (projectRoot, name) => fs.pathExistsSync(
  path.join(projectRoot, 'node_modules', name, 'package.json')
);

/**
 * Inspects, installs and writes. `runInstall` is injectable so the tests do not
 * touch the network.
 */
export async function setupLint({ projectRoot, dryRun = false, withTypes = false, runInstall = null, silent = false }) {
  const packagePath = path.join(projectRoot, 'package.json');
  if (!(await fs.pathExists(packagePath))) {
    return {
      ok: false,
      error: 'No package.json here. Run this from the root of a Slice project.',
      actions: []
    };
  }

  const pkg = await fs.readJson(packagePath);
  const packageManager = resolvePackageManager(projectRoot).name;
  const actions = [];

  // 1. The tools the config and the command need, as devDependencies.
  const required = withTypes ? ['eslint', 'slicejs-cli', 'typescript'] : ['eslint', 'slicejs-cli'];
  const missing = required.filter((name) => !hasLocalPackage(projectRoot, name));
  if (missing.length > 0) {
    const command = installCommand(packageManager, missing.join(' '), { dev: true });
    actions.push({ kind: 'install', detail: command });
    if (!dryRun) {
      if (runInstall) await runInstall(command);
      else execSync(command, { cwd: projectRoot, stdio: 'inherit' });
    }
  }

  // 2. The config, only when there is none. A project may have its own, and it
  //    may use another linter entirely: never overwrite it.
  const configPath = path.join(projectRoot, ESLINT_CONFIG_FILE);
  const hasConfig = await fs.pathExists(configPath);
  if (!hasConfig) {
    actions.push({ kind: 'write', detail: ESLINT_CONFIG_FILE });
    if (!dryRun) await fs.writeFile(configPath, eslintConfigContent, 'utf8');
  } else {
    actions.push({ kind: 'keep', detail: `${ESLINT_CONFIG_FILE} already exists` });
  }

  // 3. Scripts, without clobbering what the project already wires.
  const scripts = { ...(pkg.scripts || {}) };
  const scriptChanges = [];
  const wanted = withTypes ? { ...LINT_SCRIPTS, ...TYPE_SCRIPTS } : LINT_SCRIPTS;
  for (const [name, command] of Object.entries(wanted)) {
    if (scripts[name] === undefined) {
      scripts[name] = command;
      scriptChanges.push({ name, command });
    } else if (scripts[name] !== command) {
      actions.push({ kind: 'keep', detail: `script "${name}" already set to "${scripts[name]}"` });
    }
  }

  if (scriptChanges.length > 0) {
    actions.push({ kind: 'scripts', detail: scriptChanges.map((change) => `${change.name}: ${change.command}`).join(', ') });
    if (!dryRun) {
      await fs.writeJson(packagePath, { ...pkg, scripts }, { spaces: 2 });
    }
  }

  // With TypeScript installed, generate the declarations and the jsconfig so
  // `slice typecheck` works immediately. Only when the project has components.
  if (withTypes && !dryRun && await fs.pathExists(path.join(projectRoot, 'src', 'Components', 'components.js'))) {
    try {
      await runGenerateTypes({
        projectRoot,
        outputPath: path.join(projectRoot, 'src', 'slice-build.generated.d.ts'),
        silent
      });
      actions.push({ kind: 'types', detail: 'src/slice-build.generated.d.ts + jsconfig.json' });
    } catch (error) {
      actions.push({ kind: 'types-failed', detail: error.message });
    }
  }

  return { ok: true, actions, dryRun };
}

export default async function setupLintCommand(options = {}, projectRoot) {
  const dryRun = Boolean(options.dryRun);
  const asJson = Boolean(options.json);

  let result;
  try {
    result = await setupLint({ projectRoot, dryRun, withTypes: Boolean(options.withTypes), silent: asJson });
  } catch (error) {
    return reportAgenticError({
      command: 'slice setup lint',
      code: 'setup.lint-failed',
      message: `slice setup lint: ${error.message}`,
      fix: 'Check package.json and network/package-manager availability, then re-run "slice setup lint".',
      json: asJson
    });
  }

  if (!result.ok) {
    return reportAgenticError({
      command: 'slice setup lint',
      code: 'setup.lint-invalid-project',
      file: 'package.json',
      message: result.error,
      fix: 'Run this command from a Slice.js project root containing package.json.',
      json: asJson
    });
  }

  const pm = resolvePackageManager(projectRoot).name;
  const lintScriptCmd = runScriptCommand(pm, 'lint');

  if (asJson) {
    const findings = result.actions
      .filter((a) => a.kind === 'types-failed')
      .map((a) => ({
        severity: 'warning',
        code: 'setup.types-failed',
        file: 'src/slice-build.generated.d.ts',
        line: null,
        component: null,
        prop: null,
        message: `Could not generate declarations: ${a.detail}`,
        fix: 'Run "slice types generate --json" to inspect the declaration error.'
      }));
    reportCommandGate({
      ok: true,
      command: 'slice setup lint',
      findings,
      data: {
        dryRun,
        withTypes: Boolean(options.withTypes),
        actions: result.actions
      },
      nextSteps: dryRun
        ? ['Re-run "slice setup lint" without --dry-run to apply changes.']
        : [`Run "slice lint --json" (or "${lintScriptCmd}") to verify the project.`],
      json: true
    });
    return true;
  }

  for (const action of result.actions) {
    if (action.kind === 'install') Print.info(`Install devDependencies: ${action.detail}`);
    else if (action.kind === 'write') Print.success(`Created ${action.detail}`);
    else if (action.kind === 'scripts') Print.success(`Added scripts: ${action.detail}`);
    else if (action.kind === 'types') Print.success(`Generated declarations: ${action.detail}`);
    else if (action.kind === 'types-failed') Print.warning(`Could not generate the declarations: ${action.detail}`);
    else Print.info(action.detail);
  }

  if (dryRun) {
    Print.info('Dry run: nothing was written.');
    return true;
  }

  Print.newLine();
  Print.success(`Linting is set up. Run "slice lint" (or "${lintScriptCmd}").`);
  return true;
}
