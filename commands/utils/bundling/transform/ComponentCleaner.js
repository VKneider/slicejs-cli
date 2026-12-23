// commands/utils/bundling/transform/ComponentCleaner.js
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import { describeSyntaxError } from '../../SourceDiagnostics.js';
import { toSafeIdentifier } from '../shared/identifiers.js';
import { rewriteDynamicExternalImports, stripImports } from './ImportRewriter.js';
import { stripModuleExports } from './ExportRewriter.js';

/**
 * Fails the build on a component whose source is not valid JavaScript, before
 * anything tries to transform it.
 *
 * @param {string} code
 * @param {string} componentName
 * @param {string} sourceContext file path shown in the error
 * @throws {Error} with the file, line, column and a source frame
 */
export function assertComponentSourceParses(code, componentName, sourceContext) {
  const diagnosis = describeSyntaxError(code, sourceContext);
  if (diagnosis.ok) return;

  throw new Error(
    `Syntax error in component "${componentName}" at ${diagnosis.message}`
    + '\nFix the source above — the build cannot bundle a file it cannot parse.'
  );
}

/**
 * Works out which binding a component module default-exports.
 *
 * @param {string} code component source, before any transform
 * @param {string} componentName registered name
 * @param {string} sourceContext path, used in the error
 * @returns {{name: string, anonymous: boolean}}
 * @throws {Error} when the module has no default export
 */
export function resolveDefaultExportBinding(code, componentName, sourceContext) {
  const anonymousBinding = `__sliceComponent_${toSafeIdentifier(componentName)}`;

  let ast;
  try {
    ast = parse(code, { sourceType: 'module', plugins: ['jsx'] });
  } catch {
    // Unparseable source. Don't guess a binding — the generated bundle is
    // validated before it is written, and that reports the real problem.
    return { name: anonymousBinding, anonymous: false };
  }

  for (const node of ast.program.body) {
    if (node.type !== 'ExportDefaultDeclaration') continue;
    const declaration = node.declaration;

    if ((declaration.type === 'ClassDeclaration' || declaration.type === 'FunctionDeclaration')
      && declaration.id?.name) {
      return { name: declaration.id.name, anonymous: false };
    }
    if (declaration.type === 'Identifier') {
      return { name: declaration.name, anonymous: false };
    }
    // `export default class {}`, `export default function () {}`, or any
    // expression: nothing to reference, so bind it on the way out.
    return { name: anonymousBinding, anonymous: true };
  }

  throw new Error(
    `Component "${componentName}" has no default export (${sourceContext}). `
    + 'Slice loads a component with `const { default: myClass } = await import(...)`, '
    + `so ${componentName}.js must end with \`export default class ${componentName.replace(/[^A-Za-z0-9]/g, '')} { ... }\`.`
  );
}

/**
 * True when a component module awaits at its own top level (rather than inside
 * a function). Such a module is valid ESM, but its code is emitted inside the
 * class factory — so the factory must be declared async.
 *
 * @param {string} code component source, before any transform
 * @returns {boolean}
 */
export function hasModuleTopLevelAwait(code) {
  let ast;
  try {
    ast = parse(code, { sourceType: 'module', plugins: ['jsx'] });
  } catch {
    // Unparseable source: assume no top-level await. The bundle validation in
    // emitBundleArtifact is what catches whatever is actually wrong.
    return false;
  }

  let found = false;
  traverse.default(ast, {
    // `for await (...)` counts too — it is only legal in an async context.
    'AwaitExpression|ForOfStatement': (pathNode) => {
      if (found) return;
      if (pathNode.node.type === 'ForOfStatement' && !pathNode.node.await) return;
      if (pathNode.getFunctionParent()) return; // awaits inside a function are fine
      found = true;
      pathNode.stop();
    }
  });

  return found;
}

/**
 * Cleans component JavaScript source for embedding inside a bundle class factory:
 * validates syntax, detects top-level await, resolves default export binding,
 * strips module exports & imports (hoisting allowed public imports), rewrites
 * dynamic bare imports, guards customElements.define, and appends the global
 * registration + return statement.
 *
 * @param {string} code
 * @param {string} componentName
 * @param {object} [options={}]
 * @returns {{ code: string, hoistedImports: string[], hasTopLevelAwait: boolean }}
 */
export function cleanJavaScript(code, componentName, options = {}) {
  const sourceContext = options.sourceContext || componentName;
  const srcPath = options.srcPath || '';
  const onWarning = options.onWarning || null;
  const classify = options.classify || null;
  const isExternalEnabled = options.isExternalEnabled !== undefined ? options.isExternalEnabled : true;
  const isExternalAllowed = options.isExternalAllowed || (() => true);

  // Before any transform: a file that does not parse cannot be bundled, and
  // every downstream step degrades to regex fallbacks that hide the real cause.
  assertComponentSourceParses(code, componentName, sourceContext);

  // Detect this on the pristine source: the transforms below append a
  // top-level `return`, after which the code no longer parses as a module.
  const hasTopLevelAwait = hasModuleTopLevelAwait(code);

  // Resolve what the module actually default-exports, while the source is
  // still pristine.
  const defaultExport = resolveDefaultExportBinding(code, componentName, sourceContext);

  // Drop module-level `export` keywords before anything else, while the
  // source is still pristine enough to parse as a module.
  code = stripModuleExports(code, { sourceContext, onWarning });

  // Remove export default. An anonymous one (`export default class {}`) has no
  // binding to return, so give it one instead of leaving a bare class
  // expression, which is not a valid statement.
  code = defaultExport.anonymous
    ? code.replace(/export\s+default\s+/, `const ${defaultExport.name} = `)
    : code.replace(/export\s+default\s+/g, '');

  // Remove only unsupported imports (relative always removed, allowed absolute kept)
  const stripped = stripImports(code, {
    srcPath,
    sourceContext,
    collectHoistedImports: true,
    onWarning,
    classify
  });
  const hoistedImports = stripped.hoistedImports || [];
  code = stripped.code;

  // Rewrite dynamic `import('pkg')` of bare packages so they resolve from the
  // registered dependency at runtime.
  code = rewriteDynamicExternalImports(code, { isExternalEnabled, isExternalAllowed });

  // Guard customElements.define to avoid duplicate registrations
  code = code.replace(
    /customElements\.define\(([^)]+)\);?/g,
    (match, args) => {
      const firstArg = args.split(',')[0]?.trim() || '';
      if (!/^['"][^'"]+['"]$/.test(firstArg)) {
        return match;
      }
      return `if (!customElements.get(${firstArg})) { customElements.define(${args}); }`;
    }
  );

  // Make sure the class is available globally for bundle evaluation.
  const globalKey = `window[${JSON.stringify(componentName)}]`;

  // Preserve original customElements.define if it exists
  if (code.includes('customElements.define')) {
    const globalAssignment = `${globalKey} = ${defaultExport.name};\n`;
    const guardedDefineRegex = /if\s*\(\s*!\s*customElements\.get\([^)]*\)\s*\)\s*\{\s*customElements\.define\([^;]+\);?\s*\}\s*$/;
    const directDefineRegex = /customElements\.define\([^;]+\);?\s*$/;
    if (guardedDefineRegex.test(code)) {
      code = code.replace(guardedDefineRegex, `${globalAssignment}$&`);
    } else {
      code = code.replace(directDefineRegex, `${globalAssignment}$&`);
    }
  } else {
    code += `\n${globalKey} = ${defaultExport.name};`;
  }

  // Add return statement for bundle evaluation compatibility
  code += `\nreturn ${defaultExport.name};`;

  return {
    code,
    hoistedImports,
    hasTopLevelAwait
  };
}
