/**
 * Extensible output format registry for Slice CLI diagnostic commands.
 *
 * Adding a new format only requires implementing a formatter function and
 * registering it in `FORMATTER_REGISTRY`.
 */

import { encodeToon } from './toon.js';
import { formatSarif } from './sarif.js';
import {
  formatDiagnosticMarkdown,
  formatRulesMarkdown,
  formatExplainMarkdown
} from './markdown.js';

export const SUPPORTED_FORMATS = Object.freeze(['text', 'json', 'toon', 'sarif', 'md']);
const FORMAT_ALIASES = Object.freeze({
  markdown: 'md'
});

/**
 * Resolves `--format` and legacy `--json` into a normalized format name.
 * Throws a descriptive error for unknown formats.
 */
export function resolveOutputFormat({ format, json } = {}, allowedFormats = SUPPORTED_FORMATS) {
  if (format !== undefined && format !== null && format !== '') {
    const raw = String(format).trim().toLowerCase();
    const normalized = FORMAT_ALIASES[raw] || raw;
    if (!allowedFormats.includes(normalized)) {
      throw new Error(
        `Unknown format "${format}". Supported formats: ${allowedFormats.join(', ')}.`
      );
    }
    return normalized;
  }
  return json ? 'json' : 'text';
}

export const FORMATTER_REGISTRY = Object.freeze({
  json: ({ payload }) => JSON.stringify(payload, null, 2),
  toon: ({ payload }) => encodeToon(payload),
  sarif: ({ payload, rules = [], version = '0.0.0' }) => formatSarif({
    toolName: payload.command || 'slice doctor',
    version,
    findings: payload.findings || [],
    rules
  }),
  md: ({ payload }) => formatDiagnosticMarkdown(payload)
});

/**
 * Renders a diagnostic payload using the registered formatter for `format`.
 * Returns `null` for `'text'` (handled by the caller's terminal renderer).
 */
export function renderFormattedDiagnostic({ format, payload, rules = [], version = '0.0.0' }) {
  if (format === 'text') return null;
  const formatter = FORMATTER_REGISTRY[format];
  if (!formatter) {
    throw new Error(`Unsupported diagnostic format "${format}".`);
  }
  return formatter({ payload, rules, version });
}

export {
  encodeToon,
  formatSarif,
  formatDiagnosticMarkdown,
  formatRulesMarkdown,
  formatExplainMarkdown
};
