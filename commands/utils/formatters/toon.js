/**
 * Zero-dependency Token-Oriented Object Notation (TOON) encoder.
 *
 * Merges YAML-style indentation for nested objects with CSV-style tabular rows
 * for uniform object arrays (`key[N]{col1,col2}:`), cutting LLM token usage
 * ~40-60% on structured CLI diagnostics while preserving explicit schema + row
 * count guardrails for coding agents.
 */

const NUMERIC_LIKE_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const RESERVED_WORD_RE = /^(?:true|false|null)$/i;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPrimitive(value) {
  return value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function escapeQuotedString(str) {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function needsQuotes(str, delimiter = ',') {
  if (str.length === 0) return true;
  if (/^\s|\s$/.test(str)) return true;
  if (RESERVED_WORD_RE.test(str) || NUMERIC_LIKE_RE.test(str)) return true;
  if (str.includes(delimiter) || str.includes('"') || str.includes('\\')) return true;
  if (str.includes(':') || str.includes('\n') || str.includes('\r') || str.includes('\t')) return true;
  if (/^[-[\]{}#&*!|>'"%@`]/.test(str)) return true;
  return false;
}

export function formatToonScalar(value, delimiter = ',') {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  const str = String(value);
  return needsQuotes(str, delimiter) ? `"${escapeQuotedString(str)}"` : str;
}

function formatToonKey(key) {
  const str = String(key);
  if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(str)) return str;
  return `"${escapeQuotedString(str)}"`;
}

/**
 * True when every element is a plain object with identical primitive-valued keys
 * (safe for tabular `key[N]{a,b,c}:` encoding).
 */
function getTabularColumns(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  if (!isPlainObject(arr[0])) return null;
  const cols = Object.keys(arr[0]);
  if (cols.length === 0) return null;

  for (const item of arr) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item);
    if (keys.length !== cols.length) return null;
    for (let i = 0; i < cols.length; i += 1) {
      if (keys[i] !== cols[i]) return null;
      if (!isPrimitive(item[cols[i]])) return null;
    }
  }
  return cols;
}

function isPrimitiveArray(arr) {
  return Array.isArray(arr) && arr.every(isPrimitive);
}

function encodeObjectLines(obj, indentLevel, delimiter) {
  const pad = '  '.repeat(indentLevel);
  const lines = [];

  for (const [rawKey, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    const key = formatToonKey(rawKey);

    if (isPrimitive(value)) {
      lines.push(`${pad}${key}: ${formatToonScalar(value, delimiter)}`);
      continue;
    }

    if (Array.isArray(value)) {
      lines.push(...encodeArrayLines(key, value, indentLevel, delimiter));
      continue;
    }

    if (isPlainObject(value)) {
      const entries = Object.entries(value).filter(([, v]) => v !== undefined);
      if (entries.length === 0) {
        lines.push(`${pad}${key}: {}`);
      } else {
        lines.push(`${pad}${key}:`);
        lines.push(...encodeObjectLines(value, indentLevel + 1, delimiter));
      }
      continue;
    }

    lines.push(`${pad}${key}: ${formatToonScalar(String(value), delimiter)}`);
  }

  return lines;
}

function encodeArrayLines(key, arr, indentLevel, delimiter) {
  const pad = '  '.repeat(indentLevel);
  const childPad = '  '.repeat(indentLevel + 1);
  const prefix = key ? `${pad}${key}` : pad;

  if (arr.length === 0) {
    return [`${prefix}[0]:`];
  }

  if (isPrimitiveArray(arr)) {
    const inline = arr.map((item) => formatToonScalar(item, delimiter)).join(delimiter);
    // Keep very long/multiline string lists readable as block lines instead of one giant line
    const hasLongStrings = arr.some((item) => typeof item === 'string' && (item.length > 72 || item.includes('\n')));
    if (hasLongStrings) {
      const lines = [`${prefix}[${arr.length}]:`];
      for (const item of arr) {
        lines.push(`${childPad}- ${formatToonScalar(item, delimiter)}`);
      }
      return lines;
    }
    return [`${prefix}[${arr.length}]: ${inline}`];
  }

  const cols = getTabularColumns(arr);
  if (cols) {
    const headerCols = cols.map(formatToonKey).join(delimiter);
    const lines = [`${prefix}[${arr.length}]{${headerCols}}:`];
    for (const row of arr) {
      const cells = cols.map((col) => formatToonScalar(row[col], delimiter)).join(delimiter);
      lines.push(`${childPad}${cells}`);
    }
    return lines;
  }

  const lines = [`${prefix}[${arr.length}]:`];
  for (const item of arr) {
    if (isPrimitive(item)) {
      lines.push(`${childPad}- ${formatToonScalar(item, delimiter)}`);
    } else if (isPlainObject(item)) {
      const nested = encodeObjectLines(item, indentLevel + 2, delimiter);
      if (nested.length === 0) {
        lines.push(`${childPad}- {}`);
      } else {
        lines.push(`${childPad}- ${nested[0].trimStart()}`);
        for (let i = 1; i < nested.length; i += 1) {
          lines.push(nested[i]);
        }
      }
    } else if (Array.isArray(item)) {
      const nested = encodeArrayLines('', item, indentLevel + 2, delimiter);
      lines.push(`${childPad}- ${nested[0].trimStart()}`);
      for (let i = 1; i < nested.length; i += 1) {
        lines.push(nested[i]);
      }
    }
  }
  return lines;
}

/**
 * Encodes any JSON-compatible value into TOON text.
 * @param {unknown} value
 * @param {{ delimiter?: string }} [options]
 * @returns {string}
 */
export function encodeToon(value, { delimiter = ',' } = {}) {
  if (isPrimitive(value)) return formatToonScalar(value, delimiter);
  if (Array.isArray(value)) return encodeArrayLines('', value, 0, delimiter).join('\n');
  if (isPlainObject(value)) return encodeObjectLines(value, 0, delimiter).join('\n');
  return formatToonScalar(String(value), delimiter);
}
