// Lifecycle, DOM-clear safety, and route-refresh conventions that are
// statically visible in a component file via Babel AST. All findings are
// advisories: the app still runs, but cleanup or cached revisits will not
// behave as the author expects.

import { parse } from '@babel/parser';
import traverse from '@babel/traverse';

const DEAD_TEARDOWN_NAMES = new Set(['destroy', 'dispose', 'teardown']);
const IGNORE_PRAGMA_RE = /slice-(?:audit|doctor):ignore(?:-file)?/i;

function serializeExpr(node) {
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

function isEmptyStringNode(node) {
  if (!node) return false;
  if (node.type === 'StringLiteral') return node.value === '';
  if (node.type === 'TemplateLiteral') {
    return node.expressions.length === 0 && node.quasis.length === 1 && node.quasis[0].value.raw === '';
  }
  return false;
}

function isSliceBuildCallee(callee) {
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property?.name !== 'build') return false;
  const obj = callee.object;
  if (obj?.type === 'Identifier') return obj.name === 'slice';
  return obj?.type === 'MemberExpression' && obj.property?.name === 'slice';
}

function isLineIgnored(lines, lineNumber) {
  if (!lineNumber || lineNumber < 1) return false;
  const head = lines.slice(0, 10).join('\n');
  if (/slice-(?:audit|doctor):ignore-file/i.test(head)) return true;
  const curr = lines[lineNumber - 1] || '';
  const prev = lines[lineNumber - 2] || '';
  return IGNORE_PRAGMA_RE.test(curr) || IGNORE_PRAGMA_RE.test(prev);
}

/**
 * Rich AST audit for a single component module.
 *
 * @param {string} source
 * @returns {{
 *   extendsHTMLElement: boolean,
 *   classLine: number|null,
 *   asyncBeforeDestroy: boolean,
 *   asyncBeforeDestroyLine: number|null,
 *   deadTeardown: string|null,
 *   deadTeardownLine: number|null,
 *   globalListener: number|null,
 *   globalListenerLines: number[],
 *   unsafeInnerHtmlClears: Array<{ target: string, line: number }>,
 *   hasUpdate: boolean,
 *   isShell: boolean,
 *   hasDynamicWork: boolean
 * }}
 */
export function auditComponentDetails(source) {
  const empty = {
    extendsHTMLElement: false,
    classLine: null,
    asyncBeforeDestroy: false,
    asyncBeforeDestroyLine: null,
    deadTeardown: null,
    deadTeardownLine: null,
    globalListener: null,
    globalListenerLines: [],
    unsafeInnerHtmlClears: [],
    hasUpdate: false,
    isShell: false,
    hasDynamicWork: false
  };

  let ast;
  try {
    ast = parse(source, { sourceType: 'module', plugins: ['classProperties'] });
  } catch {
    return empty;
  }

  let extendsHTMLElement = false;
  let classLine = null;
  let beforeDestroy = null;
  let hasUpdate = false;
  let hasAsyncInit = false;
  let hasLoadMethod = false;
  let buildsChildren = false;
  let hasFetchCall = false;
  let isShell = false;
  const methods = [];
  let addsWithoutOptions = 0;
  const globalListenerLines = [];
  let removes = 0;

  const destroyedTargets = new Set();
  const rawInnerHtmlClears = [];

  const visit = typeof traverse === 'function' ? traverse : traverse.default;

  visit(ast, {
    Class(pathRef) {
      if (pathRef.node.superClass?.name === 'HTMLElement') {
        extendsHTMLElement = true;
        if (classLine === null) classLine = pathRef.node.loc?.start?.line ?? 1;
      }
    },
    ClassMethod(pathRef) {
      const name = pathRef.node.key?.name;
      if (!name) return;
      const line = pathRef.node.loc?.start?.line ?? null;
      methods.push({ name, params: pathRef.node.params.length, line });
      if (name === 'beforeDestroy') beforeDestroy = pathRef.node;
      if (name === 'update') hasUpdate = true;
      if (name === 'init' && pathRef.node.async) hasAsyncInit = true;
      if (/^(?:load|refresh|fetch)/i.test(name)) hasLoadMethod = true;
    },
    StringLiteral(pathRef) {
      const value = pathRef.node.value;
      if (value === 'MultiRoute' || value === 'slice-multi-route' || value.includes('slice-multi-route')) {
        isShell = true;
      }
    },
    TemplateElement(pathRef) {
      if (String(pathRef.node.value?.raw || '').includes('slice-multi-route')) {
        isShell = true;
      }
    },
    CallExpression(pathRef) {
      const callee = pathRef.node.callee;

      if (callee?.type === 'Identifier') {
        if (callee.name === 'fetch') hasFetchCall = true;
        if (callee.name === 'swapChildren') {
          const target = serializeExpr(pathRef.node.arguments?.[0]);
          if (target) destroyedTargets.add(target);
        }
        return;
      }

      if (isSliceBuildCallee(callee)) {
        buildsChildren = true;
        const firstArg = pathRef.node.arguments?.[0];
        if (firstArg?.type === 'StringLiteral' && firstArg.value === 'MultiRoute') {
          isShell = true;
        }
      }

      if (callee?.type !== 'MemberExpression' || callee.computed) return;
      const property = callee.property?.name;
      const receiver = callee.object?.name;

      if (property === 'destroyByContainer' || property === 'swapChildren') {
        const target = serializeExpr(pathRef.node.arguments?.[0]);
        if (target) destroyedTargets.add(target);
      }

      if (property === 'removeEventListener') {
        removes += 1;
        return;
      }

      if (property !== 'addEventListener') return;
      if (receiver !== 'window' && receiver !== 'document') return;

      // `{ once: true }` and `{ signal }` clean themselves up.
      const options = pathRef.node.arguments?.[2];
      if (options?.type !== 'ObjectExpression') {
        addsWithoutOptions += 1;
        const line = pathRef.node.loc?.start?.line;
        if (line) globalListenerLines.push(line);
      }
    },
    AssignmentExpression(pathRef) {
      if (pathRef.node.operator !== '=') return;
      const left = pathRef.node.left;
      if (left?.type !== 'MemberExpression' || left.computed || left.property?.name !== 'innerHTML') return;
      if (!isEmptyStringNode(pathRef.node.right)) return;

      // Skip clearing inside beforeDestroy (component is already tearing down)
      const enclosingMethod = pathRef.findParent((p) => p.isClassMethod());
      if (enclosingMethod?.node?.key?.name === 'beforeDestroy') return;

      const target = serializeExpr(left.object);
      const line = pathRef.node.loc?.start?.line ?? 1;
      if (target) rawInnerHtmlClears.push({ target, line });
    }
  });

  if (!extendsHTMLElement) {
    return empty;
  }

  const dead = methods.find((method) => DEAD_TEARDOWN_NAMES.has(method.name) && method.params === 0);
  const lines = String(source).split(/\r?\n/);

  const unsafeInnerHtmlClears = buildsChildren
    ? rawInnerHtmlClears.filter(
        ({ target, line }) => !destroyedTargets.has(target) && !isLineIgnored(lines, line)
      )
    : [];

  return {
    extendsHTMLElement,
    classLine,
    asyncBeforeDestroy: Boolean(beforeDestroy?.async),
    asyncBeforeDestroyLine: beforeDestroy?.async ? (beforeDestroy.loc?.start?.line ?? null) : null,
    deadTeardown: dead && !beforeDestroy ? dead.name : null,
    deadTeardownLine: dead && !beforeDestroy ? dead.line : null,
    globalListener: addsWithoutOptions > 0 && removes === 0 ? addsWithoutOptions : null,
    globalListenerLines: addsWithoutOptions > 0 && removes === 0 ? globalListenerLines : [],
    unsafeInnerHtmlClears,
    hasUpdate,
    isShell,
    hasDynamicWork: buildsChildren || hasFetchCall || hasAsyncInit || hasLoadMethod
  };
}

/**
 * Backward-compatible summary of the three original lifecycle advisories.
 *
 * @returns {{
 *   asyncBeforeDestroy: boolean,
 *   deadTeardown: string|null,
 *   globalListener: number|null
 * }}
 */
export function auditComponentLifecycle(source) {
  const details = auditComponentDetails(source);
  return {
    asyncBeforeDestroy: details.asyncBeforeDestroy,
    deadTeardown: details.deadTeardown,
    globalListener: details.globalListener
  };
}
