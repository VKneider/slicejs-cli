/**
 * Shared Babel AST and pragma utilities for modular Slice doctor rules.
 */

import { parse } from '@babel/parser';
import traverse from '@babel/traverse';

const IGNORE_FILE_RE = /slice-(?:audit|doctor):ignore-file/i;
const IGNORE_LINE_RE = /slice-(?:audit|doctor):ignore(?:\s+([A-Za-z0-9_.,\-\s]+))?/i;

export function parseJs(source) {
  return parse(source, {
    sourceType: 'module',
    plugins: ['classProperties', 'jsx']
  });
}

export function traverseAst(ast, visitors) {
  const visit = typeof traverse === 'function' ? traverse : traverse.default;
  return visit(ast, visitors);
}

export function serializeExpr(node) {
  if (!node) return null;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) {
    const obj = serializeExpr(node.object);
    const prop = node.property?.name;
    return obj && prop ? `${obj}.${prop}` : null;
  }
  return null;
}

export function isEmptyStringNode(node) {
  if (!node) return false;
  if (node.type === 'StringLiteral') return node.value === '';
  if (node.type === 'TemplateLiteral') {
    return node.expressions.length === 0 && node.quasis.length === 1 && node.quasis[0].value.raw === '';
  }
  return false;
}

export function isSliceBuildCallee(callee) {
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property?.name !== 'build') return false;
  const obj = callee.object;
  if (obj?.type === 'Identifier') return obj.name === 'slice';
  return obj?.type === 'MemberExpression' && obj.property?.name === 'slice';
}

export function isAttachTemplateCallee(callee) {
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property?.name !== 'attachTemplate') return false;
  const obj = callee.object;
  if (obj?.type === 'Identifier') return obj.name === 'slice';
  return obj?.type === 'MemberExpression' && obj.property?.name === 'slice';
}

export function isSetComponentPropsCallee(callee) {
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property?.name !== 'setComponentProps') return false;
  const obj = callee.object;
  // slice.setComponentProps(...) or slice.controller.setComponentProps(...)
  if (obj?.type === 'Identifier') return obj.name === 'slice';
  if (obj?.type === 'MemberExpression' && !obj.computed) {
    return obj.property?.name === 'controller' || obj.property?.name === 'slice';
  }
  return false;
}

function matchesIgnoreRule(lineText, ruleCode) {
  const match = String(lineText || '').match(IGNORE_LINE_RE);
  if (!match) return false;
  const spec = (match[1] || '').trim();
  if (!spec || !ruleCode) return true;
  const tokens = spec
    .replace(/-->.*$/, '')
    .replace(/\*\/.*$/, '')
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
  if (tokens.length === 0) return true;
  const full = ruleCode.toLowerCase();
  const suffix = full.includes('.') ? full.split('.').slice(1).join('.') : full;
  return tokens.includes(full) || tokens.includes(suffix);
}

export function isLineIgnored(lines, lineNumber, ruleCode = null) {
  if (!lineNumber || lineNumber < 1) return false;
  const head = lines.slice(0, 12).join('\n');
  if (IGNORE_FILE_RE.test(head)) return true;
  const curr = lines[lineNumber - 1] || '';
  const prev = lines[lineNumber - 2] || '';
  return matchesIgnoreRule(curr, ruleCode) || matchesIgnoreRule(prev, ruleCode);
}

export function lineOfIndex(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function stripHtmlCommentsPreserveLines(html) {
  return String(html).replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '));
}

const SAFE_HTML_HELPER_NAMES = new Set([
  'esc',
  'escapehtml',
  'escapeattr',
  'sanitize',
  'sanitizerichtext',
  'svg',
  'ic',
  'number',
  'parseint',
  'parsefloat',
  'encodeuricomponent'
]);

/**
 * Conservative AST check for expressions considered safe inside an innerHTML
 * template literal (escaped/sanitized helpers, numeric/boolean literals, counts,
 * or conditionals/arrays composed exclusively of safe expressions).
 */
export function isSafeHtmlExpression(node, safeIdentifiers = null) {
  if (!node) return true;
  if (
    node.type === 'NumericLiteral' ||
    node.type === 'BooleanLiteral' ||
    node.type === 'NullLiteral' ||
    node.type === 'StringLiteral'
  ) {
    return true;
  }
  if (node.type === 'Identifier') {
    return Boolean(safeIdentifiers && safeIdentifiers.has(node.name));
  }
  if (node.type === 'UnaryExpression') {
    return isSafeHtmlExpression(node.argument, safeIdentifiers);
  }
  if (node.type === 'BinaryExpression') {
    if (['+', '-', '*', '/', '%', '**'].includes(node.operator)) {
      // String concatenation is only safe when both sides are safe.
      return isSafeHtmlExpression(node.left, safeIdentifiers) && isSafeHtmlExpression(node.right, safeIdentifiers);
    }
    return true;
  }
  if (node.type === 'ConditionalExpression') {
    return isSafeHtmlExpression(node.consequent, safeIdentifiers) && isSafeHtmlExpression(node.alternate, safeIdentifiers);
  }
  if (node.type === 'LogicalExpression') {
    return isSafeHtmlExpression(node.left, safeIdentifiers) && isSafeHtmlExpression(node.right, safeIdentifiers);
  }
  if (node.type === 'MemberExpression' && !node.computed) {
    const prop = node.property?.name;
    if (prop === 'length' || prop === 'size' || prop === 'index') return true;
    return false;
  }
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    if (callee?.type === 'Identifier') {
      return SAFE_HTML_HELPER_NAMES.has(callee.name.toLowerCase());
    }
    if (callee?.type === 'MemberExpression' && !callee.computed) {
      const propName = callee.property?.name || '';
      const lower = propName.toLowerCase();
      if (SAFE_HTML_HELPER_NAMES.has(lower)) return true;
      if (callee.object?.type === 'Identifier' && callee.object.name === 'Math') return true;
      if (lower === 'tofixed' || lower === 'tolocalestring') return true;
      // `[...].map(x => `<...>`).join('')` where inner template is safe
      if (lower === 'join' && callee.object?.type === 'CallExpression') {
        const innerCallee = callee.object.callee;
        if (innerCallee?.type === 'MemberExpression' && innerCallee.property?.name === 'map') {
          const fn = callee.object.arguments?.[0];
          if (fn && (fn.type === 'ArrowFunctionExpression' || fn.type === 'FunctionExpression')) {
            if (fn.body?.type === 'TemplateLiteral') {
              return fn.body.expressions.every((e) => isSafeHtmlExpression(e, safeIdentifiers));
            }
          }
        }
      }
    }
  }
  return false;
}
