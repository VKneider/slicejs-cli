/**
 * Concise, coding-agent- and PR-friendly Markdown formatter for CLI diagnostics,
 * fix reports, and consultable rule catalogs.
 */

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function formatLocation(finding) {
  if (finding.file) {
    return finding.line ? `${finding.file}:${finding.line}` : finding.file;
  }
  if (finding.prop && finding.component) return `${finding.component}.${finding.prop}`;
  return finding.component || 'project';
}

export function formatDiagnosticMarkdown(payload = {}) {
  const lines = [];
  const statusLabel = payload.ok ? 'PASS' : 'FAIL';
  const title = payload.command ? `\`${payload.command}\`` : 'Slice.js Diagnostics';
  lines.push(`# ${title} — ${statusLabel}`);
  lines.push('');

  if (payload.summary) {
    const parts = [];
    if (payload.summary.passed !== undefined) parts.push(`**Passed:** ${payload.summary.passed}`);
    if (payload.summary.warnings !== undefined) parts.push(`**Warnings:** ${payload.summary.warnings}`);
    if (payload.summary.failures !== undefined) parts.push(`**Failures:** ${payload.summary.failures}`);
    if (payload.summary.errors !== undefined) parts.push(`**Errors:** ${payload.summary.errors}`);
    if (payload.strict) parts.push('**Mode:** `--strict`');
    if (parts.length > 0) {
      lines.push(parts.join(' · '));
      lines.push('');
    }
  }

  if (payload.fixReport) {
    const { dryRun, applied = [], skipped = [], errors = [] } = payload.fixReport;
    lines.push(`## Fix Report (${dryRun ? 'dry-run' : 'applied'})`);
    lines.push('');
    if (applied.length === 0 && skipped.length === 0 && errors.length === 0) {
      lines.push('No fixable findings matched.');
      lines.push('');
    } else {
      if (applied.length > 0) {
        lines.push(`### ${dryRun ? 'Planned fixes' : 'Applied fixes'} (${applied.length})`);
        lines.push('');
        for (const item of applied) {
          lines.push(`- \`[${item.code}]\` \`${item.file || 'project'}\` — ${item.action}`);
        }
        lines.push('');
      }
      if (skipped.length > 0) {
        lines.push(`### Skipped (${skipped.length})`);
        lines.push('');
        for (const item of skipped) {
          lines.push(`- \`[${item.code}]\` \`${item.file || 'project'}\` — ${item.reason}`);
        }
        lines.push('');
      }
      if (errors.length > 0) {
        lines.push(`### Fix errors (${errors.length})`);
        lines.push('');
        for (const item of errors) {
          lines.push(`- \`[${item.code}]\` \`${item.file || 'project'}\` — ${item.message}`);
        }
        lines.push('');
      }
    }
  }

  if (Array.isArray(payload.checks) && payload.checks.length > 0) {
    lines.push('## Checks');
    lines.push('');
    lines.push('| Check | Status | Details |');
    lines.push('| --- | --- | --- |');
    for (const check of payload.checks) {
      lines.push(`| ${escapeCell(check.name)} | \`${String(check.status || '').toUpperCase()}\` | ${escapeCell(check.message)} |`);
    }
    lines.push('');
  }

  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  if (findings.length > 0) {
    const blocking = findings.filter((f) => f.severity === 'error');
    const advisory = findings.filter((f) => f.severity !== 'error');
    lines.push('## Actionable Findings');
    lines.push('');

    if (blocking.length > 0) {
      lines.push(`### Blocking errors (${blocking.length})`);
      lines.push('');
      for (const f of blocking) {
        lines.push(`- **\`[${f.code}]\`** \`${formatLocation(f)}\` — ${f.message}`);
        if (f.fix) lines.push(`  - **Fix:** ${f.fix}`);
      }
      lines.push('');
    }

    if (advisory.length > 0) {
      lines.push(`### Warnings (${advisory.length})`);
      lines.push('');
      for (const f of advisory) {
        lines.push(`- **\`[${f.code}]\`** \`${formatLocation(f)}\` — ${f.message}`);
        if (f.fix) lines.push(`  - **Fix:** ${f.fix}`);
      }
      lines.push('');
    }
  }

  if (Array.isArray(payload.nextSteps) && payload.nextSteps.length > 0) {
    lines.push('## How to Proceed');
    lines.push('');
    payload.nextSteps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

export function formatRulesMarkdown(rules = []) {
  const lines = [
    `# Slice Doctor Rules (${rules.length})`,
    '',
    '| Code | Category | Severity | Blocks Build | Fixable | Summary |',
    '| --- | --- | --- | --- | --- | --- |'
  ];
  for (const rule of rules) {
    lines.push(
      `| \`${escapeCell(rule.code)}\` | ${escapeCell(rule.category)} | \`${escapeCell(rule.severity)}\` | ${rule.blocksBuild ? 'yes' : 'no'} | ${escapeCell(rule.fixable || 'no')} | ${escapeCell(rule.summary)} |`
    );
  }
  return lines.join('\n');
}

export function formatExplainMarkdown(rule) {
  const lines = [
    `# \`${rule.code}\``,
    '',
    `- **Category:** \`${rule.category}\``,
    `- **Default severity:** \`${rule.severity}\``,
    `- **Blocks \`slice build\`:** ${rule.blocksBuild ? 'yes' : 'no'}`,
    `- **Auto-fixable (\`slice doctor --fix\`):** ${rule.fixable || 'no'}`,
    ...(rule.docsId ? [`- **Docs reference:** \`${rule.docsId}\``] : []),
    '',
    '## Summary',
    '',
    rule.summary,
    '',
    '## Why it matters',
    '',
    rule.why
  ];

  if (rule.bad) {
    lines.push('', '## Avoid', '', '```js', rule.bad, '```');
  }
  if (rule.good) {
    lines.push('', '## Prefer', '', '```js', rule.good, '```');
  }
  if (rule.fixCommand) {
    lines.push('', '## Remediation', '', `\`${rule.fixCommand}\``);
  }
  return lines.join('\n');
}
