/**
 * Modular, composable AST rules for Slice.js component modules.
 *
 * Each rule is a self-contained `{ code, evaluate(ctx) }` unit that runs over
 * the single shared AST context built by `runComponentRules(source, options)`.
 * Adding a new component rule requires only appending one rule object here and
 * registering its metadata in `commands/doctor/ruleCatalog.js`.
 */

import {
  parseJs,
  traverseAst,
  serializeExpr,
  isAttachTemplateCallee,
  isSetComponentPropsCallee,
  isSliceBuildCallee,
  isLineIgnored,
  isSafeHtmlExpression
} from './astUtils.js';

function isDirectMethodScope(pathRef, methodNode) {
  let current = pathRef.parentPath;
  while (current) {
    if (current.node === methodNode) return true;
    if (
      current.isFunctionExpression() ||
      current.isArrowFunctionExpression() ||
      current.isFunctionDeclaration() ||
      current.isClassMethod()
    ) {
      return false;
    }
    current = current.parentPath;
  }
  return false;
}

/**
 * Rule 1: `component.query-before-attach`
 * Detects DOM queries in constructor() before `slice.attachTemplate(this)` or a
 * Visual with an HTML template that never calls `slice.attachTemplate(this)`.
 */
const queryBeforeAttachRule = {
  code: 'component.query-before-attach',
  evaluate(ctx) {
    if (!ctx.extendsHTMLElement || ctx.isRegistryComponent) return [];
    const findings = [];

    let hasAnyAttachTemplate = false;
    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        if (isAttachTemplateCallee(pathRef.node.callee)) {
          hasAnyAttachTemplate = true;
        }
      }
    });

    if (ctx.constructorMethod) {
      let attachOffset = null;
      const queries = [];

      traverseAst(ctx.ast, {
        CallExpression(pathRef) {
          if (!isDirectMethodScope(pathRef, ctx.constructorMethod)) return;
          const callee = pathRef.node.callee;
          if (isAttachTemplateCallee(callee)) {
            if (attachOffset === null) attachOffset = pathRef.node.start ?? 0;
            return;
          }
          if (
            callee?.type === 'MemberExpression' &&
            !callee.computed &&
            callee.object?.type === 'ThisExpression' &&
            (callee.property?.name === 'querySelector' || callee.property?.name === 'querySelectorAll')
          ) {
            queries.push({
              method: callee.property.name,
              start: pathRef.node.start ?? 0,
              line: pathRef.node.loc?.start?.line ?? ctx.classLine ?? 1
            });
          }
        }
      });

      for (const query of queries) {
        if (attachOffset !== null && query.start < attachOffset) {
          if (isLineIgnored(ctx.lines, query.line, this.code)) continue;
          findings.push({
            code: this.code,
            line: query.line,
            message: `calls \`this.${query.method}()\` in constructor() before \`slice.attachTemplate(this)\`: template nodes do not exist yet, so it returns null.`,
            fix: `Move \`slice.attachTemplate(this)\` immediately after \`super()\` and before \`this.${query.method}()\` in ${ctx.file}:${query.line}.`
          });
          break;
        }
      }
    }

    if (findings.length === 0 && ctx.hasHtmlTemplate && !hasAnyAttachTemplate) {
      const line = ctx.classLine ?? 1;
      if (!isLineIgnored(ctx.lines, line, this.code)) {
        findings.push({
          code: this.code,
          line,
          message: `Visual component has a paired .html template but never calls \`slice.attachTemplate(this)\`: the template will never be attached.`,
          fix: `Call \`slice.attachTemplate(this)\` right after \`super()\` in constructor() of ${ctx.file}:${line}.`
        });
      }
    }

    return findings;
  }
};

/**
 * Rule 2: `component.set-props-not-last`
 * Detects `this._field = ...` initializations appearing AFTER
 * `slice.controller.setComponentProps(this, props)` in constructor().
 */
const setPropsNotLastRule = {
  code: 'component.set-props-not-last',
  evaluate(ctx) {
    if (!ctx.extendsHTMLElement || !ctx.constructorMethod || ctx.isRegistryComponent) return [];
    const body = ctx.constructorMethod.body?.body || [];
    let setPropsIdx = -1;

    for (let i = 0; i < body.length; i += 1) {
      const stmt = body[i];
      if (
        stmt.type === 'ExpressionStatement' &&
        stmt.expression?.type === 'CallExpression' &&
        isSetComponentPropsCallee(stmt.expression.callee)
      ) {
        setPropsIdx = i;
        break;
      }
    }

    if (setPropsIdx === -1) return [];

    const IGNORED_POST_PROPS_FIELDS = new Set(['debuggerProps']);
    const findings = [];
    for (let i = setPropsIdx + 1; i < body.length; i += 1) {
      const stmt = body[i];
      if (
        stmt.type === 'ExpressionStatement' &&
        stmt.expression?.type === 'AssignmentExpression' &&
        stmt.expression.operator === '=' &&
        stmt.expression.left?.type === 'MemberExpression' &&
        !stmt.expression.left.computed &&
        stmt.expression.left.object?.type === 'ThisExpression'
      ) {
        const propName = stmt.expression.left.property?.name || '';
        if (IGNORED_POST_PROPS_FIELDS.has(propName)) continue;
        const line = stmt.loc?.start?.line ?? ctx.classLine ?? 1;
        if (isLineIgnored(ctx.lines, line, this.code)) continue;
        findings.push({
          code: this.code,
          line,
          message: `initializes \`this.${propName}\` after \`slice.controller.setComponentProps(this, props)\`: eager prop setters fire during setComponentProps and will be overwritten.`,
          fix: `Move \`this.${propName} = ...\` above \`slice.controller.setComponentProps(this, props)\` (keep setComponentProps last in constructor()) in ${ctx.file}:${line}.`
        });
        break;
      }
    }

    return findings;
  }
};

/**
 * Rule 3: `component.unawaited-build`
 * Detects `slice.build(...)` calls whose returned Promise is neither awaited,
 * chained, returned, collected into Promise.all / array, nor stored in a
 * `*Promise` / `*Pending` field.
 */
const unawaitedBuildRule = {
  code: 'component.unawaited-build',
  evaluate(ctx) {
    if (ctx.isRegistryComponent) return [];
    const findings = [];

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        if (!isSliceBuildCallee(pathRef.node.callee)) return;
        const line = pathRef.node.loc?.start?.line ?? 1;
        if (isLineIgnored(ctx.lines, line, 'component.unawaited-build')) return;

        const parent = pathRef.parent;
        if (!parent) return;

        // Safe: await slice.build(...)
        if (parent.type === 'AwaitExpression') return;
        // Safe: return slice.build(...) or concise arrow () => slice.build(...)
        if (parent.type === 'ReturnStatement' || parent.type === 'ArrowFunctionExpression') return;
        // Safe: slice.build(...).then(...) / .catch(...) / .finally(...)
        if (
          parent.type === 'MemberExpression' &&
          !parent.computed &&
          ['then', 'catch', 'finally'].includes(parent.property?.name)
        ) {
          return;
        }
        // Safe: collected inside array literal `[slice.build(...), ...]` (typically Promise.all)
        if (parent.type === 'ArrayExpression') return;
        // Safe: passed to Promise.all / Promise.allSettled / Promise.race / Promise.resolve / array.push
        if (parent.type === 'CallExpression') {
          const calleeName = serializeExpr(parent.callee) || '';
          if (/^Promise\./.test(calleeName) || /\.push$/.test(calleeName)) return;
        }
        // Safe: stored in a promise-named variable/field (e.g. `this._modalPromise = slice.build(...)`)
        if (parent.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') {
          if (/promise|pending|task|inflight/i.test(parent.id.name)) return;
        }
        if (parent.type === 'AssignmentExpression') {
          const leftName = serializeExpr(parent.left) || '';
          if (/promise|pending|task|inflight/i.test(leftName)) return;
        }
        // Safe: conditional / logical expression whose own parent awaits, returns, or collects promises
        if (parent.type === 'ConditionalExpression' || parent.type === 'LogicalExpression') {
          const grand = pathRef.parentPath?.parent;
          if (
            grand?.type === 'AwaitExpression' ||
            grand?.type === 'ReturnStatement' ||
            grand?.type === 'ArrowFunctionExpression' ||
            grand?.type === 'ArrayExpression'
          ) {
            return;
          }
          if (grand?.type === 'CallExpression') {
            const grandCallee = serializeExpr(grand.callee) || '';
            if (/^Promise\./.test(grandCallee) || /\.push$/.test(grandCallee)) return;
          }
        }

        const firstArg = pathRef.node.arguments?.[0];
        const compLabel = firstArg?.type === 'StringLiteral' ? `"${firstArg.value}"` : 'component';
        findings.push({
          code: 'component.unawaited-build',
          line,
          message: `\`slice.build(${compLabel}, ...)\` is not awaited: slice.build() is async and returns a Promise, not a mounted node.`,
          fix: `Add \`await\` before \`slice.build(${compLabel}, ...)\` (or collect promises with \`Promise.all\`) at ${ctx.file}:${line}.`
        });
      }
    });

    return findings;
  }
};

/**
 * Rule 4: `component.update-in-init`
 * Detects direct `this.update()` calls inside `init()` (skips callbacks like
 * `context.watch(..., () => this.update())` registered inside `init()`).
 */
const updateInInitRule = {
  code: 'component.update-in-init',
  evaluate(ctx) {
    if (!ctx.extendsHTMLElement || !ctx.initMethod || ctx.isRegistryComponent) return [];
    const findings = [];

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        if (!isDirectMethodScope(pathRef, ctx.initMethod)) return;
        const callee = pathRef.node.callee;
        if (
          callee?.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object?.type === 'ThisExpression' &&
          callee.property?.name === 'update'
        ) {
          const line = pathRef.node.loc?.start?.line ?? 1;
          if (isLineIgnored(ctx.lines, line, 'component.update-in-init')) return;
          findings.push({
            code: 'component.update-in-init',
            line,
            message: `calls \`this.update()\` directly inside \`init()\`: extract shared paint/load logic into a private helper (e.g. \`_refresh()\`) called by both \`init()\` and \`update()\`.`,
            fix: `Extract a private \`_refresh()\` method and call \`this._refresh()\` from both \`init()\` and \`update()\` in ${ctx.file}:${line}.`
          });
        }
      }
    });

    return findings;
  }
};

/**
 * Rule 5: `component.detached-update-isconnected` (promoted from skill)
 * Detects `.isConnected` checks inside `update()` where cached MultiRoute views
 * run off-DOM prior to atomic swap.
 */
const detachedUpdateIsConnectedRule = {
  code: 'component.detached-update-isconnected',
  evaluate(ctx) {
    if (!ctx.extendsHTMLElement || !ctx.updateMethod || ctx.isRegistryComponent) return [];
    const findings = [];

    traverseAst(ctx.ast, {
      MemberExpression(pathRef) {
        if (pathRef.node.computed || pathRef.node.property?.name !== 'isConnected') return;
        let current = pathRef.parentPath;
        let insideUpdate = false;
        while (current) {
          if (current.node === ctx.updateMethod) {
            insideUpdate = true;
            break;
          }
          current = current.parentPath;
        }
        if (!insideUpdate) return;
        const line = pathRef.node.loc?.start?.line ?? 1;
        if (isLineIgnored(ctx.lines, line, 'component.detached-update-isconnected')) return;
        findings.push({
          code: 'component.detached-update-isconnected',
          line,
          message: `checks \`.isConnected\` inside \`update()\`: cached MultiRoute/Router views execute \`update()\` while detached before swap.`,
          fix: `Replace \`.isConnected\` with \`child.parentElement === container\` (or remove the guard) at ${ctx.file}:${line}.`
        });
      }
    });

    return findings;
  }
};

/**
 * Rule 6: `component.unsafe-innerhtml-xss` (promoted from skill, upgraded to AST)
 * Detects interpolated template literals assigned to `.innerHTML` without
 * HtmlService.sanitize() / esc() / safe numeric expressions.
 */
const unsafeInnerHtmlXssRule = {
  code: 'component.unsafe-innerhtml-xss',
  evaluate(ctx) {
    if (ctx.isRegistryComponent) return [];
    const findings = [];
    const safeLocalConsts = new Set();

    // Pre-collect local `const` bindings whose initializers are statically safe
    // (e.g. `const count = items.length`, `const pending = a - b`, `const icon = svg('x')`).
    traverseAst(ctx.ast, {
      VariableDeclarator(pathRef) {
        if (pathRef.parent?.kind !== 'const') return;
        if (pathRef.node.id?.type !== 'Identifier' || !pathRef.node.init) return;
        if (isSafeHtmlExpression(pathRef.node.init, safeLocalConsts)) {
          safeLocalConsts.add(pathRef.node.id.name);
        }
      }
    });

    traverseAst(ctx.ast, {
      AssignmentExpression(pathRef) {
        if (pathRef.node.operator !== '=' && pathRef.node.operator !== '+=') return;
        const left = pathRef.node.left;
        if (left?.type !== 'MemberExpression' || left.computed || left.property?.name !== 'innerHTML') return;
        const right = pathRef.node.right;
        if (right?.type !== 'TemplateLiteral' || (right.expressions || []).length === 0) return;

        const line = pathRef.node.loc?.start?.line ?? 1;
        if (isLineIgnored(ctx.lines, line, 'component.unsafe-innerhtml-xss')) return;
        if (right.expressions.every((expr) => isSafeHtmlExpression(expr, safeLocalConsts))) return;

        findings.push({
          code: 'component.unsafe-innerhtml-xss',
          line,
          message: 'assigns an interpolated template literal to `.innerHTML` without `HtmlService.sanitize(...)` or `esc(...)`: potential XSS vector.',
          fix: `Use \`.textContent\` for plain text, or wrap interpolated values in \`esc(...)\` / \`HtmlService.sanitize(...)\` at ${ctx.file}:${line}.`
        });
      }
    });

    return findings;
  }
};

/**
 * Rule 7: `route.history-bypass` (promoted from skill, upgraded to AST)
 * Detects direct `history.pushState` / `history.replaceState` calls that bypass
 * Slice Router (skips same-path hash/search cleanup using `location.pathname`).
 */
const historyBypassRule = {
  code: 'route.history-bypass',
  evaluate(ctx) {
    if (ctx.isRegistryComponent) return [];
    const findings = [];

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        const callee = pathRef.node.callee;
        if (callee?.type !== 'MemberExpression' || callee.computed) return;
        const method = callee.property?.name;
        if (method !== 'pushState' && method !== 'replaceState') return;

        const receiver = serializeExpr(callee.object);
        if (receiver !== 'history' && receiver !== 'window.history') return;

        const line = pathRef.node.loc?.start?.line ?? 1;
        if (isLineIgnored(ctx.lines, line, 'route.history-bypass')) return;

        // Skip benign same-path hash/search cleanup:
        // e.g. `history.replaceState(null, '', location.pathname + ...)` or `` `${url.pathname}${url.search}` ``
        const urlArg = pathRef.node.arguments?.[2];
        if (method === 'replaceState' && urlArg) {
          const urlSlice = ctx.source.slice(urlArg.start ?? 0, urlArg.end ?? 0);
          if (/\b(?:location|url)\.pathname\b/i.test(urlSlice)) return;
        }

        const replaceHint = method === 'replaceState' ? ', { replace: true }' : '';
        findings.push({
          code: 'route.history-bypass',
          line,
          message: `calls \`${receiver}.${method}()\` directly, bypassing Slice Router (desyncs activeRoute, document.title, and router:change).`,
          fix: `Replace with \`slice.router.navigate(url${replaceHint})\` (or run "slice doctor --fix --only route.history-bypass") at ${ctx.file}:${line}.`
        });
      }
    });

    return findings;
  }
};

const LOOP_CALLBACK_METHODS = new Set(['map', 'forEach', 'flatMap', 'reduce']);

function isInsideLoop(pathRef) {
  let current = pathRef.parentPath;
  while (current) {
    if (current.isClassMethod() || current.isFunctionDeclaration()) return false;
    if (
      current.isForStatement() ||
      current.isForInStatement() ||
      current.isForOfStatement() ||
      current.isWhileStatement() ||
      current.isDoWhileStatement()
    ) {
      return true;
    }
    if (current.isArrowFunctionExpression() || current.isFunctionExpression()) {
      const parent = current.parent;
      if (
        parent?.type === 'CallExpression' &&
        parent.callee?.type === 'MemberExpression' &&
        !parent.callee.computed &&
        LOOP_CALLBACK_METHODS.has(parent.callee.property?.name)
      ) {
        return true;
      }
      return false;
    }
    current = current.parentPath;
  }
  return false;
}

function isConstantStringNode(node) {
  if (!node) return false;
  if (node.type === 'StringLiteral') return true;
  if (node.type === 'TemplateLiteral' && (node.expressions || []).length === 0) return true;
  return false;
}

/**
 * Rule 8: `component.duplicate-static-sliceid-in-loop`
 * Detects `slice.build('X', { sliceId: 'constant' })` inside a loop without
 * `singleton: true` (causes duplicate sliceId registration failures).
 */
const duplicateStaticSliceIdInLoopRule = {
  code: 'component.duplicate-static-sliceid-in-loop',
  evaluate(ctx) {
    if (ctx.isRegistryComponent) return [];
    const findings = [];

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        if (!isSliceBuildCallee(pathRef.node.callee)) return;
        const propsArg = pathRef.node.arguments?.[1];
        if (propsArg?.type !== 'ObjectExpression') return;

        let staticSliceIdProp = null;
        let isSingleton = false;

        for (const prop of propsArg.properties || []) {
          if (prop.type !== 'ObjectProperty' || prop.computed) continue;
          const key = prop.key?.name ?? prop.key?.value;
          if (key === 'singleton' && prop.value?.type === 'BooleanLiteral' && prop.value.value === true) {
            isSingleton = true;
          }
          if (key === 'sliceId' && isConstantStringNode(prop.value)) {
            staticSliceIdProp = prop;
          }
        }

        if (!staticSliceIdProp || isSingleton) return;
        if (!isInsideLoop(pathRef)) return;

        const line = staticSliceIdProp.loc?.start?.line ?? pathRef.node.loc?.start?.line ?? 1;
        if (isLineIgnored(ctx.lines, line, 'component.duplicate-static-sliceid-in-loop')) return;

        const idVal = staticSliceIdProp.value.type === 'StringLiteral'
          ? staticSliceIdProp.value.value
          : staticSliceIdProp.value.quasis?.[0]?.value?.raw || '';

        findings.push({
          code: 'component.duplicate-static-sliceid-in-loop',
          line,
          message: `uses constant \`sliceId: "${idVal}"\` inside a loop without \`singleton: true\`: iterations after the first collide with an already-registered sliceId and return null.`,
          fix: `Make \`sliceId\` unique per item (e.g. \`sliceId: \\\`${idVal}-\${item.id}\\\`\`), omit \`sliceId\` for auto-generation, or add \`singleton: true\` at ${ctx.file}:${line}.`
        });
      }
    });

    return findings;
  }
};

/**
 * Rule 9: `component.double-init-call`
 * Detects calling `.init()` manually on a variable/field that was just created
 * via `slice.build(...)` in the same block (slice.build() already runs init()).
 */
const doubleInitCallRule = {
  code: 'component.double-init-call',
  evaluate(ctx) {
    if (ctx.isRegistryComponent) return [];
    const findings = [];

    const extractBuiltTarget = (stmt) => {
      if (stmt.type === 'VariableDeclaration') {
        for (const decl of stmt.declarations || []) {
          if (decl.id?.type !== 'Identifier' || !decl.init) continue;
          const call = decl.init.type === 'AwaitExpression' ? decl.init.argument : decl.init;
          if (call?.type === 'CallExpression' && isSliceBuildCallee(call.callee)) {
            return decl.id.name;
          }
        }
      }
      if (
        stmt.type === 'ExpressionStatement' &&
        stmt.expression?.type === 'AssignmentExpression' &&
        stmt.expression.operator === '='
      ) {
        const rhs = stmt.expression.right;
        const call = rhs?.type === 'AwaitExpression' ? rhs.argument : rhs;
        if (call?.type === 'CallExpression' && isSliceBuildCallee(call.callee)) {
          return serializeExpr(stmt.expression.left);
        }
      }
      return null;
    };

    traverseAst(ctx.ast, {
      BlockStatement(pathRef) {
        const builtTargets = new Set();
        for (const stmt of pathRef.node.body || []) {
          const target = extractBuiltTarget(stmt);
          if (target) {
            builtTargets.add(target);
            continue;
          }
          if (builtTargets.size === 0) continue;

          // Check direct `target.init()` or `await target.init()` statements
          if (stmt.type === 'ExpressionStatement') {
            const expr = stmt.expression?.type === 'AwaitExpression'
              ? stmt.expression.argument
              : stmt.expression;
            if (
              expr?.type === 'CallExpression' &&
              expr.callee?.type === 'MemberExpression' &&
              !expr.callee.computed &&
              expr.callee.property?.name === 'init'
            ) {
              const receiver = serializeExpr(expr.callee.object);
              if (receiver && builtTargets.has(receiver)) {
                const line = expr.loc?.start?.line ?? stmt.loc?.start?.line ?? 1;
                if (isLineIgnored(ctx.lines, line, 'component.double-init-call')) continue;
                findings.push({
                  code: 'component.double-init-call',
                  line,
                  message: `calls \`${receiver}.init()\` after \`slice.build()\`: slice.build() already awaits init(), so this runs initialization twice.`,
                  fix: `Remove the redundant \`${receiver}.init()\` call at ${ctx.file}:${line}.`
                });
              }
            }
          }
        }
      }
    });

    return findings;
  }
};

/**
 * Rule 10: `component.shadow-dom-attach`
 * Detects `this.attachShadow(...)` in a Slice Visual component (breaks
 * slice.attachTemplate, ThemeManager/stylesManager, Translator, and destroyByContainer).
 */
const shadowDomAttachRule = {
  code: 'component.shadow-dom-attach',
  evaluate(ctx) {
    if (!ctx.extendsHTMLElement || ctx.isRegistryComponent) return [];
    const findings = [];

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        const callee = pathRef.node.callee;
        if (
          callee?.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object?.type === 'ThisExpression' &&
          callee.property?.name === 'attachShadow'
        ) {
          const line = pathRef.node.loc?.start?.line ?? 1;
          if (isLineIgnored(ctx.lines, line, 'component.shadow-dom-attach')) return;
          findings.push({
            code: 'component.shadow-dom-attach',
            line,
            message: 'calls `this.attachShadow()` in a Slice Visual component: Slice templates, themes, Translator, and `destroyByContainer` require light DOM.',
            fix: `Remove \`this.attachShadow()\` and render in light DOM via \`slice.attachTemplate(this)\` with tag-scoped CSS at ${ctx.file}:${line}.`
          });
        }
      }
    });

    return findings;
  }
};

/**
 * Rule 11: `component.timer-leak`
 * Detects `setInterval(...)` inside a component with no matching
 * `clearInterval(...)` anywhere in the file.
 */
const timerLeakRule = {
  code: 'component.timer-leak',
  evaluate(ctx) {
    if (ctx.isRegistryComponent) return [];
    const intervalLines = [];
    let hasClearInterval = false;

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        const callee = pathRef.node.callee;
        const name = callee?.type === 'Identifier'
          ? callee.name
          : (callee?.type === 'MemberExpression' && !callee.computed && ['window', 'globalThis', 'self'].includes(callee.object?.name)
              ? callee.property?.name
              : null);
        if (name === 'clearInterval') {
          hasClearInterval = true;
        } else if (name === 'setInterval') {
          const line = pathRef.node.loc?.start?.line ?? 1;
          if (!isLineIgnored(ctx.lines, line, 'component.timer-leak')) {
            intervalLines.push(line);
          }
        }
      }
    });

    if (hasClearInterval || intervalLines.length === 0) return [];

    return [{
      code: 'component.timer-leak',
      line: intervalLines[0],
      message: `${intervalLines.length} \`setInterval()\` call(s) with no \`clearInterval()\` in this file: the timer keeps running after component teardown.`,
      fix: `Store the interval id on \`this\` and call \`clearInterval(this._timer)\` inside \`beforeDestroy()\` in ${ctx.file}:${intervalLines[0]}.`
    }];
  }
};

/**
 * Rule 12: `component.missing-custom-element-define`
 * Detects Visual component classes extending HTMLElement that never call
 * `customElements.define(...)` in the module.
 */
const missingCustomElementDefineRule = {
  code: 'component.missing-custom-element-define',
  evaluate(ctx) {
    if (!ctx.extendsHTMLElement || ctx.isRegistryComponent) return [];
    let hasDefine = false;

    traverseAst(ctx.ast, {
      CallExpression(pathRef) {
        const callee = pathRef.node.callee;
        if (callee?.type !== 'MemberExpression' || callee.computed || callee.property?.name !== 'define') return;
        const receiver = serializeExpr(callee.object);
        if (receiver === 'customElements' || receiver === 'window.customElements' || receiver === 'globalThis.customElements') {
          hasDefine = true;
        }
      }
    });

    if (hasDefine) return [];
    const line = ctx.classLine ?? 1;
    if (isLineIgnored(ctx.lines, line, 'component.missing-custom-element-define')) return [];

    return [{
      code: 'component.missing-custom-element-define',
      line,
      message: 'extends `HTMLElement` without calling `customElements.define(...)`: instantiating this component throws `TypeError: Illegal constructor` in the browser.',
      fix: `Add \`customElements.define('slice-<kebab-name>', <ClassName>);\` at the bottom of ${ctx.file}.`
    }];
  }
};

export const COMPONENT_RULES = Object.freeze([
  queryBeforeAttachRule,
  setPropsNotLastRule,
  unawaitedBuildRule,
  updateInInitRule,
  detachedUpdateIsConnectedRule,
  unsafeInnerHtmlXssRule,
  historyBypassRule,
  duplicateStaticSliceIdInLoopRule,
  doubleInitCallRule,
  shadowDomAttachRule,
  timerLeakRule,
  missingCustomElementDefineRule
]);

/**
 * Runs all modular AST component rules over a single parsed AST.
 */
export function runComponentRules(source, {
  file = 'component.js',
  hasHtmlTemplate = false,
  isRegistryComponent = false,
  ast: preParsedAst = null
} = {}) {
  let ast = preParsedAst;
  if (!ast) {
    try {
      ast = parseJs(source);
    } catch {
      return [];
    }
  }

  let extendsHTMLElement = false;
  let classLine = null;
  let constructorMethod = null;
  let initMethod = null;
  let updateMethod = null;

  traverseAst(ast, {
    Class(pathRef) {
      if (pathRef.node.superClass?.name === 'HTMLElement') {
        extendsHTMLElement = true;
        if (classLine === null) classLine = pathRef.node.loc?.start?.line ?? 1;
      }
    },
    ClassMethod(pathRef) {
      const name = pathRef.node.key?.name;
      if (name === 'constructor' && !constructorMethod) constructorMethod = pathRef.node;
      if (name === 'init' && !initMethod) initMethod = pathRef.node;
      if (name === 'update' && !updateMethod) updateMethod = pathRef.node;
    }
  });

  const ctx = {
    ast,
    source: String(source),
    lines: String(source).split(/\r?\n/),
    file,
    hasHtmlTemplate,
    isRegistryComponent,
    extendsHTMLElement,
    classLine,
    constructorMethod,
    initMethod,
    updateMethod
  };

  const findings = [];
  for (const rule of COMPONENT_RULES) {
    findings.push(...rule.evaluate(ctx));
  }
  return findings;
}
