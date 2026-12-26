/**
 * Consultable rule catalog commands:
 *   slice doctor rules [--category <cat>] [--severity error|warning] [--fixable] [--format text|json|toon|md]
 *   slice doctor explain <code> [--format text|json|toon|md]
 */

import chalk from 'chalk';
import Print from '../Print.js';
import {
  RULE_CATEGORIES,
  getRule,
  listRules,
  getAllRuleCodes
} from './ruleCatalog.js';
import {
  resolveOutputFormat,
  encodeToon,
  formatRulesMarkdown,
  formatExplainMarkdown
} from '../utils/formatters/index.js';

const CATALOG_FORMATS = Object.freeze(['text', 'json', 'toon', 'md']);

function toTabularRule(rule) {
  return {
    code: rule.code,
    category: rule.category,
    severity: rule.severity,
    blocksBuild: Boolean(rule.blocksBuild),
    fixable: rule.fixable || 'no',
    summary: rule.summary
  };
}

function emitCatalogError({ command, code, message, fix, format }) {
  const payload = {
    ok: false,
    command,
    summary: { errors: 1, warnings: 0 },
    findings: [{
      severity: 'error',
      code,
      file: null,
      line: null,
      component: null,
      prop: null,
      message,
      fix
    }],
    nextSteps: fix ? [fix] : []
  };

  if (format === 'json') {
    console.log(JSON.stringify(payload, null, 2));
  } else if (format === 'toon') {
    console.log(encodeToon(payload));
  } else if (format === 'md') {
    console.log(`# \`${command}\` — ERROR\n\n- **\`[${code}]\`** ${message}\n- **Fix:** ${fix}`);
  } else {
    console.error(`✖ [${code}] ${message}`);
    if (fix) console.error(`  → Fix: ${fix}`);
  }
  process.exitCode = 1;
  return payload;
}

function findClosestRules(query) {
  const needle = String(query || '').toLowerCase();
  return getAllRuleCodes()
    .filter((c) => c.toLowerCase().includes(needle) || needle.split(/[.:-]/).some((part) => part.length > 2 && c.toLowerCase().includes(part)))
    .slice(0, 5);
}

export async function runDoctorRules(options = {}) {
  let format;
  try {
    format = resolveOutputFormat({ format: options.format, json: options.json }, CATALOG_FORMATS);
  } catch (error) {
    return emitCatalogError({
      command: 'slice doctor rules',
      code: 'cli.invalid-format',
      message: error.message,
      fix: `Re-run with one of: --format ${CATALOG_FORMATS.join('|')}.`,
      format: 'text'
    });
  }

  if (options.category && !RULE_CATEGORIES.includes(String(options.category).toLowerCase())) {
    return emitCatalogError({
      command: 'slice doctor rules',
      code: 'doctor.invalid-category',
      message: `Unknown rule category "${options.category}". Valid categories: ${RULE_CATEGORIES.join(', ')}.`,
      fix: `Re-run with --category <one of: ${RULE_CATEGORIES.join(', ')}>.`,
      format
    });
  }

  if (options.severity && !['error', 'warning'].includes(String(options.severity).toLowerCase())) {
    return emitCatalogError({
      command: 'slice doctor rules',
      code: 'doctor.invalid-severity',
      message: `Unknown severity "${options.severity}". Use "error" or "warning".`,
      fix: 'Re-run with --severity error or --severity warning.',
      format
    });
  }

  const rules = listRules({
    category: options.category,
    severity: options.severity,
    fixable: Boolean(options.fixable)
  });

  const payload = {
    ok: true,
    command: 'slice doctor rules',
    count: rules.length,
    rules: rules.map(toTabularRule)
  };

  if (format === 'json') {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }
  if (format === 'toon') {
    console.log(encodeToon(payload));
    return payload;
  }
  if (format === 'md') {
    console.log(formatRulesMarkdown(rules));
    return payload;
  }

  Print.newLine();
  Print.title(`Slice doctor rules (${rules.length})`);
  Print.newLine();

  if (rules.length === 0) {
    console.log('No rules matched the requested filters.');
    return payload;
  }

  for (const rule of rules) {
    const sev = rule.severity === 'error' ? chalk.red('error  ') : chalk.yellow('warning');
    const fixTag = rule.fixable ? chalk.green(`[fix:${rule.fixable}]`) : chalk.gray('[manual]');
    const blockTag = rule.blocksBuild ? chalk.red('[blocks-build]') : '';
    console.log(`  ${chalk.cyan(rule.code.padEnd(36))} ${sev} ${chalk.gray(rule.category.padEnd(11))} ${fixTag} ${blockTag}`.trimEnd());
    console.log(`    ${rule.summary}`);
  }
  Print.newLine();
  console.log('  → Inspect any rule in detail: slice doctor explain <code>');
  return payload;
}

export async function runDoctorExplain(code, options = {}) {
  let format;
  try {
    format = resolveOutputFormat({ format: options.format, json: options.json }, CATALOG_FORMATS);
  } catch (error) {
    return emitCatalogError({
      command: 'slice doctor explain',
      code: 'cli.invalid-format',
      message: error.message,
      fix: `Re-run with one of: --format ${CATALOG_FORMATS.join('|')}.`,
      format: 'text'
    });
  }

  const rule = getRule(code);
  if (!rule) {
    const suggestions = findClosestRules(code);
    const hint = suggestions.length > 0
      ? ` Did you mean: ${suggestions.join(', ')}?`
      : '';
    return emitCatalogError({
      command: `slice doctor explain ${code}`,
      code: 'doctor.unknown-rule',
      message: `Unknown diagnostic rule "${code}".${hint}`,
      fix: 'Run "slice doctor rules" to list all available diagnostic rule codes.',
      format
    });
  }

  const payload = {
    ok: true,
    command: `slice doctor explain ${rule.code}`,
    rule: {
      code: rule.code,
      category: rule.category,
      severity: rule.severity,
      blocksBuild: Boolean(rule.blocksBuild),
      fixable: rule.fixable || 'no',
      summary: rule.summary,
      why: rule.why,
      ...(rule.bad ? { bad: rule.bad } : {}),
      ...(rule.good ? { good: rule.good } : {}),
      ...(rule.fixCommand ? { fixCommand: rule.fixCommand } : {}),
      ...(rule.docsId ? { docsId: rule.docsId } : {})
    }
  };

  if (format === 'json') {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }
  if (format === 'toon') {
    console.log(encodeToon(payload));
    return payload;
  }
  if (format === 'md') {
    console.log(formatExplainMarkdown(rule));
    return payload;
  }

  Print.newLine();
  console.log(chalk.cyan.bold(rule.code));
  console.log(`  Category: ${rule.category} | Severity: ${rule.severity} | Blocks build: ${rule.blocksBuild ? 'yes' : 'no'} | Fixable: ${rule.fixable || 'no'}`);
  if (rule.docsId) console.log(`  Docs: ${rule.docsId}`);
  Print.newLine();
  console.log(`  ${rule.summary}`);
  console.log(`  ${chalk.gray(rule.why)}`);

  if (rule.bad) {
    Print.newLine();
    console.log(chalk.red('  Avoid:'));
    for (const line of rule.bad.split('\n')) console.log(`    ${line}`);
  }
  if (rule.good) {
    Print.newLine();
    console.log(chalk.green('  Prefer:'));
    for (const line of rule.good.split('\n')) console.log(`    ${line}`);
  }
  if (rule.fixCommand) {
    Print.newLine();
    console.log(`  → Remediation: ${rule.fixCommand}`);
  }
  Print.newLine();

  return payload;
}
