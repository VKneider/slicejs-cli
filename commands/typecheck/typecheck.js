// slice typecheck — run the project's TypeScript over the JS, using the jsconfig
// that `slice types generate` maintains (`allowJs` + `checkJs`).
//
// ESLint does not type-check (no tsconfig, no type information). This is the
// compiler step: it compares the code against the generated prop and event
// declarations. TypeScript is the project's devDependency, like ESLint.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import Print from '../Print.js';
import { runTypeRefresh } from '../lint/lint.js';
import { reportTypesRefresh } from '../lint/types.js';
import { emitJsonResult, reportAgenticError } from '../utils/DiagnosticReporter.js';

/** The project's own tsc, or null when TypeScript is not installed. */
export function resolveTypeScript(projectRoot) {
  try {
    const require = createRequire(path.join(projectRoot, 'package.json'));
    const pkgPath = require.resolve('typescript/package.json');
    return path.join(path.dirname(pkgPath), 'bin', 'tsc');
  } catch {
    return null;
  }
}

/** The config to type-check with: explicit, jsconfig.json, or tsconfig.json. */
export function resolveProjectConfig(projectRoot, explicit = null) {
  const candidates = explicit ? [explicit] : ['jsconfig.json', 'tsconfig.json'];
  for (const candidate of candidates) {
    const file = path.isAbsolute(candidate) ? candidate : path.join(projectRoot, candidate);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function parseTscDiagnostics(output, projectRoot) {
  const findings = [];
  const filePattern = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
  const globalPattern = /^(error|warning)\s+(TS\d+):\s+(.+)$/;
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const match = rawLine.match(filePattern);
    if (match) {
      const [, rawFile, lineStr, , severity, code, message] = match;
      const rel = path.isAbsolute(rawFile)
        ? path.relative(projectRoot, rawFile).replace(/\\/g, '/')
        : rawFile.replace(/\\/g, '/');
      findings.push({
        severity,
        code: `tsc.${code}`,
        file: rel,
        line: Number(lineStr),
        component: null,
        prop: null,
        message: message.trim(),
        fix: `Fix ${code} at ${rel}:${lineStr} and re-run "slice typecheck".`
      });
      continue;
    }
    const globalMatch = rawLine.match(globalPattern);
    if (globalMatch) {
      const [, severity, code, message] = globalMatch;
      findings.push({
        severity,
        code: `tsc.${code}`,
        file: null,
        line: null,
        component: null,
        prop: null,
        message: message.trim(),
        fix: `Fix TypeScript configuration error ${code} and re-run "slice typecheck".`
      });
    }
  }
  return findings;
}

export default async function typecheckCommand(options = {}, projectRoot) {
  const asJson = Boolean(options?.json);
  const preFindings = [];

  // Check the declarations that exist now, not the ones from before the last
  // `slice get`: the registry changed, so the .d.ts has to follow.
  if (options.types !== false) {
    try {
      const types = await runTypeRefresh(projectRoot, options);
      if (types && !asJson) reportTypesRefresh(types, projectRoot);
      if (asJson && Array.isArray(types?.warnings)) {
        preFindings.push(...types.warnings);
      }
    } catch (error) {
      preFindings.push({
        severity: 'warning',
        code: 'typecheck.types-refresh-failed',
        file: 'src/slice-build.generated.d.ts',
        line: null,
        component: null,
        prop: null,
        message: `Could not refresh the generated types: ${error.message}`,
        fix: 'Run "slice types generate --json" to inspect the declaration error.'
      });
      if (!asJson) Print.warning(`Could not refresh the generated types: ${error.message}`);
    }
  }

  const tsc = resolveTypeScript(projectRoot);
  if (!tsc) {
    return reportAgenticError({
      command: 'slice typecheck',
      code: 'typecheck.typescript-missing',
      file: 'package.json',
      message: 'TypeScript is not installed in this project.',
      fix: 'Run "slice setup lint --with-types" (or install typescript as a devDependency).',
      json: asJson
    });
  }

  const config = resolveProjectConfig(projectRoot, options.project);
  if (!config) {
    return reportAgenticError({
      command: 'slice typecheck',
      code: 'typecheck.config-missing',
      file: 'jsconfig.json',
      message: 'No jsconfig.json or tsconfig.json found: nothing to type-check with.',
      fix: 'Run "slice types generate" to create jsconfig.json and the generated Slice declarations.',
      json: asJson
    });
  }

  const result = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false', '-p', config], {
    cwd: projectRoot,
    stdio: asJson ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: asJson ? 'utf8' : undefined,
    env: process.env
  });

  if (result.error) {
    return reportAgenticError({
      command: 'slice typecheck',
      code: 'typecheck.spawn-failed',
      message: `Could not run tsc: ${result.error.message}`,
      fix: 'Verify TypeScript installation and re-run "slice typecheck".',
      json: asJson
    });
  }

  if (asJson) {
    const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
    const tscFindings = parseTscDiagnostics(combined, projectRoot);
    const findings = [...preFindings, ...tscFindings];
    const ok = result.status === 0;
    if (!ok && tscFindings.length === 0) {
      findings.push({
        severity: 'error',
        code: 'tsc.failed',
        file: path.relative(projectRoot, config).replace(/\\/g, '/'),
        line: null,
        component: null,
        prop: null,
        message: combined.trim() || `tsc exited with status ${result.status}`,
        fix: 'Inspect the TypeScript error above (or re-run "slice typecheck" without --json).'
      });
    }
    const errors = findings.filter((f) => f.severity === 'error');
    const warnings = findings.filter((f) => f.severity !== 'error');
    emitJsonResult({
      ok,
      command: 'slice typecheck',
      summary: { errors: errors.length, warnings: warnings.length },
      findings,
      nextSteps: ok ? [] : ['Fix the TypeScript diagnostics above and re-run "slice typecheck".']
    });
    if (!ok) process.exitCode = result.status || 1;
    return ok;
  }

  if (result.status !== 0) {
    process.exitCode = result.status || 1;
    return false;
  }

  return true;
}
