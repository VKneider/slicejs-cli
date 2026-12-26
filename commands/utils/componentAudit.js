// Lifecycle, DOM-clear safety, and route-refresh conventions that are
// statically visible in a component file via Babel AST. All findings are
// advisories: the app still runs, but cleanup or cached revisits will not
// behave as the author expects.

import {
  parseJs,
  traverseAst,
  serializeExpr,
  isEmptyStringNode,
  isSliceBuildCallee,
  isLineIgnored
} from './audit/astUtils.js';
import { runComponentRules } from './audit/componentRules.js';

const DEAD_TEARDOWN_NAMES = new Set(['destroy', 'dispose', 'teardown']);

/**
 * Rich AST audit for a single component module.
 *
 * Parses the source once and runs both the core lifecycle summary checks and
 * the extensible modular component rules in `audit/componentRules.js`.
 *
 * @param {string} source
 * @param {{ file?: string, hasHtmlTemplate?: boolean, isRegistryComponent?: boolean }} [options]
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
 *   hasDynamicWork: boolean,
 *   extraFindings: Array<{ code: string, line: number|null, message: string, fix: string }>
 * }}
 */
export function auditComponentDetails(source, options = {}) {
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
    hasDynamicWork: false,
    extraFindings: []
  };

  let ast;
  try {
    ast = parseJs(source);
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

  traverseAst(ast, {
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
      const optionsArg = pathRef.node.arguments?.[2];
      if (optionsArg?.type !== 'ObjectExpression') {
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

  const extraFindings = runComponentRules(source, {
    file: options.file || 'component.js',
    hasHtmlTemplate: Boolean(options.hasHtmlTemplate),
    isRegistryComponent: Boolean(options.isRegistryComponent),
    ast
  });

  if (!extendsHTMLElement) {
    return { ...empty, extraFindings };
  }

  const dead = methods.find((method) => DEAD_TEARDOWN_NAMES.has(method.name) && method.params === 0);
  const lines = String(source).split(/\r?\n/);

  const unsafeInnerHtmlClears = buildsChildren
    ? rawInnerHtmlClears.filter(
        ({ target, line }) => !destroyedTargets.has(target) && !isLineIgnored(lines, line, 'component.unsafe-innerhtml-clear')
      )
    : [];

  const filteredGlobalLines = globalListenerLines.filter(
    (line) => !isLineIgnored(lines, line, 'component.global-listener-leak')
  );

  const asyncBeforeDestroyLine = beforeDestroy?.async ? (beforeDestroy.loc?.start?.line ?? null) : null;
  const asyncBeforeDestroy = Boolean(
    beforeDestroy?.async && !isLineIgnored(lines, asyncBeforeDestroyLine, 'component.async-before-destroy')
  );

  const deadTeardownLine = dead && !beforeDestroy ? dead.line : null;
  const deadTeardown =
    dead && !beforeDestroy && !isLineIgnored(lines, deadTeardownLine, 'component.dead-teardown')
      ? dead.name
      : null;

  return {
    extendsHTMLElement,
    classLine,
    asyncBeforeDestroy,
    asyncBeforeDestroyLine: asyncBeforeDestroy ? asyncBeforeDestroyLine : null,
    deadTeardown,
    deadTeardownLine: deadTeardown ? deadTeardownLine : null,
    globalListener: addsWithoutOptions > 0 && removes === 0 && filteredGlobalLines.length > 0 ? filteredGlobalLines.length : null,
    globalListenerLines: addsWithoutOptions > 0 && removes === 0 ? filteredGlobalLines : [],
    unsafeInnerHtmlClears,
    hasUpdate,
    isShell,
    hasDynamicWork: buildsChildren || hasFetchCall || hasAsyncInit || hasLoadMethod,
    extraFindings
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
