/**
 * Surgical source-code patcher driven by Babel AST `[start, end]` offsets.
 *
 * Unlike full-file code generators, offset patching preserves existing comments,
 * indentation, quote styles, and line endings. Every patched result is
 * re-parsed with `@babel/parser` before being returned so malformed code can
 * never be written to disk.
 */

import { parseJs } from '../../utils/audit/astUtils.js';

export function detectEol(source) {
  return String(source).includes('\r\n') ? '\r\n' : '\n';
}

export function lineIndentAt(source, offset) {
  const lineStart = source.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const slice = source.slice(lineStart, offset);
  const match = slice.match(/^([ \t]*)/);
  return match ? match[1] : '';
}

/**
 * Applies non-overlapping `{ start, end, replacement }` edits to `source` and
 * verifies the output parses cleanly as ESM JavaScript.
 *
 * @param {string} source
 * @param {Array<{ start: number, end: number, replacement: string }>} patches
 * @returns {{ changed: boolean, code: string, appliedCount: number }}
 */
export function applySourcePatches(source, patches) {
  if (!Array.isArray(patches) || patches.length === 0) {
    return { changed: false, code: source, appliedCount: 0 };
  }

  const ordered = [...patches].sort((a, b) => b.start - a.start);

  // Guard against overlapping spans (since sorted descending, previous.start >= current.end)
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (curr.end > prev.start) {
      throw new Error(`Overlapping AST patches detected (${curr.start}..${curr.end} vs ${prev.start}..${prev.end}).`);
    }
  }

  let next = source;
  for (const patch of ordered) {
    next = next.slice(0, patch.start) + patch.replacement + next.slice(patch.end);
  }

  if (next === source) {
    return { changed: false, code: source, appliedCount: 0 };
  }

  // Safety gate: verify resulting code parses cleanly before returning
  try {
    parseJs(next);
  } catch (error) {
    throw new Error(`AST fixer produced unparseable JavaScript (aborted safely): ${error.message}`, { cause: error });
  }

  return { changed: true, code: next, appliedCount: ordered.length };
}
