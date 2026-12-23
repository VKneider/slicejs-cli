// commands/utils/bundling/transform/ExportRewriter.js
import fs from 'fs-extra';
import path from 'path';
import { parse } from '@babel/parser';
import ExternalModuleBundler from '../ExternalModuleBundler.js';
import {
  describeExportTarget,
  describeMemberAccess,
  getDependencyDefaultFallbackKey
} from '../shared/identifiers.js';

/**
 * Top-level named/star export statements, in source order. Exports are only
 * valid at the top level, so program.body is the whole search space.
 * @param {string} code
 * @returns {Array<object>}
 */
export function parseModuleExportsFromCode(code) {
  const ast = parse(code, {
    sourceType: 'module',
    plugins: ['jsx']
  });

  return ast.program.body
    .filter((node) => node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
    .filter((node) => typeof node.start === 'number' && typeof node.end === 'number')
    .sort((a, b) => a.start - b.start);
}

export function rewriteModuleExportStatement(node, code, options = {}) {
  const { sourceContext = null, onWarning = null } = options;

  // `export const X = 1` / `export function f() {}` / `export class C {}`
  // become the bare declaration.
  if (node.type === 'ExportNamedDeclaration' && node.declaration) {
    return code.slice(node.declaration.start, node.declaration.end);
  }

  // A re-export (`export { x } from './y'`, `export * from './y'`) has no
  // local declaration to keep, and the factory has no exports object to
  // attach one to. Dropping it costs nothing inside the bundle, but it means
  // this file is acting as a barrel — worth saying so out loud.
  if (node.source) {
    if (typeof onWarning === 'function') {
      onWarning(
        `Warning: Dropping re-export '${code.slice(node.start, node.end).split('\n')[0].trim()}' from a component file (not supported in bundles)`,
        sourceContext
      );
    }
    return '';
  }

  // Plain `export { a, b }` — the declarations of a and b stay in the file,
  // so removing the statement loses nothing.
  return '';
}

/**
 * Last-resort strip for sources Babel cannot parse. Anchored to the start of
 * a line and required to be followed by a declaration keyword, so `export`
 * inside a string, a comment or a longer identifier is left alone.
 * @param {string} code
 * @returns {string}
 */
export function stripModuleExportsWithFallbackRegex(code) {
  return code.replace(
    /^([ \t]*)export[ \t]+(?=(?:const|let|var|class|function|async[ \t]+function)\b)/gm,
    '$1'
  );
}

/**
 * Removes module-level `export` keywords from a component's own source so it
 * can safely be embedded inside `SLICE_CLASS_FACTORY_* = () => { ... }`.
 * `export default` is handled separately by ComponentCleaner.
 * @param {string} code component source
 * @param {object} [options={}]
 * @returns {string}
 */
export function stripModuleExports(code, options = {}) {
  let exportNodes;
  try {
    exportNodes = parseModuleExportsFromCode(code);
  } catch {
    // Unparseable (e.g. TS syntax): fall back to a conservative keyword strip
    // rather than emitting a bundle that cannot be parsed at all.
    return stripModuleExportsWithFallbackRegex(code);
  }

  if (exportNodes.length === 0) return code;

  let cleaned = '';
  let cursor = 0;
  for (const node of exportNodes) {
    cleaned += code.slice(cursor, node.start);
    cleaned += rewriteModuleExportStatement(node, code, options);
    cursor = node.end;
  }
  cleaned += code.slice(cursor);

  return cleaned;
}

/**
 * A relative `.json` dependency (`import cfg from './data.json'`) is data, not
 * a JS module. Embed it as a literal: the whole document as the `default`
 * export, plus each top-level key as a named export.
 * @param {string} content
 * @param {string} exportVar
 * @returns {string}
 */
export function transformJsonModule(content, exportVar) {
  const trimmed = String(content).trim();
  try {
    JSON.parse(trimmed || 'null');
  } catch (error) {
    console.warn(`Warning: Invalid JSON dependency: ${error.message}. Emitting empty exports.`);
    return `${exportVar}.default = {};`;
  }
  const literal = trimmed || 'null';
  return [
    `const __sliceJson = ${literal};`,
    `${exportVar}.default = __sliceJson;`,
    `if (__sliceJson && typeof __sliceJson === "object" && !Array.isArray(__sliceJson)) { for (const __k in __sliceJson) { if (__k !== "default") ${exportVar}[__k] = __sliceJson[__k]; } }`
  ].join('\n');
}

/**
 * Resolves a relative import specifier written inside a bundled helper module
 * to the src-relative key it was registered under, so a re-export can look it
 * up in SLICE_BUNDLE_DEPENDENCIES.
 * @param {string} srcPath
 * @param {string} moduleName the helper's own src-relative path
 * @param {string} spec relative specifier (e.g. './x', '../lib/y.js')
 * @returns {string|null}
 */
export function resolveRelativeModuleKey(srcPath, moduleName, spec) {
  try {
    const moduleDir = path.dirname(path.join(srcPath, moduleName));
    let resolved = path.resolve(moduleDir, spec);
    if (!path.extname(resolved)) {
      for (const ext of ['.js', '.json', '.mjs']) {
        if (fs.existsSync(resolved + ext)) {
          resolved = resolved + ext;
          break;
        }
      }
    }
    if (!fs.existsSync(resolved)) return null;
    return path.relative(srcPath, resolved).replace(/\\/g, '/');
  } catch {
    return null;
  }
}

/**
 * JS expression that yields the exports object of a re-export source, or null
 * if it can't be resolved (absolute/URL source, or a missing relative file).
 * @param {string} srcPath
 * @param {string} moduleName re-exporting helper's src-relative path
 * @param {string} src the re-export source specifier
 * @param {boolean} preferShared
 * @param {Map<string, string>|null} [specifierToKey=null]
 * @returns {string|null}
 */
export function reexportDependencyExpression(srcPath, moduleName, src, preferShared, specifierToKey = null) {
  if (typeof src !== 'string') return null;
  const keyFor = (name) => preferShared
    ? `__sliceResolveBundleDependency(${JSON.stringify(name)})`
    : `SLICE_BUNDLE_DEPENDENCIES[${JSON.stringify(name)}]`;
  if (ExternalModuleBundler.isBareSpecifier(src)) {
    return keyFor(src);
  }
  if (src.startsWith('.')) {
    // Prefer the already-resolved key recorded on the module's import edges
    // (fs-free, exact match); fall back to resolving against the filesystem.
    const key = (specifierToKey && specifierToKey.get(src)) || resolveRelativeModuleKey(srcPath, moduleName, src);
    return key ? keyFor(key) : null;
  }
  return null; // absolute / URL re-export is unsupported
}

export function collectPatternIdentifiers(node, acc = []) {
  if (!node) return acc;
  switch (node.type) {
    case 'Identifier':
      acc.push(node.name);
      break;
    case 'ObjectPattern':
      for (const prop of node.properties) {
        if (prop.type === 'RestElement') {
          collectPatternIdentifiers(prop.argument, acc);
        } else {
          collectPatternIdentifiers(prop.value, acc);
        }
      }
      break;
    case 'ArrayPattern':
      for (const element of node.elements) {
        if (element) collectPatternIdentifiers(element, acc);
      }
      break;
    case 'AssignmentPattern':
      collectPatternIdentifiers(node.left, acc);
      break;
    case 'RestElement':
      collectPatternIdentifiers(node.argument, acc);
      break;
    default:
      break;
  }
  return acc;
}

export function transformExportedDeclaration(decl, content, exportVar) {
  const sourceOf = (n) => content.slice(n.start, n.end);

  if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
    const name = decl.id?.name;
    if (!name) return sourceOf(decl);
    // Keep the declaration so other code in the module can still reference the
    // name (intra-module references), then mirror it onto the exports object.
    // Each dependency is IIFE-scoped, so this local binding can't collide.
    return `${sourceOf(decl)}\n${describeExportTarget(exportVar, name)} = ${name};`;
  }

  if (decl.type === 'VariableDeclaration') {
    // Keep the declaration verbatim — preserving intra-module references and
    // initializer evaluation — then export every bound name.
    const names = [];
    for (const declarator of decl.declarations) {
      names.push(...collectPatternIdentifiers(declarator.id, []));
    }
    const assigns = names
      .map((n) => `${describeExportTarget(exportVar, n)} = ${n};`)
      .join('\n');
    return `${sourceOf(decl)}\n${assigns}`;
  }

  return sourceOf(decl);
}

export function transformDependencyStatement(node, content, exportVar, moduleName, fallbackKey, options = {}) {
  const sourceOf = (n) => content.slice(n.start, n.end);
  const preferShared = !!options.preferShared;
  const specifierToKey = options.specifierToKey || null;
  const srcPath = options.srcPath || '';
  const onWarning = options.onWarning || null;

  if (node.type === 'ImportDeclaration') {
    // An import listed in `handledSpecifiers` is not dropped: the caller
    // re-emits it as an IIFE-scoped binding (buildDependencyBindings), and
    // removing the original statement is the second half of that rewrite.
    // Only an import nothing rebinds is actually lost — warn for that one.
    const specifier = node.source?.value;
    const handled = options.handledSpecifiers instanceof Set
      && typeof specifier === 'string'
      && options.handledSpecifiers.has(specifier);

    if (!handled && !options.silent && typeof onWarning === 'function') {
      onWarning(
        `Warning: Stripping unsupported import inside bundled dependency: ${specifier}`,
        moduleName
      );
    }
    return '';
  }

  if (node.type === 'ExportAllDeclaration') {
    // `export * from './x'` (or 'pkg') — copy every own enumerable export of
    // the resolved module except `default` (per the ESM spec) onto the exports
    // object. The source module is registered earlier by the topological order.
    const depExpr = reexportDependencyExpression(srcPath, moduleName, node.source?.value, preferShared, specifierToKey);
    if (!depExpr) {
      if (typeof onWarning === 'function') {
        onWarning(
          `Warning: Dropping unresolvable 'export *' inside bundled dependency: ${node.source?.value}`,
          moduleName
        );
      }
      return '';
    }
    const tmp = `__sliceReexportAll_${node.start}`;
    return [
      `const ${tmp} = ${depExpr};`,
      `for (const __k of Object.keys(${tmp})) { if (__k !== "default") ${exportVar}[__k] = ${tmp}[__k]; }`
    ].join('\n');
  }

  if (node.type === 'ExportDefaultDeclaration') {
    const decl = node.declaration;
    const declSource = sourceOf(decl);
    const lines = [];
    // A named `export default class Foo {}` or `export default function foo() {}`
    // binds `Foo`/`foo` in the module's scope in ESM. Wrapping it in `(...)` turns
    // it into an expression whose name is invisible outside its own body, causing
    // ReferenceError on subsequent module-level references (e.g. `window.Foo = Foo`).
    if ((decl.type === 'ClassDeclaration' || decl.type === 'FunctionDeclaration') && decl.id?.name) {
      lines.push(declSource);
      lines.push(`${exportVar}.default = ${decl.id.name};`);
    } else {
      lines.push(`${exportVar}.default = (${declSource});`);
    }
    if (fallbackKey && fallbackKey !== 'default') {
      // Preserve the historical `<basename>Data` key so existing default
      // bindings (which pass it as the preferred key) keep resolving.
      lines.push(`${describeExportTarget(exportVar, fallbackKey)} = ${exportVar}.default;`);
    }
    return lines.join('\n');
  }

  if (node.type === 'ExportNamedDeclaration') {
    if (node.source) {
      // `export { a, b as c } from './x'` (or 'pkg') — map each PUBLIC name to
      // the corresponding member of the resolved module's exports object.
      const depExpr = reexportDependencyExpression(srcPath, moduleName, node.source.value, preferShared, specifierToKey);
      if (!depExpr) {
        if (typeof onWarning === 'function') {
          onWarning(
            `Warning: Dropping unresolvable re-export inside bundled dependency: ${node.source.value}`,
            moduleName
          );
        }
        return '';
      }
      const tmp = `__sliceReexport_${node.start}`;
      const lines = [`const ${tmp} = ${depExpr};`];
      for (const spec of node.specifiers || []) {
        const localName = spec.local?.name ?? spec.local?.value;
        const exportedName = spec.exported?.name ?? spec.exported?.value;
        if (!localName || !exportedName) continue;
        lines.push(`${describeExportTarget(exportVar, exportedName)} = ${tmp}${describeMemberAccess(localName)};`);
      }
      return lines.join('\n');
    }

    if (node.declaration) {
      return transformExportedDeclaration(node.declaration, content, exportVar);
    }

    // `export { local as exported, ... }` — key the exports object by the
    // PUBLIC (exported) name, mapped to the local binding's value.
    return node.specifiers
      .map((spec) => {
        const localName = spec.local.name;
        const exportedName = spec.exported.name ?? spec.exported.value;
        return `${describeExportTarget(exportVar, exportedName)} = ${localName};`;
      })
      .join('\n');
  }

  // Any other top-level statement is kept verbatim.
  return sourceOf(node);
}

export function transformDependencyContentRegexFallback(content, exportVar, moduleName) {
  const dataName = getDependencyDefaultFallbackKey(moduleName);
  const exportPrefix = dataName ? `${exportVar}.${dataName} = ` : `${exportVar}.default = `;

  return content
    .replace(/export\s+const\s+(\w+)\s*=\s*/g, `${exportVar}.$1 = `)
    .replace(/export\s+let\s+(\w+)\s*=\s*/g, `${exportVar}.$1 = `)
    .replace(/export\s+var\s+(\w+)\s*=\s*/g, `${exportVar}.$1 = `)
    .replace(/export\s+function\s+(\w+)/g, `${exportVar}.$1 = function`)
    .replace(/export\s+default\s+/g, exportPrefix)
    .replace(/export\s*{\s*([^}]+)\s*}/g, (match, exportsStr) => {
      return exportsStr
        .split(',')
        .map((exp) => {
          const cleanExp = exp.trim();
          const varName = cleanExp.split(' as ')[0].trim();
          return `${exportVar}.${varName} = ${varName};`;
        })
        .join('\n');
    })
    .replace(/^\s*export\s+/gm, '');
}

export function transformDependencyContent(content, exportVar, moduleName, options = {}) {
  // A `.json` dependency is data — embed it directly instead of parsing it as
  // a JS module (which would drop its contents).
  if (typeof moduleName === 'string' && moduleName.endsWith('.json')) {
    return transformJsonModule(content, exportVar);
  }

  let ast;
  try {
    ast = parse(content, { sourceType: 'module', plugins: ['jsx'] });
  } catch {
    // Unparseable content (e.g. TS syntax): fall back to the regex transform
    // so we never lose a dependency entirely.
    return transformDependencyContentRegexFallback(content, exportVar, moduleName);
  }

  const fallbackKey = getDependencyDefaultFallbackKey(moduleName);
  const statements = ast.program.body
    .filter((node) => typeof node.start === 'number' && typeof node.end === 'number')
    .sort((a, b) => a.start - b.start);

  let cursor = 0;
  let output = '';
  for (const node of statements) {
    output += content.slice(cursor, node.start);
    output += transformDependencyStatement(node, content, exportVar, moduleName, fallbackKey, options);
    cursor = node.end;
  }
  output += content.slice(cursor);
  return output;
}
