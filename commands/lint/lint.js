// slice lint — the project's own ESLint, with the shared config available as
// `slicejs-cli/eslint-config.js`.
//
// The CLI does not bundle ESLint: the project declares it, like any other dev
// tool, and this command is a thin wrapper so `slice lint` works in scripts and
// CI without remembering the binary name.

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import Print from '../Print.js';
import { refreshGeneratedTypes, reportTypesRefresh } from './types.js';
import { emitJsonResult, reportAgenticError } from '../utils/DiagnosticReporter.js';

/** Path to the project's eslint binary, or null when it is not installed. */
export function resolveEslint(projectRoot) {
  try {
    const require = createRequire(path.join(projectRoot, 'package.json'));
    const pkgPath = require.resolve('eslint/package.json');
    return path.join(path.dirname(pkgPath), 'bin', 'eslint.js');
  } catch {
    return null;
  }
}

/** Refresh declarations unless the caller opted out with `--no-types`. */
export async function runTypeRefresh(projectRoot, options = {}) {
  if (options.types === false) return null;
  return refreshGeneratedTypes(projectRoot, undefined, { silent: Boolean(options.json || options.silent) });
}

export default async function lintCommand(options = {}, projectRoot) {
  const asJson = Boolean(options?.json);
  const preFindings = [];
  let typeRefreshFailed = false;

  // One command verifies the project: refresh the declarations the editor reads
  // before running ESLint, so they can never go stale. --no-types opts out.
  if (options.types !== false) {
    try {
      const types = await runTypeRefresh(projectRoot, options);
      if (types && !asJson) reportTypesRefresh(types, projectRoot);
      if (asJson && Array.isArray(types?.warnings)) {
        preFindings.push(...types.warnings);
      }
    } catch (error) {
      typeRefreshFailed = true;
      preFindings.push({
        severity: 'error',
        code: 'lint.types-refresh-failed',
        file: 'src/slice-build.generated.d.ts',
        line: null,
        component: null,
        prop: null,
        message: `Could not refresh the generated types: ${error.message}`,
        fix: 'Run "slice types generate --json" to inspect and fix the declaration error.'
      });
      if (!asJson) {
        Print.error(`Could not refresh the generated types: ${error.message}`);
      }
      process.exitCode = 1;
    }
  }

  const eslint = resolveEslint(projectRoot);

  if (!eslint) {
    return reportAgenticError({
      command: 'slice lint',
      code: 'lint.eslint-missing',
      file: 'package.json',
      message: 'ESLint is not installed in this project.',
      fix: 'Run "slice setup lint" (or install eslint as a devDependency and export [...slice] in eslint.config.js).',
      json: asJson
    });
  }

  const targets = options.paths?.length ? options.paths : ['.'];
  const args = [
    eslint,
    ...(options.fix ? ['--fix'] : []),
    ...(asJson ? ['--format', 'json'] : []),
    ...targets
  ];

  const result = spawnSync(process.execPath, args, {
    cwd: projectRoot,
    stdio: asJson ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: asJson ? 'utf8' : undefined,
    env: process.env
  });

  if (result.error) {
    return reportAgenticError({
      command: 'slice lint',
      code: 'lint.spawn-failed',
      message: `Could not run ESLint: ${result.error.message}`,
      fix: 'Verify ESLint installation and run "slice setup lint" if needed.',
      json: asJson
    });
  }

  if (asJson) {
    let parsed = [];
    try {
      parsed = JSON.parse(result.stdout || '[]');
    } catch {
      return reportAgenticError({
        command: 'slice lint',
        code: 'lint.invalid-output',
        message: (result.stderr || result.stdout || 'ESLint did not return valid JSON').trim(),
        fix: 'Re-run "slice lint" without --json to inspect the raw ESLint configuration error.',
        json: true
      });
    }
    const findings = [...preFindings];
    for (const fileResult of parsed) {
      const rel = path.relative(projectRoot, fileResult.filePath || '').replace(/\\/g, '/');
      for (const m of fileResult.messages || []) {
        findings.push({
          severity: m.severity === 2 ? 'error' : 'warning',
          code: m.ruleId ? `eslint.${m.ruleId}` : 'eslint.parse-error',
          file: rel || null,
          line: m.line ?? null,
          component: null,
          prop: null,
          message: m.message,
          fix: m.fix ? 'Run "slice lint --fix" to auto-fix.' : `Fix ${rel || 'file'}:${m.line ?? 1} and re-run "slice lint".`
        });
      }
    }
    const errors = findings.filter((f) => f.severity === 'error');
    const warnings = findings.filter((f) => f.severity !== 'error');
    const ok = !typeRefreshFailed && result.status === 0 && errors.length === 0;
    emitJsonResult({
      ok,
      command: 'slice lint',
      summary: { errors: errors.length, warnings: warnings.length },
      findings,
      nextSteps: ok ? [] : ['Fix the ESLint findings above (or run "slice lint --fix"), then re-run "slice lint".']
    });
    if (!ok) process.exitCode = result.status || 1;
    return ok;
  }

  if (typeRefreshFailed || result.status !== 0) {
    process.exitCode = result.status || 1;
    return false;
  }

  return true;
}
