/**
 * Unified agentic-first diagnostic reporter for slicejs-cli.
 *
 * Every command shares one finding schema:
 *   { severity: 'error'|'warning', code, file, line, component, prop, message, fix }
 * and one machine-readable JSON envelope:
 *   { ok, command, summary, findings, nextSteps, data? }
 *
 * In text mode: error findings go to stderr (`console.error`), while clean data
 * and JSON payloads go strictly to stdout (`console.log`).
 */

export function normalizeIssue(kind, severity, issue) {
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
 * Concise, ordered remediation plan for an agent or developer after running a
 * validation or gate command.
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
    const verifyCmd = command === 'slice build' || command === 'slice doctor'
      ? 'slice doctor && slice build'
      : command;
    steps.push(`Re-run "${verifyCmd}" to verify all blocking errors are cleared.`);
  }

  return steps;
}

import {
  SUPPORTED_FORMATS,
  resolveOutputFormat,
  renderFormattedDiagnostic,
  encodeToon,
  formatSarif,
  formatDiagnosticMarkdown
} from './formatters/index.js';

export {
  SUPPORTED_FORMATS,
  resolveOutputFormat,
  renderFormattedDiagnostic,
  encodeToon,
  formatSarif,
  formatDiagnosticMarkdown
};

export function emitJsonResult(payload) {
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}

/**
 * Emits a structured diagnostic payload in any non-text format (`json`, `toon`,
 * `sarif`, `md`) cleanly to stdout.
 */
export function emitFormattedResult({ format = 'json', payload, rules = [], version = '0.0.0' }) {
  const rendered = renderFormattedDiagnostic({ format, payload, rules, version });
  if (rendered !== null) {
    console.log(rendered);
  }
  return payload;
}

export function reportAgenticError({
  command = 'slice',
  code = 'cli.error',
  file = null,
  line = null,
  component = null,
  message,
  fix = null,
  json = false,
  setExitCode = true
}) {
  const finding = {
    severity: 'error',
    code,
    file,
    line,
    component,
    prop: null,
    message,
    fix
  };
  const nextSteps = fix ? [fix] : [];

  if (json) {
    emitJsonResult({
      ok: false,
      command,
      summary: { errors: 1, warnings: 0 },
      findings: [finding],
      nextSteps
    });
  } else {
    console.error(formatAgenticIssue(finding));
  }
  if (setExitCode) process.exitCode = 1;
  return false;
}

export function failNonInteractive({ command, reason, fixCommand, json = false }) {
  return reportAgenticError({
    command,
    code: 'cli.non-interactive',
    message: reason || `"${command}" requires interactive input, but stdin/stdout is not a TTY.`,
    fix: `Re-run non-interactively: ${fixCommand}`,
    json
  });
}

export function reportCommandGate({
  ok,
  command,
  findings = [],
  data = undefined,
  nextSteps = null,
  successMessage = null,
  json = false,
  setExitCode = true
}) {
  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity !== 'error');
  const computedSteps = Array.isArray(nextSteps)
    ? nextSteps
    : buildAgenticNextSteps({ blocking: errors, advisory: warnings, command });

  const payload = {
    ok: Boolean(ok),
    command,
    summary: {
      errors: errors.length,
      warnings: warnings.length
    },
    findings,
    nextSteps: computedSteps,
    ...(data !== undefined ? { data } : {})
  };

  if (json) {
    emitJsonResult(payload);
    if (!payload.ok && setExitCode) process.exitCode = 1;
    return payload;
  }

  for (const w of warnings) {
    console.error(formatAgenticIssue(w));
  }
  for (const e of errors) {
    console.error(formatAgenticIssue(e));
  }

  if (computedSteps.length > 0 && (errors.length > 0 || warnings.length > 0)) {
    console.error('\nHow to proceed');
    computedSteps.forEach((step, idx) => console.error(`  ${idx + 1}. ${step}`));
  }

  if (!payload.ok && setExitCode) {
    process.exitCode = 1;
  } else if (payload.ok && successMessage) {
    console.log(`✔ ${successMessage}`);
  }

  return payload;
}
