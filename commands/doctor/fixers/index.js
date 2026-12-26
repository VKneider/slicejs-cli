/**
 * Extensible deterministic fixer registry and runner for `slice doctor --fix`.
 *
 * Adding a new deterministic fixer only requires creating a fixer module and
 * registering it via `registerFixer()`.
 */

import { ARTIFACT_FIXERS } from './artifactFixers.js';
import { AST_FIXERS } from './astFixers.js';

const fixerRegistry = new Map();

export function registerFixer(fixer) {
  const codes = Array.isArray(fixer.codes) ? fixer.codes : (fixer.code ? [fixer.code] : []);
  if (codes.length === 0) throw new Error('Fixer must define `code` or `codes`.');
  for (const code of codes) {
    fixerRegistry.set(code, fixer);
  }
}

for (const fixer of [...ARTIFACT_FIXERS, ...AST_FIXERS]) {
  registerFixer(fixer);
}

export function getFixer(code) {
  return fixerRegistry.get(code) || null;
}

export function getRegisteredFixerCodes() {
  return [...fixerRegistry.keys()].sort();
}

export function parseOnlyFilter(only) {
  if (!only) return null;
  const list = Array.isArray(only)
    ? only
    : String(only).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

/**
 * Executes matching deterministic fixers for the current findings list.
 *
 * @param {{
 *   projectRoot: string,
 *   findings: Array<object>,
 *   dryRun?: boolean,
 *   only?: string | string[] | null
 * }} options
 */
export async function runDoctorFixes({ projectRoot, findings = [], dryRun = false, only = null }) {
  const onlySet = parseOnlyFilter(only);
  const applied = [];
  const skipped = [];
  const errors = [];

  // Group findings by rule code
  const byCode = new Map();
  for (const finding of findings) {
    if (!finding?.code) continue;
    if (onlySet && !onlySet.has(finding.code)) continue;
    if (!byCode.has(finding.code)) byCode.set(finding.code, []);
    byCode.get(finding.code).push(finding);
  }

  // Warn explicitly if `--only` named a code that has no registered fixer
  if (onlySet) {
    for (const requested of onlySet) {
      if (!fixerRegistry.has(requested)) {
        skipped.push({
          code: requested,
          file: null,
          reason: `No automated fixer registered for "${requested}". Run "slice doctor explain ${requested}" for manual remediation.`
        });
      }
    }
  }

  const executedFixers = new Set();

  for (const [code, codeFindings] of byCode.entries()) {
    const fixer = fixerRegistry.get(code);
    if (!fixer) continue;
    // Prevent running a multi-code fixer (like registryRescanFixer) twice in one pass
    if (executedFixers.has(fixer)) continue;
    executedFixers.add(fixer);

    try {
      const outcome = await fixer.run({
        projectRoot,
        findings: codeFindings,
        dryRun: Boolean(dryRun),
        triggeredCode: code
      });
      if (Array.isArray(outcome?.applied)) applied.push(...outcome.applied);
      if (Array.isArray(outcome?.skipped)) skipped.push(...outcome.skipped);
    } catch (error) {
      errors.push({
        code,
        file: codeFindings[0]?.file || null,
        message: error.message
      });
    }
  }

  return {
    dryRun: Boolean(dryRun),
    only: onlySet ? [...onlySet] : null,
    applied,
    skipped,
    errors
  };
}
