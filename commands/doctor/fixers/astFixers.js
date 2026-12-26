/**
 * Deterministic Babel AST source fixers for `slice doctor --fix`.
 *
 * Every fixer uses surgical offset replacements via `applySourcePatches()` so
 * comments, indentation, quote style, and line endings stay intact, and refuses
 * to write if the resulting file fails to parse.
 */

import fs from 'fs-extra';
import path from 'node:path';
import {
  parseJs,
  traverseAst,
  serializeExpr,
  isEmptyStringNode,
  isSliceBuildCallee,
  isLineIgnored
} from '../../utils/audit/astUtils.js';
import { applySourcePatches, detectEol, lineIndentAt } from './astPatch.js';

function uniqueFindingFiles(findings, fallbackRel = null) {
  const files = new Set();
  for (const f of findings) {
    if (f?.file) files.add(String(f.file).replace(/\\/g, '/'));
  }
  if (files.size === 0 && fallbackRel) files.add(fallbackRel);
  return [...files];
}

/**
 * Fixer 1: `route.colon-param`
 * Rewrites Express-style `:param` segments in `src/routes.js` `path` string
 * literals to Slice `${param}` syntax, preserving quote characters.
 */
export const routeColonParamFixer = {
  code: 'route.colon-param',
  kind: 'ast',
  async run({ projectRoot, findings, dryRun }) {
    const applied = [];
    const skipped = [];
    const relFiles = uniqueFindingFiles(findings, 'src/routes.js');

    for (const relFile of relFiles) {
      const absFile = path.join(projectRoot, relFile);
      if (!(await fs.pathExists(absFile))) continue;
      const source = await fs.readFile(absFile, 'utf8');

      let ast;
      try {
        ast = parseJs(source);
      } catch (error) {
        skipped.push({
          code: 'route.colon-param',
          file: relFile,
          reason: `File does not parse (${error.message}); fix syntax first.`
        });
        continue;
      }

      const lines = source.split(/\r?\n/);
      const patches = [];

      traverseAst(ast, {
        ObjectProperty(pathRef) {
          if (pathRef.node.computed) return;
          const key = pathRef.node.key?.name ?? pathRef.node.key?.value;
          if (key !== 'path') return;
          const val = pathRef.node.value;
          if (val?.type !== 'StringLiteral') return;

          const line = val.loc?.start?.line ?? 1;
          if (isLineIgnored(lines, line, 'route.colon-param')) return;

          const routePath = val.value;
          if (!/(?:^|\/):[A-Za-z_]\w*/.test(routePath)) return;

          const fixedPath = routePath.replace(/(^|\/):([A-Za-z_]\w*)/g, '$1${$2}');
          const rawSlice = source.slice(val.start, val.end);
          const quote = rawSlice[0] === '"' ? '"' : "'";
          patches.push({
            start: val.start,
            end: val.end,
            replacement: `${quote}${fixedPath}${quote}`
          });
        }
      });

      if (patches.length === 0) continue;

      const patched = applySourcePatches(source, patches);
      if (!patched.changed) continue;

      if (!dryRun) {
        await fs.writeFile(absFile, patched.code, 'utf8');
      }

      applied.push({
        code: 'route.colon-param',
        kind: 'ast',
        file: relFile,
        action: dryRun
          ? `Would convert ${patched.appliedCount} route path(s) from :param to \${param} syntax.`
          : `Converted ${patched.appliedCount} route path(s) from :param to \${param} syntax.`
      });
    }

    return { applied, skipped };
  }
};

/**
 * Fixer 2: `component.unsafe-innerhtml-clear`
 * Rewrites standalone `el.innerHTML = ''` statements (in components that call
 * `slice.build` without prior `destroyByContainer(el)`) into:
 *   slice.controller.destroyByContainer(el);
 *   el.replaceChildren();
 */
export const unsafeInnerHtmlClearFixer = {
  code: 'component.unsafe-innerhtml-clear',
  kind: 'ast',
  async run({ projectRoot, findings, dryRun }) {
    const applied = [];
    const skipped = [];
    const relFiles = uniqueFindingFiles(findings);

    for (const relFile of relFiles) {
      const absFile = path.join(projectRoot, relFile);
      if (!(await fs.pathExists(absFile))) continue;
      const source = await fs.readFile(absFile, 'utf8');

      let ast;
      try {
        ast = parseJs(source);
      } catch (error) {
        skipped.push({
          code: 'component.unsafe-innerhtml-clear',
          file: relFile,
          reason: `File does not parse (${error.message}); fix syntax first.`
        });
        continue;
      }

      let buildsChildren = false;
      const destroyedTargets = new Set();
      const candidates = [];

      traverseAst(ast, {
        CallExpression(pathRef) {
          const callee = pathRef.node.callee;
          if (callee?.type === 'Identifier' && callee.name === 'swapChildren') {
            const target = serializeExpr(pathRef.node.arguments?.[0]);
            if (target) destroyedTargets.add(target);
            return;
          }
          if (isSliceBuildCallee(callee)) {
            buildsChildren = true;
            return;
          }
          if (callee?.type === 'MemberExpression' && !callee.computed) {
            const prop = callee.property?.name;
            if (prop === 'destroyByContainer' || prop === 'swapChildren') {
              const target = serializeExpr(pathRef.node.arguments?.[0]);
              if (target) destroyedTargets.add(target);
            }
          }
        },
        ExpressionStatement(pathRef) {
          const expr = pathRef.node.expression;
          if (expr?.type !== 'AssignmentExpression' || expr.operator !== '=') return;
          const left = expr.left;
          if (left?.type !== 'MemberExpression' || left.computed || left.property?.name !== 'innerHTML') return;
          if (!isEmptyStringNode(expr.right)) return;

          const enclosingMethod = pathRef.findParent((p) => p.isClassMethod());
          if (enclosingMethod?.node?.key?.name === 'beforeDestroy') return;

          const target = serializeExpr(left.object);
          if (!target) return;
          candidates.push({
            stmt: pathRef.node,
            target,
            line: pathRef.node.loc?.start?.line ?? 1
          });
        }
      });

      if (!buildsChildren || candidates.length === 0) continue;

      const lines = source.split(/\r?\n/);
      const eol = detectEol(source);
      const patches = [];

      for (const item of candidates) {
        if (destroyedTargets.has(item.target)) continue;
        if (isLineIgnored(lines, item.line, 'component.unsafe-innerhtml-clear')) continue;
        const indent = lineIndentAt(source, item.stmt.start);
        patches.push({
          start: item.stmt.start,
          end: item.stmt.end,
          replacement: `slice.controller.destroyByContainer(${item.target});${eol}${indent}${item.target}.replaceChildren();`
        });
      }

      if (patches.length === 0) continue;

      const patched = applySourcePatches(source, patches);
      if (!patched.changed) continue;

      if (!dryRun) {
        await fs.writeFile(absFile, patched.code, 'utf8');
      }

      applied.push({
        code: 'component.unsafe-innerhtml-clear',
        kind: 'ast',
        file: relFile,
        action: dryRun
          ? `Would replace ${patched.appliedCount} unsafe \`.innerHTML = ''\` clear(s) with \`destroyByContainer()\` + \`replaceChildren()\`.`
          : `Replaced ${patched.appliedCount} unsafe \`.innerHTML = ''\` clear(s) with \`destroyByContainer()\` + \`replaceChildren()\`.`
      });
    }

    return { applied, skipped };
  }
};

/**
 * Fixer 3: `route.history-bypass`
 * Rewrites simple `history.replaceState({}, '', url)` / `history.pushState(null, '', url)`
 * calls to `slice.router.navigate(url, { replace: true })` / `slice.router.navigate(url)`.
 * Calls carrying non-empty history state objects are safely skipped with an
 * explicit agent-actionable reason.
 */
export const historyBypassFixer = {
  code: 'route.history-bypass',
  kind: 'ast',
  async run({ projectRoot, findings, dryRun }) {
    const applied = [];
    const skipped = [];
    const relFiles = uniqueFindingFiles(findings);

    for (const relFile of relFiles) {
      const absFile = path.join(projectRoot, relFile);
      if (!(await fs.pathExists(absFile))) continue;
      const source = await fs.readFile(absFile, 'utf8');

      let ast;
      try {
        ast = parseJs(source);
      } catch (error) {
        skipped.push({
          code: 'route.history-bypass',
          file: relFile,
          reason: `File does not parse (${error.message}); fix syntax first.`
        });
        continue;
      }

      const lines = source.split(/\r?\n/);
      const patches = [];

      traverseAst(ast, {
        CallExpression(pathRef) {
          const callee = pathRef.node.callee;
          if (callee?.type !== 'MemberExpression' || callee.computed) return;
          const method = callee.property?.name;
          if (method !== 'pushState' && method !== 'replaceState') return;

          const receiver = serializeExpr(callee.object);
          if (receiver !== 'history' && receiver !== 'window.history') return;

          const line = pathRef.node.loc?.start?.line ?? 1;
          if (isLineIgnored(lines, line, 'route.history-bypass')) return;

          const [stateArg, titleArg, urlArg] = pathRef.node.arguments || [];
          if (!urlArg) {
            skipped.push({
              code: 'route.history-bypass',
              file: relFile,
              reason: `Line ${line}: ${receiver}.${method}() has no URL argument; migrate manually.`
            });
            return;
          }

          const urlSource = source.slice(urlArg.start, urlArg.end).trim();
          if (method === 'replaceState' && /\b(?:location|url)\.pathname\b/i.test(urlSource)) return;

          const stateIsEmpty =
            stateArg?.type === 'NullLiteral' ||
            (stateArg?.type === 'ObjectExpression' && stateArg.properties.length === 0);
          const titleIsEmpty = isEmptyStringNode(titleArg);

          if (!stateIsEmpty || !titleIsEmpty) {
            skipped.push({
              code: 'route.history-bypass',
              file: relFile,
              reason: `Line ${line}: ${receiver}.${method}() passes custom state/title arguments; replace with slice.router.navigate() manually.`
            });
            return;
          }

          const replacement = method === 'replaceState'
            ? `slice.router.navigate(${urlSource}, { replace: true })`
            : `slice.router.navigate(${urlSource})`;

          patches.push({
            start: pathRef.node.start,
            end: pathRef.node.end,
            replacement
          });
        }
      });

      if (patches.length === 0) continue;

      const patched = applySourcePatches(source, patches);
      if (!patched.changed) continue;

      if (!dryRun) {
        await fs.writeFile(absFile, patched.code, 'utf8');
      }

      applied.push({
        code: 'route.history-bypass',
        kind: 'ast',
        file: relFile,
        action: dryRun
          ? `Would replace ${patched.appliedCount} history.pushState/replaceState call(s) with \`slice.router.navigate()\`.`
          : `Replaced ${patched.appliedCount} history.pushState/replaceState call(s) with \`slice.router.navigate()\`.`
      });
    }

    return { applied, skipped };
  }
};

export const AST_FIXERS = Object.freeze([
  routeColonParamFixer,
  unsafeInnerHtmlClearFixer,
  historyBypassFixer
]);
