import fs from 'fs-extra';
import path from 'path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';

import Print from '../Print.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';
import { componentTagFromSource, findUnscopedSelectors } from '../utils/cssScope.js';
import { auditComponentDetails } from '../utils/componentAudit.js';
import { checkHiddenOverriddenByDisplay, checkNativeInternalLinks } from '../utils/audit/cssHtmlRules.js';
import { getConfigPath, getComponentsJsPath, joinRoot } from '../utils/PathHelper.js';
import {
  describeSyntaxError,
  findUnresolvedRelativeImports,
  hasDefaultExport,
  findUnknownComponentBuilds
} from '../utils/SourceDiagnostics.js';

const TYPE_MAP = {
  string: 'string',
  number: 'number',
  boolean: 'boolean',
  object: 'Record<string, unknown>',
  array: 'unknown[]',
  function: '(...args: unknown[]) => unknown',
  any: 'unknown'
};

const literalValueFromAst = (node) => {
  if (!node) return undefined;
  if (node.type === 'StringLiteral' || node.type === 'NumericLiteral' || node.type === 'BooleanLiteral') {
    return node.value;
  }
  if (node.type === 'NullLiteral') {
    return null;
  }
  if (node.type === 'TemplateLiteral' && (node.expressions || []).length === 0) {
    return node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw ?? '';
  }
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+') &&
    node.argument?.type === 'NumericLiteral'
  ) {
    return node.operator === '-' ? -node.argument.value : +node.argument.value;
  }
  return undefined;
};

const keyNameFromAst = (keyNode) => {
  if (!keyNode) return null;
  if (keyNode.type === 'Identifier') return keyNode.name;
  if (keyNode.type === 'StringLiteral') return keyNode.value;
  if (keyNode.type === 'NumericLiteral') return String(keyNode.value);
  return null;
};

// ============================================================
// Static constant & relative-import resolver for `static props`
// ============================================================

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Tracks unresolved keys/spreads on partially-resolved plain objects across
// modules (WeakMap keys are GC'd automatically once the pass finishes).
const OBJECT_META_MAP = new WeakMap();

const isValidStaticPropTypeValue = (value) => (
  typeof value === 'string' ||
  value === null ||
  (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string'))
);

const isObjectFreezeCall = (node) => (
  node?.type === 'CallExpression' &&
  node.callee?.type === 'MemberExpression' &&
  !node.callee.computed &&
  node.callee.object?.type === 'Identifier' &&
  node.callee.object.name === 'Object' &&
  keyNameFromAst(node.callee.property) === 'freeze' &&
  node.arguments?.length >= 1
);

const resolveRelativeModuleFileSync = (fromFile, specifier) => {
  if (!fromFile || typeof specifier !== 'string') return null;
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;

  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.js`, `${base}.mjs`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore fs probe errors
    }
  }
  return null;
};

const loadModuleStaticResolverSync = (targetFile, moduleCache) => {
  if (!targetFile) return null;
  const normalized = path.resolve(targetFile);
  if (moduleCache.has(normalized)) {
    return moduleCache.get(normalized);
  }
  // Insert placeholder before parsing to guard against circular imports.
  moduleCache.set(normalized, null);

  let source;
  try {
    source = fs.readFileSync(normalized, 'utf8');
  } catch {
    return null;
  }

  let ast;
  try {
    ast = parse(source, { sourceType: 'module', plugins: ['classProperties'] });
  } catch {
    return null;
  }

  const resolver = createStaticValueResolver(ast, normalized, moduleCache);
  moduleCache.set(normalized, resolver);
  return resolver;
};

const createStaticValueResolver = (ast, filePath = null, moduleCache = new Map()) => {
  const localConsts = new Map();       // name -> AST node (or { kind: 'destructured', sourceNode, propKey })
  const relativeImports = new Map();   // localName -> { specifier, importedName }
  const namedExports = new Map();      // exportedName -> { localName } | { specifier, importedName }
  const starReExports = [];            // relative specifiers from `export * from '...'`
  let defaultExportNode = null;

  const recordConstDeclarator = (decl) => {
    if (!decl?.init) return;
    if (decl.id?.type === 'Identifier') {
      localConsts.set(decl.id.name, { kind: 'node', node: decl.init });
    } else if (decl.id?.type === 'ObjectPattern') {
      for (const prop of decl.id.properties || []) {
        if (prop.type !== 'ObjectProperty' || prop.value?.type !== 'Identifier') continue;
        const propKey = keyNameFromAst(prop.key);
        if (!propKey) continue;
        localConsts.set(prop.value.name, { kind: 'destructured', sourceNode: decl.init, propKey });
      }
    }
  };

  for (const stmt of ast?.program?.body || []) {
    if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const') {
      for (const decl of stmt.declarations || []) {
        recordConstDeclarator(decl);
      }
    } else if (stmt.type === 'ImportDeclaration') {
      const specifier = stmt.source?.value;
      if (typeof specifier !== 'string' || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
        continue;
      }
      for (const spec of stmt.specifiers || []) {
        if (spec.type === 'ImportSpecifier') {
          relativeImports.set(spec.local.name, {
            specifier,
            importedName: keyNameFromAst(spec.imported)
          });
        } else if (spec.type === 'ImportDefaultSpecifier') {
          relativeImports.set(spec.local.name, {
            specifier,
            importedName: 'default'
          });
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          relativeImports.set(spec.local.name, {
            specifier,
            importedName: '*'
          });
        }
      }
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration?.type === 'VariableDeclaration' && stmt.declaration.kind === 'const') {
        for (const decl of stmt.declaration.declarations || []) {
          recordConstDeclarator(decl);
          if (decl.id?.type === 'Identifier') {
            namedExports.set(decl.id.name, { localName: decl.id.name });
          } else if (decl.id?.type === 'ObjectPattern') {
            for (const prop of decl.id.properties || []) {
              if (prop.type === 'ObjectProperty' && prop.value?.type === 'Identifier') {
                namedExports.set(prop.value.name, { localName: prop.value.name });
              }
            }
          }
        }
      } else if (stmt.source?.value) {
        const specifier = stmt.source.value;
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          for (const spec of stmt.specifiers || []) {
            if (spec.type === 'ExportSpecifier') {
              const exportedName = keyNameFromAst(spec.exported);
              const importedName = keyNameFromAst(spec.local);
              if (exportedName && importedName) {
                namedExports.set(exportedName, { specifier, importedName });
              }
            }
          }
        }
      } else {
        for (const spec of stmt.specifiers || []) {
          if (spec.type === 'ExportSpecifier') {
            const exportedName = keyNameFromAst(spec.exported);
            const localName = keyNameFromAst(spec.local);
            if (exportedName && localName) {
              namedExports.set(exportedName, { localName });
            }
          }
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      defaultExportNode = stmt.declaration;
    } else if (stmt.type === 'ExportAllDeclaration') {
      const specifier = stmt.source?.value;
      if (typeof specifier === 'string' && (specifier.startsWith('./') || specifier.startsWith('../'))) {
        starReExports.push(specifier);
      }
    }
  }

  const moduleKey = filePath ? path.resolve(filePath) : '<inline>';

  const unwrapNode = (node) => {
    let current = node;
    while (current) {
      if (isObjectFreezeCall(current)) {
        current = current.arguments[0];
        continue;
      }
      if (current.type === 'ParenthesizedExpression' || current.type === 'TSAsExpression' || current.type === 'TSTypeAssertion') {
        current = current.expression;
        continue;
      }
      break;
    }
    return current;
  };

  const resolveExport = (exportName, stack) => {
    const cycleKey = `${moduleKey}::export::${exportName}`;
    if (stack.has(cycleKey)) return { resolved: false, value: undefined };
    const nextStack = new Set(stack);
    nextStack.add(cycleKey);

    if (exportName === 'default') {
      if (!defaultExportNode) return { resolved: false, value: undefined };
      return resolveNode(defaultExportNode, nextStack);
    }

    if (exportName === '*') {
      const ns = {};
      for (const name of namedExports.keys()) {
        const res = resolveExport(name, nextStack);
        if (res.resolved) ns[name] = res.value;
      }
      for (const specifier of starReExports) {
        const target = resolveRelativeModuleFileSync(filePath, specifier);
        const child = loadModuleStaticResolverSync(target, moduleCache);
        if (!child) continue;
        const childNs = child.resolveExport('*', nextStack);
        if (childNs.resolved && isPlainObject(childNs.value)) {
          for (const [k, v] of Object.entries(childNs.value)) {
            if (!(k in ns)) ns[k] = v;
          }
        }
      }
      return { resolved: true, value: ns };
    }

    const entry = namedExports.get(exportName);
    if (entry) {
      if (entry.localName) {
        return resolveIdentifier(entry.localName, nextStack);
      }
      if (entry.specifier) {
        const target = resolveRelativeModuleFileSync(filePath, entry.specifier);
        const child = loadModuleStaticResolverSync(target, moduleCache);
        return child ? child.resolveExport(entry.importedName, nextStack) : { resolved: false, value: undefined };
      }
    }

    for (const specifier of starReExports) {
      const target = resolveRelativeModuleFileSync(filePath, specifier);
      const child = loadModuleStaticResolverSync(target, moduleCache);
      if (!child) continue;
      const res = child.resolveExport(exportName, nextStack);
      if (res.resolved) return res;
    }

    return { resolved: false, value: undefined };
  };

  const resolveIdentifier = (name, stack) => {
    if (name === 'undefined') return { resolved: true, value: undefined };
    const cycleKey = `${moduleKey}::id::${name}`;
    if (stack.has(cycleKey)) return { resolved: false, value: undefined };
    const nextStack = new Set(stack);
    nextStack.add(cycleKey);

    const local = localConsts.get(name);
    if (local) {
      if (local.kind === 'node') {
        return resolveNode(local.node, nextStack);
      }
      if (local.kind === 'destructured') {
        const objRes = resolveNode(local.sourceNode, nextStack);
        if (objRes.resolved && isPlainObject(objRes.value) && Object.prototype.hasOwnProperty.call(objRes.value, local.propKey)) {
          return { resolved: true, value: objRes.value[local.propKey] };
        }
        return { resolved: false, value: undefined };
      }
    }

    const imp = relativeImports.get(name);
    if (imp) {
      const target = resolveRelativeModuleFileSync(filePath, imp.specifier);
      const child = loadModuleStaticResolverSync(target, moduleCache);
      if (!child) return { resolved: false, value: undefined };
      return child.resolveExport(imp.importedName, nextStack);
    }

    return { resolved: false, value: undefined };
  };

  const resolveNode = (rawNode, stack = new Set(), scope = null) => {
    const node = unwrapNode(rawNode);
    if (!node) return { resolved: false, value: undefined };

    const literal = literalValueFromAst(node);
    if (literal !== undefined || node.type === 'NullLiteral') {
      return { resolved: true, value: literal };
    }

    if (node.type === 'TemplateLiteral') {
      const quasis = node.quasis || [];
      const expressions = node.expressions || [];
      let out = '';
      for (let i = 0; i < quasis.length; i++) {
        out += quasis[i]?.value?.cooked ?? quasis[i]?.value?.raw ?? '';
        if (i < expressions.length) {
          const exprRes = resolveNode(expressions[i], stack, scope);
          if (
            !exprRes.resolved ||
            (typeof exprRes.value !== 'string' && typeof exprRes.value !== 'number' && typeof exprRes.value !== 'boolean')
          ) {
            return { resolved: false, value: undefined };
          }
          out += String(exprRes.value);
        }
      }
      return { resolved: true, value: out };
    }

    if (node.type === 'Identifier') {
      if (scope && scope.has(node.name)) {
        return { resolved: true, value: scope.get(node.name) };
      }
      return resolveIdentifier(node.name, stack);
    }

    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed
    ) {
      const method = keyNameFromAst(node.callee.property);
      if (
        node.callee.object?.type === 'Identifier' &&
        node.callee.object.name === 'Object' &&
        (method === 'keys' || method === 'values') &&
        node.arguments?.length >= 1
      ) {
        const argRes = resolveNode(node.arguments[0], stack, scope);
        if (isPlainObject(argRes.value)) {
          const argMeta = OBJECT_META_MAP.get(argRes.value);
          if (method === 'keys' && !argMeta?.unresolvedSpread) {
            return { resolved: true, value: Object.keys(argRes.value) };
          }
          if (method === 'values' && argRes.resolved) {
            return { resolved: true, value: Object.values(argRes.value) };
          }
        }
        return { resolved: false, value: undefined };
      }

      if (method === 'concat' || method === 'map' || method === 'flatMap') {
        const recvRes = resolveNode(node.callee.object, stack, scope);
        if (recvRes.resolved && Array.isArray(recvRes.value)) {
          if (method === 'concat') {
            const out = [...recvRes.value];
            for (const arg of node.arguments || []) {
              const argRes = resolveNode(arg, stack, scope);
              if (!argRes.resolved) return { resolved: false, value: undefined };
              if (Array.isArray(argRes.value)) out.push(...argRes.value);
              else out.push(argRes.value);
            }
            return { resolved: true, value: out };
          }
          const cb = node.arguments?.[0];
          if (
            cb?.type === 'ArrowFunctionExpression' &&
            cb.body?.type !== 'BlockStatement' &&
            cb.params?.length >= 1 &&
            cb.params?.length <= 2 &&
            cb.params.every((p) => p.type === 'Identifier')
          ) {
            const itemParam = cb.params[0].name;
            const indexParam = cb.params[1]?.name || null;
            const out = [];
            for (let i = 0; i < recvRes.value.length; i++) {
              const childScope = new Map(scope || []);
              childScope.set(itemParam, recvRes.value[i]);
              if (indexParam) childScope.set(indexParam, i);
              const elemRes = resolveNode(cb.body, stack, childScope);
              if (!elemRes.resolved) return { resolved: false, value: undefined };
              if (method === 'flatMap' && Array.isArray(elemRes.value)) {
                out.push(...elemRes.value);
              } else {
                out.push(elemRes.value);
              }
            }
            return { resolved: true, value: out };
          }
        }
      }
      return { resolved: false, value: undefined };
    }

    if (node.type === 'MemberExpression') {
      const objRes = resolveNode(node.object, stack, scope);
      if (!objRes.resolved || objRes.value === null || typeof objRes.value !== 'object') {
        return { resolved: false, value: undefined };
      }
      let propKey = null;
      if (node.computed) {
        const keyRes = resolveNode(node.property, stack, scope);
        if (!keyRes.resolved || (typeof keyRes.value !== 'string' && typeof keyRes.value !== 'number')) {
          return { resolved: false, value: undefined };
        }
        propKey = String(keyRes.value);
      } else {
        propKey = keyNameFromAst(node.property);
      }
      if (propKey === null || !Object.prototype.hasOwnProperty.call(objRes.value, propKey)) {
        return { resolved: false, value: undefined };
      }
      return { resolved: true, value: objRes.value[propKey] };
    }

    if (node.type === 'ArrayExpression') {
      const out = [];
      let allResolved = true;
      for (const element of node.elements || []) {
        if (!element) continue;
        if (element.type === 'SpreadElement') {
          const spreadRes = resolveNode(element.argument, stack, scope);
          if (spreadRes.resolved && Array.isArray(spreadRes.value)) {
            out.push(...spreadRes.value);
          } else {
            allResolved = false;
          }
          continue;
        }
        const elemRes = resolveNode(element, stack, scope);
        if (elemRes.resolved) {
          out.push(elemRes.value);
        } else {
          allResolved = false;
        }
      }
      return { resolved: allResolved, value: out };
    }

    if (node.type === 'ObjectExpression') {
      const out = {};
      const unresolvedKeys = new Set();
      let unresolvedSpread = false;
      let allResolved = true;
      for (const property of node.properties || []) {
        if (property.type === 'SpreadElement') {
          const spreadRes = resolveNode(property.argument, stack, scope);
          if (spreadRes.resolved && isPlainObject(spreadRes.value)) {
            Object.assign(out, spreadRes.value);
          } else if (isPlainObject(spreadRes.value)) {
            Object.assign(out, spreadRes.value);
            const spreadMeta = OBJECT_META_MAP.get(spreadRes.value);
            if (spreadMeta?.unresolvedSpread) unresolvedSpread = true;
            if (spreadMeta?.unresolvedKeys) {
              for (const k of spreadMeta.unresolvedKeys) unresolvedKeys.add(k);
            }
            allResolved = false;
          } else {
            unresolvedSpread = true;
            allResolved = false;
          }
          continue;
        }
        if (property.type !== 'ObjectProperty') continue;
        let key;
        if (property.computed) {
          const keyRes = resolveNode(property.key, stack, scope);
          if (!keyRes.resolved || (typeof keyRes.value !== 'string' && typeof keyRes.value !== 'number')) {
            unresolvedSpread = true;
            allResolved = false;
            continue;
          }
          key = String(keyRes.value);
        } else {
          key = keyNameFromAst(property.key);
        }
        if (!key) continue;
        const valRes = resolveNode(property.value, stack, scope);
        if (valRes.resolved) {
          out[key] = valRes.value;
          unresolvedKeys.delete(key);
        } else {
          if (valRes.value !== undefined) {
            out[key] = valRes.value;
          }
          unresolvedKeys.add(key);
          allResolved = false;
        }
      }
      const objectMeta = { unresolvedKeys, unresolvedSpread };
      OBJECT_META_MAP.set(out, objectMeta);
      return { resolved: allResolved, value: out, objectMeta };
    }

    return { resolved: false, value: undefined };
  };

  return {
    unwrapNode,
    resolveNode,
    resolveExport,
    resolveIdentifier,
    getObjectMeta: (obj) => OBJECT_META_MAP.get(obj) || null
  };
};

const astNodeToValue = (node, resolver = null) => {
  if (!node) return undefined;
  if (resolver) {
    const res = resolver.resolveNode(node);
    return res.value;
  }

  const literal = literalValueFromAst(node);
  if (literal !== undefined || (node && node.type === 'NullLiteral')) {
    return literal;
  }

  if (node.type === 'ArrayExpression') {
    return (node.elements || [])
      .map((element) => astNodeToValue(element))
      .filter((value) => value !== undefined);
  }

  if (node.type === 'ObjectExpression') {
    const out = {};
    for (const property of node.properties || []) {
      if (property.type !== 'ObjectProperty') continue;
      const key = keyNameFromAst(property.key);
      if (!key) continue;
      const value = astNodeToValue(property.value);
      if (value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  }

  return undefined;
};

const normalizePropType = (rawType) => {
  if (typeof rawType === 'string') {
    return rawType.toLowerCase();
  }
  if (Array.isArray(rawType) && rawType.length > 0 && rawType.every((entry) => typeof entry === 'string')) {
    const unique = Array.from(new Set(rawType.map((entry) => entry.toLowerCase())));
    return unique.length === 1 ? unique[0] : unique;
  }
  return 'any';
};

const normalizePropConfig = (rawConfig, { includeDefault = false } = {}) => {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return { type: 'any', required: false };
  }

  const config = {
    type: normalizePropType(rawConfig.type),
    required: rawConfig.required === true
  };

  if (includeDefault && rawConfig.default !== undefined) {
    config.default = rawConfig.default;
  }

  if (Array.isArray(rawConfig.allowedValues) && rawConfig.allowedValues.length > 0) {
    config.allowedValues = rawConfig.allowedValues;
  }

  if (rawConfig.schema && typeof rawConfig.schema === 'object' && !Array.isArray(rawConfig.schema)) {
    const schema = {};
    for (const [name, nestedRaw] of Object.entries(rawConfig.schema)) {
      schema[name] = normalizePropConfig(nestedRaw, { includeDefault });
    }
    config.schema = schema;
  }

  if (rawConfig.items && typeof rawConfig.items === 'object' && !Array.isArray(rawConfig.items)) {
    config.items = normalizePropConfig(rawConfig.items, { includeDefault });
  }

  return config;
};

const extractStaticPropsFromObjectExpression = (objectExpressionNode, resolver = null, options = {}) => {
  const raw = astNodeToValue(objectExpressionNode, resolver);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const props = {};
  for (const [propName, rawConfig] of Object.entries(raw)) {
    props[propName] = normalizePropConfig(rawConfig, options);
  }

  return Object.keys(props).length > 0 ? props : null;
};

// ============================================================
// Event registry scanning (slice.events.register(...) call sites)
// ============================================================

const PAYLOAD_TYPE_MAP = {
  string: 'string',
  number: 'number',
  boolean: 'boolean',
  object: 'Record<string, unknown>',
  array: 'unknown[]',
  function: '(...args: unknown[]) => unknown',
  any: 'unknown'
};

// Translate a payload mini-schema into a TS type.
//  - null/undefined        => 'void'
//  - 'string' (a scalar)   => 'string'
//  - { id: 'number', ... } => '{ id: number; ... }'
//  - field value may also be { type: 'number' } (long form)
const payloadToTs = (payload) => {
  if (payload === null || payload === undefined) return 'void';
  if (typeof payload === 'string') return PAYLOAD_TYPE_MAP[payload.toLowerCase()] || 'unknown';
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const inner = Object.entries(payload)
      .map(([key, value]) => {
        let tsType = 'unknown';
        if (typeof value === 'string') {
          tsType = PAYLOAD_TYPE_MAP[value.toLowerCase()] || 'unknown';
        } else if (value && typeof value === 'object' && typeof value.type === 'string') {
          tsType = PAYLOAD_TYPE_MAP[value.type.toLowerCase()] || 'unknown';
        }
        return `${tsPropertyKey(key)}?: ${tsType}`;
      })
      .join('; ');
    return inner.length > 0 ? `{ ${inner} }` : 'Record<string, unknown>';
  }
  return 'unknown';
};

const emitTypeWarning = ({ warnings, silent, code, file = null, line = null, component = null, prop = null, message, fix = null }) => {
  if (Array.isArray(warnings)) {
    warnings.push({
      severity: 'warning',
      code,
      file,
      line,
      component,
      prop,
      message,
      fix
    });
  }
  if (!silent) {
    Print.warning(message);
  }
};

const parseModule = (source, filePath, { silent = false, warnings = null, projectRoot = null } = {}) => {
  try {
    return parse(source, { sourceType: 'module', plugins: ['classProperties'] });
  } catch (parseError) {
    const relFile = filePath && projectRoot ? toPosixRelative(projectRoot, filePath) : (filePath || null);
    const loc = parseError.loc ? ` at line ${parseError.loc.line}, column ${parseError.loc.column}` : '';
    emitTypeWarning({
      warnings,
      silent,
      code: 'types.parse-error',
      file: relFile,
      line: parseError.loc?.line ?? null,
      message: `Parse error in ${relFile || 'unknown file'}${loc}: ${parseError.message}`,
      fix: `Fix the syntax error in ${relFile || 'the source file'}${parseError.loc?.line ? `:${parseError.loc.line}` : ''} and re-run "slice types generate".`
    });
    return null;
  }
};

// Matches `<x>.events.register(...)` — covers slice.events, this.events (bind), window.slice.events.
const isEventsRegisterCallee = (callee) => {
  return (
    callee &&
    callee.type === 'MemberExpression' &&
    keyNameFromAst(callee.property) === 'register' &&
    callee.object &&
    callee.object.type === 'MemberExpression' &&
    keyNameFromAst(callee.object.property) === 'events'
  );
};

// Resolve an exported object literal from a module file (export const NAME = {...} / export default {...}).
const resolveExportedObject = async (modulePath, exportName) => {
  if (!(await fs.pathExists(modulePath))) return null;
  let source;
  try {
    source = await fs.readFile(modulePath, 'utf8');
  } catch {
    return null;
  }
  const ast = parseModule(source, modulePath);
  if (!ast) return null;

  let found = null;
  traverse.default(ast, {
    ExportDefaultDeclaration(pathRef) {
      if (exportName !== 'default') return;
      const decl = pathRef.node.declaration;
      if (decl && decl.type === 'ObjectExpression') found = decl;
    },
    ExportNamedDeclaration(pathRef) {
      const decl = pathRef.node.declaration;
      if (decl && decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations) {
          if (keyNameFromAst(d.id) === exportName && d.init && d.init.type === 'ObjectExpression') {
            found = d.init;
          }
        }
      }
    }
  });

  return found ? astNodeToValue(found) : null;
};

// Resolve a relative import specifier to an absolute .js file path.
const resolveRelativeModule = async (fromFile, specifier) => {
  if (!specifier.startsWith('.')) return null; // bare imports are not followed
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (await fs.pathExists(candidate) && (await fs.stat(candidate)).isFile()) return candidate;
  }
  return null;
};

const mergeCatalog = (registry, catalog, prefix = '') => {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return;
  for (const [key, definition] of Object.entries(catalog)) {
    const eventName = `${prefix}${key}`;
    const payload =
      definition && typeof definition === 'object' && !Array.isArray(definition)
        ? definition.payload ?? null
        : null;
    registry[eventName] = { payload };
  }
};

// Scan src/**/*.js for slice.events.register(<catalog>) calls and build the event registry.
// Source files that participate in the static event graph. Specs, tests and
// generated artifacts must never be documented as application emitters.
const isEventSourceFile = (filePath, srcDir) => {
  const name = path.basename(filePath).toLowerCase();
  if (name.endsWith('.spec.js') || name.endsWith('.test.js') || name.endsWith('.generated.js')) return false;
  const relative = path.relative(srcDir, filePath).replace(/\\/g, '/');
  if (relative.startsWith('public/') || relative.startsWith('bundles/')) return false;
  return true;
};

const collectEventSourceFiles = async (srcDir) =>
  (await collectJavaScriptFiles(srcDir)).filter((file) => isEventSourceFile(file, srcDir));

const categoryForEventSource = (relFile) => {
  const match = relFile.match(/^src\/Components\/([^/]+)\//);
  return match ? match[1] : null;
};

const collectEventRegistry = async ({ projectRoot, silent = false, warnings = null }) => {
  const srcDir = joinRoot(projectRoot, 'src');
  const files = await collectEventSourceFiles(srcDir);
  const registry = {};

  for (const file of files) {
    let source;
    try {
      source = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (!source.includes('.events.register(')) continue; // cheap prefilter

    const ast = parseModule(source, file, { silent, warnings, projectRoot });
    if (!ast) continue;

    // Collect local object-literal consts and import bindings up front.
    const localObjects = new Map(); // name -> ObjectExpression node
    const imports = new Map(); // localName -> { source, imported }
    traverse.default(ast, {
      VariableDeclarator(pathRef) {
        const node = pathRef.node;
        if (node.id?.type === 'Identifier' && node.init?.type === 'ObjectExpression') {
          localObjects.set(node.id.name, node.init);
        }
      },
      ImportDeclaration(pathRef) {
        const src = pathRef.node.source?.value;
        for (const spec of pathRef.node.specifiers || []) {
          if (spec.type === 'ImportDefaultSpecifier') {
            imports.set(spec.local.name, { source: src, imported: 'default' });
          } else if (spec.type === 'ImportSpecifier') {
            imports.set(spec.local.name, { source: src, imported: keyNameFromAst(spec.imported) });
          }
        }
      }
    });

    // Find the register() call sites and capture their arguments. Supports both
    // register(catalog) and register('namespace', catalog).
    const pendingCalls = [];
    traverse.default(ast, {
      CallExpression(pathRef) {
        if (!isEventsRegisterCallee(pathRef.node.callee)) return;
        pendingCalls.push({ args: pathRef.node.arguments, line: pathRef.node.loc?.start?.line ?? null });
      }
    });

    const relFile = toPosixRelative(projectRoot, file);
    // Resolve a catalog arg node to a plain object (inline literal, local const, or import).
    const resolveCatalogArg = async (arg, line) => {
      if (!arg) return null;
      if (arg.type === 'ObjectExpression') return astNodeToValue(arg);
      if (arg.type === 'Identifier') {
        if (localObjects.has(arg.name)) return astNodeToValue(localObjects.get(arg.name));
        if (imports.has(arg.name)) {
          const { source: importSource, imported } = imports.get(arg.name);
          const modulePath = await resolveRelativeModule(file, importSource);
          if (modulePath) return resolveExportedObject(modulePath, imported);
          emitTypeWarning({
            warnings,
            silent,
            code: 'types.event-catalog-unresolved',
            file: relFile,
            line,
            message: `Could not resolve event catalog import "${arg.name}" from "${importSource}" in ${relFile}`,
            fix: `Ensure "${importSource}" resolves to a local module exporting "${imported}".`
          });
          return null;
        }
        emitTypeWarning({
          warnings,
          silent,
          code: 'types.event-catalog-dynamic',
          file: relFile,
          line,
          message: `slice.events.register(${arg.name}) in ${relFile}: argument is not a literal/imported object — skipped for typing.`,
          fix: `Declare "${arg.name}" as a top-level object literal or static import in ${relFile}.`
        });
        return null;
      }
      emitTypeWarning({
        warnings,
        silent,
        code: 'types.event-catalog-dynamic',
        file: relFile,
        line,
        message: `slice.events.register(...) in ${relFile}: argument is not an object literal — skipped for typing.`,
        fix: `Pass a static object literal or imported const catalog to slice.events.register(...) in ${relFile}.`
      });
      return null;
    };

    for (const { args, line } of pendingCalls) {
      let prefix = '';
      let catalogArg = args[0];
      // register('namespace', catalog) — first arg is a string literal.
      if (args[0] && args[0].type === 'StringLiteral') {
        const ns = String(args[0].value).trim();
        prefix = ns.endsWith(':') ? ns : `${ns}:`;
        catalogArg = args[1];
      }
      const catalog = await resolveCatalogArg(catalogArg, line);
      mergeCatalog(registry, catalog, prefix);
    }
  }

  return registry;
};

// Matches `<x>.events.<method>(...)` — covers slice.events / this.events (bind) / window.slice.events.
const isEventsMethodCallee = (callee, methods) => {
  return (
    callee &&
    callee.type === 'MemberExpression' &&
    methods.includes(keyNameFromAst(callee.property)) &&
    callee.object &&
    callee.object.type === 'MemberExpression' &&
    keyNameFromAst(callee.object.property) === 'events'
  );
};

// Matches `<x>.events.bind(...)` (e.g. `slice.events.bind(this)`).
const isEventsBindCall = (node) => {
  return Boolean(
    node &&
    node.type === 'CallExpression' &&
    isEventsMethodCallee(node.callee, ['bind'])
  );
};

// Nearest enclosing class name for a call site (the component/service that emits/listens).
const enclosingClassName = (pathRef) => {
  const classPath = pathRef.findParent((p) => p.isClassDeclaration() || p.isClassExpression());
  return classPath?.node?.id?.name || null;
};

// Static pub/sub graph: scan emit()/subscribe() call sites so emitters/listeners are
// documented WITHOUT executing the code (complements the observational runtime tracing).
// Covers direct `slice.events.*`, chained `slice.events.bind(this).*`, local variables
// (`const ev = slice.events.bind(this)`), and class fields (`this._ev = slice.events.bind(this)`).
// Returns { events: { name: { emitters:[], listeners:[] } }, dynamic: { emitters:[], listeners:[] } }.
const collectEventGraph = async ({ projectRoot, silent = false, warnings = null }) => {
  const srcDir = joinRoot(projectRoot, 'src');
  const files = await collectEventSourceFiles(srcDir);
  const events = {};
  const dynamic = { emitters: [], listeners: [] };

  const bucketFor = (eventName, kind) => {
    if (!events[eventName]) events[eventName] = { emitters: [], listeners: [] };
    return events[eventName][kind];
  };

  for (const file of files) {
    let source;
    try {
      source = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (
      !source.includes('.events.emit(') &&
      !source.includes('.events.subscribe(') &&
      !source.includes('.events.subscribeOnce(') &&
      !source.includes('.events.bind(')
    ) {
      continue; // cheap prefilter
    }

    const ast = parseModule(source, file, { silent, warnings, projectRoot });
    if (!ast) continue;

    const relFile = path.relative(projectRoot, file).replace(/\\/g, '/');

    // Pass 1: collect bindings initialized from `slice.events.bind(...)`.
    const boundVarBindings = new Set();
    const boundThisProps = new Set();
    traverse.default(ast, {
      VariableDeclarator(pathRef) {
        const { id, init } = pathRef.node;
        if (!isEventsBindCall(init) || id?.type !== 'Identifier') return;
        const binding = pathRef.scope.getBinding(id.name);
        if (binding) boundVarBindings.add(binding);
      },
      AssignmentExpression(pathRef) {
        const { left, right } = pathRef.node;
        if (!isEventsBindCall(right)) return;
        if (left?.type === 'Identifier') {
          const binding = pathRef.scope.getBinding(left.name);
          if (binding) boundVarBindings.add(binding);
        } else if (left?.type === 'MemberExpression' && left.object?.type === 'ThisExpression') {
          const propName = keyNameFromAst(left.property);
          if (propName) boundThisProps.add(`${enclosingClassName(pathRef) || ''}::${propName}`);
        }
      },
      ClassProperty(pathRef) {
        const { key, value } = pathRef.node;
        if (!isEventsBindCall(value)) return;
        const propName = keyNameFromAst(key);
        if (propName) boundThisProps.add(`${enclosingClassName(pathRef) || ''}::${propName}`);
      }
    });

    const resolveEventCallKind = (pathRef) => {
      const callee = pathRef.node.callee;
      if (!callee || callee.type !== 'MemberExpression') return null;
      const method = keyNameFromAst(callee.property);
      const kind =
        method === 'emit'
          ? 'emitters'
          : method === 'subscribe' || method === 'subscribeOnce'
            ? 'listeners'
            : null;
      if (!kind) return null;

      const obj = callee.object;
      // 1. Direct `<x>.events.<method>(...)`
      if (obj?.type === 'MemberExpression' && keyNameFromAst(obj.property) === 'events') {
        return kind;
      }
      // 2. Chained `slice.events.bind(this).<method>(...)`
      if (isEventsBindCall(obj)) {
        return kind;
      }
      // 3. Tracked local variable `ev.<method>(...)`
      if (obj?.type === 'Identifier') {
        const binding = pathRef.scope.getBinding(obj.name);
        if (binding && boundVarBindings.has(binding)) return kind;
      }
      // 4. Tracked instance property `this._ev.<method>(...)`
      if (obj?.type === 'MemberExpression' && obj.object?.type === 'ThisExpression') {
        const propName = keyNameFromAst(obj.property);
        if (propName && boundThisProps.has(`${enclosingClassName(pathRef) || ''}::${propName}`)) {
          return kind;
        }
      }
      return null;
    };

    // Pass 2: collect emit / subscribe / subscribeOnce call sites.
    traverse.default(ast, {
      CallExpression(pathRef) {
        const kind = resolveEventCallKind(pathRef);
        if (!kind) return;

        const site = {
          file: relFile,
          line: pathRef.node.loc?.start?.line || 0,
          component: enclosingClassName(pathRef),
          category: categoryForEventSource(relFile)
        };

        const nameArg = pathRef.node.arguments[0];
        if (nameArg && nameArg.type === 'StringLiteral') {
          bucketFor(nameArg.value, kind).push(site);
        } else {
          dynamic[kind].push(site); // computed event name — can't be resolved statically
        }
      }
    });
  }

  return { events, dynamic };
};

const sortKeys = (obj) => {
  return Object.keys(obj)
    .sort((a, b) => a.localeCompare(b))
    .reduce((acc, key) => {
      acc[key] = obj[key];
      return acc;
    }, {});
};

const parseComponentsRegistry = (content, filePath) => {
  const match = content.match(/const components = ({[\s\S]*?});/);
  if (!match) {
    throw new Error(`Invalid format in ${filePath}. Expected: const components = { ... };`);
  }
  try {
    return JSON.parse(match[1]);
  } catch (parseError) {
    throw new Error(`Failed to parse components registry in ${filePath}: ${parseError.message}`, { cause: parseError });
  }
};

// The prop metadata the type generator has to read from the AST. Static literals,
// local `const` bindings, and relative `export const` / `export default` imports
// are resolved automatically; anything genuinely dynamic (runtime calls, mutable
// `let`/`var`, external imports, cyclic refs) degrades to `any` and is flagged here.
const TYPE_METADATA_FIELDS = new Set(['type', 'allowedValues', 'schema', 'items']);


/**
 * Prop metadata written as an unresolvable dynamic expression.
 * Resolves literals, local `const` declarations, and relative imports first.
 * @param {string} source
 * @param {string|null} [filePath]
 * @param {Map<string, any>} [moduleCache]
 * @returns {{prop: string, field: string}[]}
 */
export const findComputedPropFields = (source, filePath = null, moduleCache = new Map()) => {
  let ast;
  try {
    ast = parse(source, { sourceType: 'module', plugins: ['classProperties'] });
  } catch {
    return []; // the syntax error is reported elsewhere
  }

  let propsNode = null;
  traverse.default(ast, {
    ClassProperty(pathRef) {
      const node = pathRef.node;
      if (!node.static || keyNameFromAst(node.key) !== 'props') return;
      if (node.value) {
        propsNode = node.value;
      }
    }
  });
  if (!propsNode) return [];

  const resolver = createStaticValueResolver(ast, filePath, moduleCache);
  const issues = [];

  const inspectResolvedConfig = (propPath, configObj) => {
    if (!isPlainObject(configObj)) {
      issues.push({ prop: propPath, field: 'metadata' });
      return;
    }
    const meta = resolver.getObjectMeta(configObj);
    const unresolvedKeys = meta?.unresolvedKeys || new Set();
    if (meta?.unresolvedSpread) {
      issues.push({ prop: propPath, field: 'metadata' });
    }

    for (const field of TYPE_METADATA_FIELDS) {
      if (unresolvedKeys.has(field)) {
        if (field === 'schema' || field === 'items') {
          const nested = configObj[field];
          if (isPlainObject(nested)) {
            if (field === 'items') {
              inspectResolvedConfig(`${propPath}.items`, nested);
            } else {
              for (const [k, v] of Object.entries(nested)) {
                inspectResolvedConfig(`${propPath}.${k}`, v);
              }
              const nestedMeta = resolver.getObjectMeta(nested);
              if (nestedMeta?.unresolvedKeys) {
                for (const k of nestedMeta.unresolvedKeys) {
                  if (!(k in nested)) {
                    issues.push({ prop: `${propPath}.${k}`, field: 'metadata' });
                  }
                }
              }
            }
          } else {
            issues.push({ prop: `${propPath}.${field}`, field: 'metadata' });
          }
        } else {
          issues.push({ prop: propPath, field });
        }
        continue;
      }

      if (!(field in configObj)) continue;
      const val = configObj[field];

      if (field === 'type') {
        if (!isValidStaticPropTypeValue(val)) {
          issues.push({ prop: propPath, field: 'type' });
        }
        continue;
      }

      if (field === 'allowedValues') {
        if (!Array.isArray(val)) {
          issues.push({ prop: propPath, field: 'allowedValues' });
        }
        continue;
      }

      if (field === 'items') {
        inspectResolvedConfig(`${propPath}.items`, val);
        continue;
      }

      if (field === 'schema') {
        if (!isPlainObject(val)) {
          issues.push({ prop: `${propPath}.schema`, field: 'metadata' });
          continue;
        }
        for (const [nestedName, nestedVal] of Object.entries(val)) {
          inspectResolvedConfig(`${propPath}.${nestedName}`, nestedVal);
        }
      }
    }
  };

  const inspectConfigNode = (propPath, rawConfigNode) => {
    const configNode = resolver.unwrapNode(rawConfigNode);
    if (configNode?.type !== 'ObjectExpression') {
      const resolved = resolver.resolveNode(rawConfigNode);
      if (isPlainObject(resolved.value)) {
        inspectResolvedConfig(propPath, resolved.value);
        return;
      }
      issues.push({ prop: propPath, field: 'metadata' });
      return;
    }

    for (const property of configNode.properties || []) {
      if (property.type === 'SpreadElement') {
        const spreadRes = resolver.resolveNode(property.argument);
        if (!isPlainObject(spreadRes.value)) {
          issues.push({ prop: propPath, field: 'metadata' });
        } else if (!spreadRes.resolved) {
          inspectResolvedConfig(propPath, spreadRes.value);
        }
        continue;
      }
      if (property.type !== 'ObjectProperty') continue;
      const field = property.computed
        ? (() => {
            const k = resolver.resolveNode(property.key);
            return k.resolved && (typeof k.value === 'string' || typeof k.value === 'number') ? String(k.value) : null;
          })()
        : keyNameFromAst(property.key);
      if (!field || !TYPE_METADATA_FIELDS.has(field)) continue;

      const value = property.value;

      if (field === 'type') {
        const res = resolver.resolveNode(value);
        if (!res.resolved || !isValidStaticPropTypeValue(res.value)) {
          issues.push({ prop: propPath, field });
        }
        continue;
      }

      if (field === 'allowedValues') {
        const res = resolver.resolveNode(value);
        if (!res.resolved || !Array.isArray(res.value)) {
          issues.push({ prop: propPath, field });
        }
        continue;
      }

      if (field === 'schema' || field === 'items') {
        const unwrapped = resolver.unwrapNode(value);
        if (unwrapped?.type === 'ObjectExpression') {
          if (field === 'items') {
            inspectConfigNode(`${propPath}.items`, unwrapped);
          } else {
            for (const nested of unwrapped.properties || []) {
              if (nested.type === 'SpreadElement') {
                const spreadRes = resolver.resolveNode(nested.argument);
                if (!isPlainObject(spreadRes.value)) {
                  issues.push({ prop: `${propPath}.schema`, field: 'metadata' });
                } else {
                  for (const [k, v] of Object.entries(spreadRes.value)) {
                    inspectResolvedConfig(`${propPath}.${k}`, v);
                  }
                }
                continue;
              }
              if (nested.type !== 'ObjectProperty') continue;
              const nestedKey = nested.computed
                ? (() => {
                    const k = resolver.resolveNode(nested.key);
                    return k.resolved ? String(k.value) : null;
                  })()
                : keyNameFromAst(nested.key);
              if (nestedKey) {
                inspectConfigNode(`${propPath}.${nestedKey}`, nested.value);
              }
            }
          }
          continue;
        }

        const res = resolver.resolveNode(value);
        if (!isPlainObject(res.value)) {
          issues.push({ prop: `${propPath}.${field}`, field: 'metadata' });
          continue;
        }
        if (field === 'items') {
          inspectResolvedConfig(`${propPath}.items`, res.value);
        } else {
          for (const [k, v] of Object.entries(res.value)) {
            inspectResolvedConfig(`${propPath}.${k}`, v);
          }
        }
      }
    }
  };

  const unwrappedProps = resolver.unwrapNode(propsNode);
  if (unwrappedProps?.type === 'ObjectExpression') {
    for (const property of unwrappedProps.properties || []) {
      if (property.type === 'SpreadElement') {
        const spreadRes = resolver.resolveNode(property.argument);
        if (!isPlainObject(spreadRes.value)) {
          issues.push({ prop: 'props', field: 'metadata' });
        } else {
          for (const [k, v] of Object.entries(spreadRes.value)) {
            inspectResolvedConfig(k, v);
          }
        }
        continue;
      }
      if (property.type !== 'ObjectProperty') continue;
      let propKey;
      if (property.computed) {
        const k = resolver.resolveNode(property.key);
        if (!k.resolved || (typeof k.value !== 'string' && typeof k.value !== 'number')) {
          issues.push({ prop: 'props', field: 'metadata' });
          continue;
        }
        propKey = String(k.value);
      } else {
        propKey = keyNameFromAst(property.key);
      }
      if (!propKey) continue;
      inspectConfigNode(propKey, property.value);
    }
    return issues;
  }

  // `static props = SHARED` (identifier, member access, imported const, etc.)
  const resolvedProps = resolver.resolveNode(propsNode);
  if (!isPlainObject(resolvedProps.value)) {
    issues.push({ prop: 'props', field: 'metadata' });
    return issues;
  }
  const rootMeta = resolver.getObjectMeta(resolvedProps.value);
  if (rootMeta?.unresolvedSpread) {
    issues.push({ prop: 'props', field: 'metadata' });
  }
  for (const [propName, propConfig] of Object.entries(resolvedProps.value)) {
    inspectResolvedConfig(propName, propConfig);
  }
  if (rootMeta?.unresolvedKeys) {
    for (const k of rootMeta.unresolvedKeys) {
      if (!(k in resolvedProps.value)) {
        issues.push({ prop: k, field: 'metadata' });
      }
    }
  }
  return issues;
};

const extractStaticPropsFromSource = (source, filePath = null, moduleCache = new Map(), options = {}) => {
  const { silent = false, warnings = null, projectRoot = null, includeDefault = false } = options || {};
  let ast;
  try {
    ast = parse(source, {
      sourceType: 'module',
      plugins: ['classProperties']
    });
  } catch (parseError) {
    const relFile = filePath && projectRoot ? toPosixRelative(projectRoot, filePath) : (filePath || null);
    const sourceDesc = relFile || 'unknown file';
    const loc = parseError.loc ? ` at line ${parseError.loc.line}, column ${parseError.loc.column}` : '';
    emitTypeWarning({
      warnings,
      silent,
      code: 'types.parse-error',
      file: relFile,
      line: parseError.loc?.line ?? null,
      message: `Parse error in ${sourceDesc}${loc}: ${parseError.message}`,
      fix: `Fix the syntax error in ${sourceDesc}${parseError.loc?.line ? `:${parseError.loc.line}` : ''} and re-run "slice types generate".`
    });
    return null;
  }

  let staticPropsNode = null;
  traverse.default(ast, {
    ClassProperty(pathRef) {
      const node = pathRef.node;
      if (!node.static || !node.key || keyNameFromAst(node.key) !== 'props') return;
      if (node.value) {
        staticPropsNode = node.value;
      }
    }
  });

  if (!staticPropsNode) return null;
  const resolver = createStaticValueResolver(ast, filePath, moduleCache);
  return extractStaticPropsFromObjectExpression(staticPropsNode, resolver, { includeDefault });
};

const typeFromProp = (propMeta) => {
  if (Array.isArray(propMeta.type)) {
    const allowedValues = Array.isArray(propMeta.allowedValues) ? propMeta.allowedValues : [];
    const parts = propMeta.type.map((memberType) => {
      const branchAllowed = allowedValues.filter((value) => typeof value === memberType);
      return typeFromProp({
        ...propMeta,
        type: memberType,
        allowedValues: branchAllowed.length > 0 ? branchAllowed : undefined
      });
    });
    return Array.from(new Set(parts)).join(' | ') || 'unknown';
  }

  if (propMeta.type === 'object' && propMeta.schema && typeof propMeta.schema === 'object') {
    const schemaEntries = Object.entries(sortKeys(propMeta.schema));
    const inner = schemaEntries
      .map(([name, meta]) => {
        const optionalMark = meta.required ? '' : '?';
        return `${name}${optionalMark}: ${typeFromProp(meta)};`;
      })
      .join(' ');
    return `{ ${inner} }`;
  }

  if (propMeta.type === 'array' && propMeta.items && typeof propMeta.items === 'object') {
    return `${typeFromProp(propMeta.items)}[]`;
  }

  const allowedValues = Array.isArray(propMeta.allowedValues) ? propMeta.allowedValues : [];

  if (allowedValues.length > 0 && propMeta.type === 'string' && allowedValues.every((value) => typeof value === 'string')) {
    return allowedValues.map((value) => `'${String(value).replace(/'/g, "\\'")}'`).join(' | ');
  }

  if (allowedValues.length > 0 && propMeta.type === 'number' && allowedValues.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    return allowedValues.join(' | ');
  }

  return TYPE_MAP[propMeta.type] || 'unknown';
};

/**
 * True when `name` can be written as a bare TypeScript property key or
 * identifier. Anything else has to be quoted (or escaped, for a type name).
 * @param {string} name
 * @returns {boolean}
 */
const isSafeTsIdentifier = (name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(name));

/**
 * Property key for a declaration line: bare when it can be, quoted otherwise.
 * `data-id` and `my-btn` are legal keys but only in quoted form; emitting them
 * bare produced a .d.ts that does not parse, which silently took out editor
 * tooling for the whole project (jsconfig includes the generated file).
 * @param {string} name
 * @returns {string}
 */
const tsPropertyKey = (name) => (isSafeTsIdentifier(name) ? String(name) : JSON.stringify(String(name)));

/**
 * Interface name for a component.
 *
 * A component's registered name need not be a valid identifier — `my-btn` used
 * to yield `export interface my-btnProps`, which is a syntax error. Characters
 * outside [A-Za-z0-9_$] are hex-escaped rather than dropped, so two distinct
 * component names can never collapse onto the same interface (the same reason
 * BundleGenerator.toSafeIdentifier escapes instead of replacing).
 *
 * @param {string} componentName
 * @returns {string}
 */
const interfaceNameFor = (componentName) => {
  const raw = String(componentName);
  if (isSafeTsIdentifier(raw)) return `${raw}Props`;
  const encoded = raw.replace(/[^A-Za-z0-9_$]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);
  // Prefixed so a name starting with a digit still yields a valid identifier.
  return `SliceComponent_${encoded}Props`;
};
const DYNAMIC_FALLBACK_PROP = '__dynamicPropsFallback';

const DEFAULT_EDITOR_COMPILER_OPTIONS = {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  target: 'ES2022',
  lib: ['ES2022', 'DOM', 'DOM.Iterable'],
  module: 'ESNext',
  moduleResolution: 'Bundler',
  strict: false,
  noImplicitAny: false,
  strictNullChecks: false,
  skipLibCheck: true
};

const DEFAULT_EDITOR_INCLUDE = [
  'src/Components/**/*.js',
  'src/App/**/*.js',
  'src/routes.js',
  'src/**/*.d.ts'
];
const DEFAULT_EDITOR_EXCLUDE = ['node_modules', 'dist', 'src/libs/**', 'tests/**', '**/*.spec.js'];
const NOISY_INCLUDE_PATTERNS = new Set(['src/**/*.js', 'api/**/*.js', 'tests/**/*.js']);

// Vendored static assets live under src/public/. Exclude them from type-check
// coverage (they aren't app source).
const readPublicFolderExcludes = async (projectRoot) => {
  if (await fs.pathExists(joinRoot(projectRoot, 'src', 'public'))) {
    return ['src/public/**'];
  }
  return [];
};

const collectJavaScriptFiles = async (dirPath) => {
  if (!(await fs.pathExists(dirPath))) return [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectJavaScriptFiles(fullPath);
      files.push(...nested);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.js')) {
      files.push(fullPath);
    }
  }

  return files;
};

const ensureNoCheckInPublicVendorFiles = async (projectRoot) => {
  const configPath = getConfigPath(import.meta.url, projectRoot);
  if (!(await fs.pathExists(configPath))) return { updatedFiles: 0, scannedFiles: 0 };

  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(configPath, 'utf8'));
  } catch {
    return { updatedFiles: 0, scannedFiles: 0 };
  }

  // Vendored JS under src/public/ gets // @ts-nocheck so it isn't type-checked.
  const candidateDirs = [];
  const publicDir = joinRoot(projectRoot, 'src', 'public');
  if (await fs.pathExists(publicDir)) candidateDirs.push(publicDir);

  const uniqueDirs = Array.from(new Set(candidateDirs));
  let scannedFiles = 0;
  let updatedFiles = 0;

  for (const dirPath of uniqueDirs) {
    const jsFiles = await collectJavaScriptFiles(dirPath);
    for (const filePath of jsFiles) {
      scannedFiles += 1;
      const raw = await fs.readFile(filePath, 'utf8');
      if (raw.startsWith('// @ts-nocheck')) {
        continue;
      }

      await fs.writeFile(filePath, `// @ts-nocheck\n${raw}`, 'utf8');
      updatedFiles += 1;
    }
  }

  return { updatedFiles, scannedFiles };
};

const generateEventRegistryLines = (eventRegistry) => {
  const events = sortKeys(eventRegistry || {});
  const names = Object.keys(events);
  if (names.length === 0) return [];

  const lines = [];
  lines.push('export interface SliceEventRegistry {');
  for (const name of names) {
    // JSON.stringify, not a hand-rolled quote: an event name containing a quote
    // would otherwise terminate the string early.
    lines.push(`  ${JSON.stringify(name)}: ${payloadToTs(events[name].payload)};`);
  }
  lines.push('}');
  lines.push('');
  lines.push('type SliceEventCatalog = Record<string, { description?: string; payload?: unknown }>;');
  lines.push('');
  // Single conditional-type signatures (not overload pairs): for a KNOWN event');
  lines.push('// name the payload is enforced; for any other (unknown / framework / dynamic');
  lines.push('// context:* events) it stays permissive. A plain string-fallback overload');
  lines.push('// would swallow wrong-payload calls and defeat the whole point.');
  lines.push('type SliceEventData<K extends string> = K extends keyof SliceEventRegistry ? SliceEventRegistry[K] : unknown;');
  lines.push('type SliceEventArgs<K extends string> = K extends keyof SliceEventRegistry');
  lines.push('  ? (SliceEventRegistry[K] extends void ? [] : [SliceEventRegistry[K]])');
  lines.push('  : unknown[];');
  lines.push('');
  lines.push('export interface SliceTypedEventBinding {');
  lines.push('  subscribe<K extends string>(eventName: K, callback: (data: SliceEventData<K>) => void): string | null;');
  lines.push('  subscribeOnce<K extends string>(eventName: K, callback: (data: SliceEventData<K>) => void): string | null;');
  lines.push('  emit<K extends string>(eventName: K, ...data: SliceEventArgs<K>): void;');
  lines.push('  register(namespace: string, catalog: SliceEventCatalog): unknown;');
  lines.push('  register(catalog: SliceEventCatalog): unknown;');
  lines.push('}');
  lines.push('');
  lines.push('export interface SliceTypedEventManager {');
  lines.push('  init(): boolean;');
  lines.push('  subscribe<K extends string>(eventName: K, callback: (data: SliceEventData<K>) => void, options?: { component?: HTMLElement }): string | null;');
  lines.push('  subscribeOnce<K extends string>(eventName: K, callback: (data: SliceEventData<K>) => void, options?: { component?: HTMLElement }): string | null;');
  lines.push('  unsubscribe(eventName: string, subscriptionId: string): boolean;');
  lines.push('  emit<K extends string>(eventName: K, ...data: SliceEventArgs<K>): void;');
  lines.push('  bind(component: HTMLElement): SliceTypedEventBinding | null;');
  lines.push('  cleanupComponent(sliceId: string): number;');
  lines.push('  hasSubscribers(eventName: string): boolean;');
  lines.push('  subscriberCount(eventName: string): number;');
  lines.push('  isDeclared(eventName: string): boolean;');
  lines.push('  namespaceOf(eventName: string): string | null;');
  lines.push('  register(namespace: string, catalog: SliceEventCatalog): SliceTypedEventManager;');
  lines.push('  register(catalog: SliceEventCatalog): SliceTypedEventManager;');
  lines.push('  clear(): void;');
  lines.push('}');
  lines.push('');
  return lines;
};

const generateDeclarationContent = (componentPropsMap, eventRegistry = {}) => {
  const componentsSorted = sortKeys(componentPropsMap);
  const hasEvents = Object.keys(eventRegistry || {}).length > 0;
  const lines = [];

  lines.push('/* Auto-generated by slice types generate. Do not edit manually. */');
  lines.push('');

  for (const [componentName, props] of Object.entries(componentsSorted)) {
    lines.push(`export interface ${interfaceNameFor(componentName)} {`);
    lines.push('  [key: string]: unknown;');
    const sortedProps = sortKeys(props);
    const isDynamicFallback = Object.keys(sortedProps).length === 1 && sortedProps[DYNAMIC_FALLBACK_PROP];
    if (!isDynamicFallback) {
      for (const [propName, propMeta] of Object.entries(sortedProps)) {
        const optionalMark = propMeta.required ? '' : '?';
        lines.push(`  ${tsPropertyKey(propName)}${optionalMark}: ${typeFromProp(propMeta)};`);
      }
    }
    lines.push('}');
    lines.push('');
  }

  lines.push('export interface SliceComponentPropsMap {');
  for (const componentName of Object.keys(componentsSorted)) {
    lines.push(`  ${tsPropertyKey(componentName)}: ${interfaceNameFor(componentName)};`);
  }
  lines.push('}');
  lines.push('');
  lines.push('export type SliceComponentName = keyof SliceComponentPropsMap;');
  lines.push('export type SliceDynamicElement = HTMLElement & Record<string, any>;');
  lines.push('');
  if (hasEvents) {
    lines.push(...generateEventRegistryLines(eventRegistry));
  }
  lines.push('declare global {');
  // When typed events exist we declare slice with an index-signature interface so
  // that explicit members (build, events) keep their precise type while dynamic
  // access (slice.anything) stays `any` — `& Record<string, any>` would otherwise
  // collapse slice.events to `any`.
  lines.push(`  const slice: SliceBuildApi${hasEvents ? '' : ' & Record<string, any>'};`);
  lines.push('');
  lines.push('  interface Event {');
  lines.push('    detail: any;');
  lines.push('    key: any;');
  lines.push('    request: any;');
  lines.push('    waitUntil: any;');
  lines.push('    respondWith: any;');
  lines.push('    target: any;');
  lines.push('    currentTarget: any;');
  lines.push('  }');
  lines.push('');
  lines.push('  interface Element {');
    lines.push('    querySelector<E extends Element = HTMLElement>(selectors: string): E | null;');
  lines.push('    querySelectorAll<E extends Element = HTMLElement>(selectors: string): NodeListOf<E>;');
  lines.push('  }');
  lines.push('  interface HTMLElement {');
  lines.push('    [key: string]: any;');
  lines.push('  }');
  lines.push('  interface EventTarget {');
  lines.push('    [key: string]: any;');
  lines.push('  }');
  lines.push('');
  lines.push('  interface SliceBuildApi {');
  if (hasEvents) {
    lines.push('    [key: string]: any;');
  }
  lines.push('    build<K extends SliceComponentName>(');
  lines.push('      name: K,');
  lines.push('      props?: SliceComponentPropsMap[K]');
  lines.push('    ): Promise<SliceDynamicElement | null>;');
  if (hasEvents) {
    lines.push('    events: SliceTypedEventManager;');
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push("declare module 'slicejs-web-framework' {");
  lines.push('  interface SliceApi {');
  lines.push('    build<K extends SliceComponentName>(');
  lines.push('      name: K,');
  lines.push('      props?: SliceComponentPropsMap[K]');
  lines.push('    ): Promise<SliceDynamicElement | null>;');
  lines.push('    getComponent<K extends SliceComponentName>(');
  lines.push('      componentSliceId: K | `${K}-${string}`');
  lines.push('    ): SliceDynamicElement | undefined;');
  lines.push('    getComponent<T extends SliceDynamicElement = SliceDynamicElement>(');
  lines.push('      componentSliceId: string');
  lines.push('    ): T | undefined;');
  if (hasEvents) {
    lines.push('    events: SliceTypedEventManager;');
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export {};');
  lines.push('');

  return lines.join('\n');
};

/**
 * Component folders that exist under a configured category but have no
 * `<Name>/<Name>.js`. The registry is generated from the folders, so these are
 * broken registrations even though nothing imports them yet.
 */
const findComponentFoldersWithoutFile = async ({ projectRoot, componentPaths }) => {
  const missing = [];

  for (const [category, entry] of Object.entries(componentPaths || {})) {
    if (!entry?.path) continue;
    const categoryDir = joinRoot(projectRoot, 'src', String(entry.path).replace(/^[/\\]+/, ''));

    let items;
    try {
      items = await fs.readdir(categoryDir, { withFileTypes: true });
    } catch {
      continue; // a missing category folder is a config problem, not this one
    }

    for (const item of items) {
      if (!item.isDirectory()) continue;
      const componentFile = path.join(categoryDir, item.name, `${item.name}.js`);
      if (!(await fs.pathExists(componentFile))) {
        missing.push({ category, component: item.name, file: componentFile });
      }
    }
  }

  return missing;
};

const readCategoryPathFromConfig = async (configPath, category) => {
  const raw = await fs.readFile(configPath, 'utf8');
  const config = JSON.parse(raw);
  const categoryEntry = config?.paths?.components?.[category];
  if (!categoryEntry || !categoryEntry.path) {
    return null;
  }
  return categoryEntry.path.replace(/^[/\\]+/, '');
};

const loadComponentStaticProps = async ({ projectRoot, registryMap, silent = false, warnings = null }) => {
  const configPath = getConfigPath(import.meta.url, projectRoot);
  const categoryPathCache = new Map();
  const moduleCache = new Map();
  const componentPropsMap = {};
  let skippedCount = 0;
  let processedCount = 0;

  for (const [componentName, category] of Object.entries(sortKeys(registryMap))) {
    if (!categoryPathCache.has(category)) {
      const categoryPath = await readCategoryPathFromConfig(configPath, category);
      categoryPathCache.set(category, categoryPath);
    }

    const categoryPath = categoryPathCache.get(category);
    if (!categoryPath) {
      skippedCount++;
      continue;
    }

    const componentFile = joinRoot(projectRoot, 'src', categoryPath, componentName, `${componentName}.js`);
    if (!(await fs.pathExists(componentFile))) {
      skippedCount++;
      continue;
    }

    const relComponentFile = toPosixRelative(projectRoot, componentFile);
    let source;
    try {
      source = await fs.readFile(componentFile, 'utf8');
    } catch (readError) {
      emitTypeWarning({
        warnings,
        silent,
        code: 'types.component-unreadable',
        file: relComponentFile,
        component: componentName,
        message: `Cannot read ${relComponentFile}: ${readError.message}`,
        fix: `Ensure ${relComponentFile} is readable and re-run "slice types generate".`
      });
      skippedCount++;
      continue;
    }

    const props = extractStaticPropsFromSource(source, componentFile, moduleCache, { silent, warnings, projectRoot });
    if (props) {
      componentPropsMap[componentName] = props;
      processedCount++;
    } else {
      componentPropsMap[componentName] = { [DYNAMIC_FALLBACK_PROP]: { type: 'any', required: false } };
    }

    // Anything genuinely dynamic/unresolvable in the metadata is flagged instead
    // of silently emitting `any`.
    for (const issue of findComputedPropFields(source, componentFile, moduleCache)) {
      const field = issue.field === 'metadata' ? 'definition' : issue.field;
      emitTypeWarning({
        warnings,
        silent,
        code: 'prop.computed-metadata',
        file: relComponentFile,
        component: componentName,
        prop: issue.prop,
        message: `${componentName}.${issue.prop}: ${field} is computed dynamically and cannot be resolved statically — the generated type falls back to any`,
        fix: `Define ${field} on \`static props.${issue.prop}\` in ${relComponentFile} as a static literal or top-level const.`
      });
    }
  }

  if (skippedCount > 0 && !silent) {
    Print.info(`Skipped ${skippedCount} component(s) with missing or unreadable files`);
  }

  return componentPropsMap;
};

const PROP_VALID_TYPES = new Set(['string', 'number', 'boolean', 'object', 'array', 'function', 'any']);
// Build directives, stripped from props before setters run. Declaring one as a
// prop is a silent no-op: the value never reaches the component. Found by the
// Conclave lint audit (0 uses in 338 components, so it guards future mistakes).
const RESERVED_PROP_NAMES = new Set(['id', 'sliceId', 'singleton']);

/**
 * Validates every registered component's static props. Shared by `slice doctor`
 * and `slice build`.
 *
 * Returns issues split by severity:
 *   - errors:   the definition is wrong and will misbehave at runtime
 *               (unknown type, schema/items/allowedValues type mismatch).
 *   - warnings: style / best-practice (type "any", required-without-default).
 *
 * @param {{ projectRoot: string }} options
 * @returns {Promise<{ errors: Array, warnings: Array, checkedCount: number }>}
 */
/**
 * Walks every component registered in components.js.
 *
 * Note this covers MORE than the bundler does: the bundler only ever sees
 * components reachable from a route, so a registered-but-unused component with a
 * syntax error, a missing default export or a broken import was never checked
 * anywhere — it failed the first time somebody navigated to it.
 *
 * @returns {Promise<{errors: object[], warnings: object[], sourceErrors: object[], checkedCount: number}>}
 */
const validateComponentProps = async ({ projectRoot, includeCss = true }) => {
  const errors = [];
  const warnings = [];
  // Problems with the file itself rather than with a prop definition. Kept
  // separate because they are reported differently (they carry a file and a
  // position, not a prop name).
  const sourceErrors = [];
  // Reported but not blocking — see findUnknownComponentBuilds below.
  const sourceWarnings = [];
  // Per-component AST audit metadata used by ProjectValidation for cross-file checks (e.g. routes missing update()).
  const componentAudits = new Map();
  let checkedCount = 0;

  const registryPath = getComponentsJsPath(import.meta.url, projectRoot);
  let registryContent;
  try {
    registryContent = await fs.readFile(registryPath, 'utf8');
  } catch {
    return { errors, warnings, sourceErrors, sourceWarnings, checkedCount, registeredCount: 0, componentAudits }; // no registry → nothing to validate
  }

  const registryMap = parseComponentsRegistry(registryContent, registryPath);
  const registeredNames = new Set(Object.keys(registryMap));
  const registeredCount = registeredNames.size;
  const configPath = getConfigPath(import.meta.url, projectRoot);

  // One read for the whole pass: the prop loop needs a category path and the
  // folder scan below needs every category. Config problems themselves are
  // reported by the doctor's Configuration row, not here.
  let componentPaths = null;
  try {
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    componentPaths = config?.paths?.components || null;
  } catch { /* reported elsewhere */ }

  const categoryPath = (category) => {
    const entry = componentPaths?.[category];
    return entry?.path ? String(entry.path).replace(/^[/\\]+/, '') : null;
  };

  // A configured category whose folder is missing. Reported once per category
  // (per-component errors would bury the cause), and only when something is
  // registered under it: an empty category in sliceConfig is harmless, but a
  // registered component in a missing folder can never load.
  const registeredByCategory = new Map();
  for (const category of Object.values(registryMap)) {
    registeredByCategory.set(category, (registeredByCategory.get(category) || 0) + 1);
  }

  const missingCategories = new Map();
  for (const [category, entry] of Object.entries(componentPaths || {})) {
    if (!entry?.path) continue;
    if (!registeredByCategory.has(category)) continue;
    const dir = joinRoot(projectRoot, 'src', String(entry.path).replace(/^[/\\]+/, ''));
    if (!(await fs.pathExists(dir))) {
      missingCategories.set(category, dir);
      sourceErrors.push({
        code: 'component.missing-category-dir',
        component: `paths.components.${category}`,
        file: 'src/sliceConfig.json',
        line: null,
        message: `${path.relative(projectRoot, dir)} does not exist. ${registeredByCategory.get(category)} component(s) are registered under "${category}" and cannot resolve until it is created.`,
        fix: `Create directory "${toPosixRelative(projectRoot, dir)}" or update paths.components.${category} in src/sliceConfig.json.`
      });
    }
  }

  const REGISTRY_CATEGORIES = new Set(['Visual', 'Service']);
  const moduleCache = new Map();

  for (const [componentName, category] of Object.entries(registryMap)) {
    const categoryPathValue = categoryPath(category);
    if (!categoryPathValue) {
      // Registered under a category the config does not know: the path cannot be
      // built, so slice.build(name) can never resolve it.
      sourceErrors.push({
        code: 'component.unknown-category',
        component: componentName,
        file: 'src/Components/components.js',
        line: null,
        message: `is registered under category "${category}", which has no path in sliceConfig.paths.components. slice.build("${componentName}") cannot resolve it.`,
        fix: `Add "${category}" under paths.components in src/sliceConfig.json or move "${componentName}" to a configured category and run "slice component list".`
      });
      continue;
    }
    if (missingCategories.has(category)) continue; // one warning for the whole folder

    const componentFile = joinRoot(projectRoot, 'src', categoryPathValue, componentName, `${componentName}.js`);
    const relComponentFile = toPosixRelative(projectRoot, componentFile);
    if (!(await fs.pathExists(componentFile))) {
      // Registered but not on disk: the router and slice.build() resolve the
      // same path, so the name can never load. It used to be skipped silently.
      sourceErrors.push({
        code: 'component.missing-file',
        component: componentName,
        file: 'src/Components/components.js',
        line: null,
        message: `registered in components.js but ${path.relative(projectRoot, componentFile)} does not exist. slice.build("${componentName}") cannot load it.`,
        fix: `Create "${relComponentFile}" or regenerate src/Components/components.js by running "slice component list".`
      });
      continue;
    }

    let source;
    try { source = await fs.readFile(componentFile, 'utf8'); } catch { continue; }

    const syntax = describeSyntaxError(source, componentFile);
    if (!syntax.ok) {
      sourceErrors.push({
        code: 'component.syntax-error',
        component: componentName,
        file: relComponentFile,
        line: syntax.line ?? null,
        message: `Syntax error at ${syntax.message}`,
        fix: `Fix the JavaScript syntax error in ${relComponentFile}${syntax.line ? `:${syntax.line}` : ''}.`
      });
      continue; // nothing further can be said about a file that does not parse
    }

    if (hasDefaultExport(source) === false) {
      sourceErrors.push({
        code: 'component.missing-default-export',
        component: componentName,
        file: relComponentFile,
        line: 1,
        message: `${componentFile}: no default export, but it is registered as a component. `
          + `Slice loads components with \`const { default: myClass } = await import(...)\`, so `
          + `slice.build('${componentName}') can never resolve. Add a default export, or — if this `
          + 'is a plain module of constants/helpers — move it out of the components tree so it '
          + 'stops being auto-registered.',
        fix: `Add \`export default class ${componentName} ...\` in ${relComponentFile}, or move non-component modules to src/lib/.`
      });
    }

    const unresolved = findUnresolvedRelativeImports(source, path.dirname(componentFile));
    if (unresolved.length > 0) {
      sourceErrors.push({
        code: 'component.unresolved-import',
        component: componentName,
        file: relComponentFile,
        line: 1,
        message: `${componentFile}: cannot resolve ${unresolved.map((s2) => `"${s2}"`).join(', ')}. `
          + 'An unresolved relative import silently becomes `undefined` at runtime.',
        fix: `Fix or create the missing relative import(s) (${unresolved.join(', ')}) referenced from ${relComponentFile}.`
      });
    }

    const unknownBuilds = findUnknownComponentBuilds(source, registeredNames);
    if (unknownBuilds.length > 0) {
      sourceWarnings.push({
        code: 'component.unregistered-build',
        component: componentName,
        file: relComponentFile,
        line: null,
        message: `builds ${unknownBuilds.map((n) => `"${n}"`).join(', ')}, not registered in `
          + 'components.js. If that is a typo it will silently render nothing; if the component '
          + 'is optional, ignore this.',
        fix: `Install missing registry component(s) via "slice get ${unknownBuilds[0]}", create them with "slice component create", or run "slice component list".`
      });
    }

    // Lifecycle, security & DOM-clear safety conventions statically visible via AST.
    const isRegistryCategory = REGISTRY_CATEGORIES.has(category);
    const htmlFile = path.join(path.dirname(componentFile), `${componentName}.html`);
    const relHtmlFile = toPosixRelative(projectRoot, htmlFile);
    const hasHtmlTemplate = await fs.pathExists(htmlFile);
    const htmlSource = hasHtmlTemplate ? await fs.readFile(htmlFile, 'utf8') : '';

    const lifecycle = auditComponentDetails(source, {
      file: relComponentFile,
      hasHtmlTemplate,
      isRegistryComponent: isRegistryCategory
    });
    componentAudits.set(componentName, {
      category,
      file: relComponentFile,
      line: lifecycle.classLine,
      extendsHTMLElement: lifecycle.extendsHTMLElement,
      hasUpdate: lifecycle.hasUpdate,
      isShell: lifecycle.isShell,
      hasDynamicWork: lifecycle.hasDynamicWork
    });

    for (const extra of lifecycle.extraFindings || []) {
      warnings.push({
        code: extra.code,
        component: componentName,
        file: extra.file || relComponentFile,
        line: extra.line ?? null,
        message: extra.message,
        fix: extra.fix
      });
    }

    if (lifecycle.asyncBeforeDestroy) {
      warnings.push({
        code: 'component.async-before-destroy',
        component: componentName,
        file: relComponentFile,
        line: lifecycle.asyncBeforeDestroyLine,
        message: 'beforeDestroy is async: the framework does not await it, so the cleanup runs after the component is removed. Keep it synchronous, or fire-and-forget the promise.',
        fix: `Remove \`async\` from \`beforeDestroy()\` in ${relComponentFile}${lifecycle.asyncBeforeDestroyLine ? `:${lifecycle.asyncBeforeDestroyLine}` : ''} and keep cleanup synchronous.`
      });
    }
    if (lifecycle.deadTeardown) {
      warnings.push({
        code: 'component.dead-teardown',
        component: componentName,
        file: relComponentFile,
        line: lifecycle.deadTeardownLine,
        message: `${lifecycle.deadTeardown}() is never called: the framework only invokes beforeDestroy(). Move the cleanup there.`,
        fix: `Rename \`${lifecycle.deadTeardown}()\` to \`beforeDestroy()\` in ${relComponentFile}${lifecycle.deadTeardownLine ? `:${lifecycle.deadTeardownLine}` : ''}.`
      });
    }
    if (lifecycle.globalListener) {
      const firstLine = lifecycle.globalListenerLines[0] ?? null;
      warnings.push({
        code: 'component.global-listener-leak',
        component: componentName,
        file: relComponentFile,
        line: firstLine,
        message: `${lifecycle.globalListener} global listener(s) added on window/document with no removeEventListener in this file: they outlive the component. Remove them in beforeDestroy() (or pass { once: true } / { signal }).`,
        fix: `Store the handler reference and call \`removeEventListener\` in \`beforeDestroy()\` (or pass an \`AbortController\` \`{ signal }\`) in ${relComponentFile}${firstLine ? `:${firstLine}` : ''}.`
      });
    }
    if (!REGISTRY_CATEGORIES.has(category) && lifecycle.unsafeInnerHtmlClears.length > 0) {
      for (const clear of lifecycle.unsafeInnerHtmlClears) {
        warnings.push({
          code: 'component.unsafe-innerhtml-clear',
          component: componentName,
          file: relComponentFile,
          line: clear.line,
          message: `clears \`${clear.target}.innerHTML = ""\` in a component that builds Slice children without calling destroyByContainer(${clear.target}) first: child components leak in activeComponents.`,
          fix: `Call \`slice.controller.destroyByContainer(${clear.target})\` before clearing \`${clear.target}\` (or use atomic build-then-swap with \`replaceChildren()\`) at ${relComponentFile}:${clear.line}.`
        });
      }
    }

    // Component CSS is loaded globally: a selector that does not start with the
    // component's tag leaks into every page. Advisory - most are harmless class
    // names, and portaled widgets opt out with the slice:unscoped marker.
    const componentTag = componentTagFromSource(source);
    const cssFile = path.join(path.dirname(componentFile), `${componentName}.css`);
    const relCssFile = toPosixRelative(projectRoot, cssFile);
    if (includeCss && await fs.pathExists(cssFile)) {
      const cssSource = await fs.readFile(cssFile, 'utf8');
      if (componentTag) {
        const unscoped = findUnscopedSelectors(cssSource, componentTag);
        if (unscoped.length > 0) {
          warnings.push({
            code: 'component.css-unscoped',
            component: componentName,
            file: relCssFile,
            line: 1,
            message: `${unscoped.length} CSS selector(s) are not scoped under <${componentTag}>: ${unscoped.slice(0, 2).join(', ')}${unscoped.length > 2 ? ', ...' : ''}. Component CSS is global: prefix them with the tag or :host.`,
            fix: `Prefix selectors in ${relCssFile} with \`${componentTag}\` (or add \`/* slice:unscoped */\` if global styling is intentional).`
          });
        }
      }

      const hiddenIssues = checkHiddenOverriddenByDisplay({
        jsSource: source,
        cssSource,
        htmlSource,
        componentTag,
        cssFile: relCssFile,
        isRegistryComponent: isRegistryCategory
      });
      for (const issue of hiddenIssues) {
        warnings.push({
          ...issue,
          component: componentName
        });
      }
    }

    if (hasHtmlTemplate) {
      const hasRoutesFile = await fs.pathExists(path.join(projectRoot, 'src', 'routes.js'));
      const linkIssues = checkNativeInternalLinks({
        htmlSource,
        jsSource: source,
        htmlFile: relHtmlFile,
        hasRoutesFile,
        isRegistryComponent: isRegistryCategory
      });
      for (const issue of linkIssues) {
        warnings.push({
          ...issue,
          component: componentName
        });
      }
    }
    const props = extractStaticPropsFromSource(source, componentFile, moduleCache);
    const computedFields = findComputedPropFields(source, componentFile, moduleCache);
    if (!props && computedFields.length === 0) continue;
    if (props) checkedCount++;

    for (const issue of computedFields) {
      const field = issue.field === 'metadata' ? 'definition' : issue.field;
      warnings.push({
        code: 'prop.computed-metadata',
        component: componentName,
        prop: issue.prop,
        file: relComponentFile,
        line: null,
        message: `${field} is computed dynamically and cannot be resolved statically. slice types generate cannot infer it, so the prop degrades to any. Use a literal, top-level const, or relative const export.`,
        fix: `Replace the dynamic expression on \`static props.${issue.prop}\` in ${relComponentFile} with a literal, top-level \`const\`, or relative \`export const\` so \`slice types generate\` emits concrete types.`
      });
    }

    if (!props) continue;

    for (const [prop, meta] of Object.entries(props)) {
      const err = (code, message, fix) => errors.push({ code, component: componentName, prop, file: relComponentFile, line: null, message, fix });
      const warn = (code, message, fix) => warnings.push({ code, component: componentName, prop, file: relComponentFile, line: null, message, fix });

      if (RESERVED_PROP_NAMES.has(prop)) {
        err(
          'prop.reserved-directive',
          `is a reserved build directive and is stripped before setters run. Pass it to slice.build("${componentName}", { ${prop}: ... }) instead of declaring it as a prop.`,
          `Remove "${prop}" from \`static props\` in ${relComponentFile}; pass it directly to \`slice.build("${componentName}", { ${prop}: ... })\`.`
        );
      }
      const propTypes = Array.isArray(meta.type) ? meta.type : [meta.type];
      const invalidTypes = propTypes.filter((t) => !PROP_VALID_TYPES.has(t));
      if (invalidTypes.length > 0) {
        err(
          'prop.invalid-type',
          `unknown type "${invalidTypes.join(', ')}"`,
          `Change \`static props.${prop}.type\` in ${relComponentFile} to one of: ${Array.from(PROP_VALID_TYPES).join(', ')}.`
        );
      }
      if (meta.schema && !propTypes.includes('object')) {
        err(
          'prop.schema-type-mismatch',
          `has "schema" but type is "${propTypes.join(' | ')}" (should be "object")`,
          `Set \`static props.${prop}.type = 'object'\` (or remove \`schema\`) in ${relComponentFile}.`
        );
      }
      if (meta.items && !propTypes.includes('array')) {
        err(
          'prop.items-type-mismatch',
          `has "items" but type is "${propTypes.join(' | ')}" (should be "array")`,
          `Set \`static props.${prop}.type = 'array'\` (or remove \`items\`) in ${relComponentFile}.`
        );
      }
      if (Array.isArray(meta.allowedValues) && meta.allowedValues.length > 0 && !propTypes.includes('any')) {
        if (meta.allowedValues.some((v) => !propTypes.includes(typeof v))) {
          err(
            'prop.allowed-values-mismatch',
            `allowedValues type mismatch (expected all ${propTypes.join(' | ')})`,
            `Ensure every item in \`static props.${prop}.allowedValues\` matches ${propTypes.join(' | ')} in ${relComponentFile}.`
          );
        }
      }

      const typeIsComputed = computedFields.some((issue) => issue.prop === prop && issue.field === 'type');
      if (propTypes.includes('any') && !typeIsComputed) {
        warn(
          'prop.type-any',
          'uses type "any" — specify a concrete type',
          `Replace \`type: 'any'\` on \`static props.${prop}\` in ${relComponentFile} with a concrete type.`
        );
      }
      if (meta.required && !(propTypes.length === 1 && propTypes[0] === 'boolean')) {
        warn(
          'prop.required-no-default',
          'is required but has no default value',
          `Add a safe \`default\` value (or remove \`required: true\`) on \`static props.${prop}\` in ${relComponentFile}.`
        );
      }
    }
  }

  for (const finding of await findComponentFoldersWithoutFile({ projectRoot, componentPaths })) {
    const relMissing = toPosixRelative(projectRoot, finding.file);
    sourceWarnings.push({
      code: 'component.folder-missing-js',
      component: finding.component,
      kind: 'missing-file',
      file: relMissing,
      line: null,
      message: `${path.relative(projectRoot, finding.file)}: folder has no ${finding.component}.js. components.js is generated by scanning folders, so this registers a component that cannot resolve. Add the file or remove the folder.`,
      fix: `Add "${relMissing}" or remove/move the empty folder out of src/Components/.`
    });
  }

  return { errors, warnings, sourceErrors, sourceWarnings, checkedCount, registeredCount, componentAudits };
};

const RUNTIME_MODULE_SHIM = `/* Auto-generated by slice types generate. Do not edit manually. */
// The app entry imports the runtime by its browser-absolute URL; the app server
// serves it. TypeScript cannot match a leading-slash specifier with an exact
// ambient declaration (it rejects the name as relative), so the wildcard is the
// form that resolves it without following the framework's untyped JS source.
declare module '*/Slice/Slice.js' {
  const Slice: any;
  export default Slice;
}
`;

const generateTypesFile = async ({ projectRoot, outputPath, silent = false, warnings = null }) => {
  const collectedWarnings = Array.isArray(warnings) ? warnings : [];
  const registryPath = getComponentsJsPath(import.meta.url, projectRoot);
  let registryContent;
  try {
    registryContent = await fs.readFile(registryPath, 'utf8');
  } catch (readError) {
    throw new Error(`Cannot read components registry at ${registryPath}: ${readError.message}`, { cause: readError });
  }
  const registryMap = parseComponentsRegistry(registryContent, registryPath);

  const componentPropsMap = await loadComponentStaticProps({
    projectRoot,
    registryMap,
    silent,
    warnings: collectedWarnings
  });
  const eventRegistry = await collectEventRegistry({
    projectRoot,
    silent,
    warnings: collectedWarnings
  });

  const declaration = generateDeclarationContent(componentPropsMap, eventRegistry);
  await fs.ensureDir(path.dirname(outputPath));
  await fs.writeFile(outputPath, declaration, 'utf8');

  // `src/App/index.js` is now in the type-check include, and it starts with
  // `import Slice from '/Slice/Slice.js'`. Without this declaration every
  // project fails on that import before anything else is checked.
  const runtimeShimPath = path.join(path.dirname(outputPath), 'slice-runtime.generated.d.ts');
  await fs.writeFile(runtimeShimPath, RUNTIME_MODULE_SHIM, 'utf8');

  // Static pub/sub graph manifest (documentation): emitters/listeners by call site.
  const eventGraph = await collectEventGraph({
    projectRoot,
    silent,
    warnings: collectedWarnings
  });
  const manifest = buildEventManifest(eventRegistry, eventGraph);
  const manifestPath = path.join(path.dirname(outputPath), 'slice-events.generated.js');
  await fs.writeFile(manifestPath, generateEventManifestContent(manifest), 'utf8');

  const siteCount = Object.values(eventGraph.events).reduce(
    (sum, e) => sum + e.emitters.length + e.listeners.length,
    0
  );

  return {
    outputPath,
    manifestPath,
    runtimeShimPath,
    componentsProcessed: Object.keys(componentPropsMap).length,
    eventsProcessed: Object.keys(eventRegistry).length,
    graphSites: siteCount,
    warnings: collectedWarnings
  };
};

// Merge the declared registry (payloads) with the static graph (call sites) into one manifest.
const buildEventManifest = (registry, graph) => {
  const names = new Set([...Object.keys(registry), ...Object.keys(graph.events)]);
  const events = {};
  for (const name of Array.from(names).sort((a, b) => a.localeCompare(b))) {
    events[name] = {
      payload: registry[name]?.payload ?? null,
      emitters: graph.events[name]?.emitters || [],
      listeners: graph.events[name]?.listeners || []
    };
  }
  return { events, dynamic: graph.dynamic };
};

const generateEventManifestContent = (manifest) => {
  return `/* Auto-generated by slice types generate. Do not edit manually. */\nexport default ${JSON.stringify(manifest, null, 2)};\n`;
};

const toPosixRelative = (projectRoot, targetPath) => {
  const relative = path.relative(projectRoot, targetPath).replace(/\\/g, '/');
  return relative;
};

const ensureEditorConfigForTypes = async ({ projectRoot, outputPath }) => {
  try {
    const tsconfigPath = joinRoot(projectRoot, 'tsconfig.json');
    if (await fs.pathExists(tsconfigPath)) {
      return { mode: 'tsconfig_exists', filePath: tsconfigPath, includeAdded: false };
    }

    const jsconfigPath = joinRoot(projectRoot, 'jsconfig.json');
    const declarationGlob = (() => {
      const relative = toPosixRelative(projectRoot, outputPath);
      if (!relative) return 'src/**/*.d.ts';
      const idx = relative.lastIndexOf('/');
      if (idx === -1) return relative;
      const dir = relative.slice(0, idx);
      return `${dir}/**/*.d.ts`;
    })();

    const writeDefaultJsconfig = async () => {
      // Include the public/ excludes up front so a freshly written jsconfig is
      // already in its desired state (the next run reports it as unchanged).
      const publicExcludes = await readPublicFolderExcludes(projectRoot);
      const jsconfig = {
        compilerOptions: { ...DEFAULT_EDITOR_COMPILER_OPTIONS },
        include: [...DEFAULT_EDITOR_INCLUDE, declarationGlob],
        exclude: Array.from(new Set([...DEFAULT_EDITOR_EXCLUDE, ...publicExcludes]))
      };
      await fs.writeFile(jsconfigPath, `${JSON.stringify(jsconfig, null, 2)}\n`, 'utf8');
    };

    if (!(await fs.pathExists(jsconfigPath))) {
      await writeDefaultJsconfig();
      return { mode: 'created_jsconfig', filePath: jsconfigPath, includeAdded: true };
    }

    let jsconfigRaw;
    try {
      jsconfigRaw = await fs.readFile(jsconfigPath, 'utf8');
    } catch {
      // Don't fail — fall back to writing the default options.
      await writeDefaultJsconfig();
      return { mode: 'reset_jsconfig', reason: 'unreadable', filePath: jsconfigPath, includeAdded: true };
    }

    let parsed;
    try {
      parsed = JSON.parse(jsconfigRaw);
    } catch {
      // The jsconfig was edited into invalid JSON (a typo, comments, trailing commas...).
      // Don't fail — just write the default options so editor IntelliSense keeps working.
      await writeDefaultJsconfig();
      return { mode: 'reset_jsconfig', reason: 'invalid_json', filePath: jsconfigPath, includeAdded: true };
    }

    const include = Array.isArray(parsed.include) ? parsed.include : [];
    const needsInclude = !include.includes(declarationGlob);
    const hasAllDefaultInclude = DEFAULT_EDITOR_INCLUDE.every((entry) => include.includes(entry));
    const hasNoisyInclude = include.some((entry) => NOISY_INCLUDE_PATTERNS.has(entry));
    const exclude = Array.isArray(parsed.exclude) ? parsed.exclude : [];
    const publicFolderExcludes = await readPublicFolderExcludes(projectRoot);
    const desiredExcludes = Array.from(new Set([...DEFAULT_EDITOR_EXCLUDE, ...publicFolderExcludes]));
    const hasAllDefaultExclude = desiredExcludes.every((entry) => exclude.includes(entry));

    const compilerOptions = parsed && typeof parsed.compilerOptions === 'object' && parsed.compilerOptions !== null
      ? { ...parsed.compilerOptions }
      : {};

    let compilerOptionsChanged = false;

    // Our old default made tsc check inside node_modules; drop it when it is
    // still the generated value, so typecheck stays fast.
    if (compilerOptions.maxNodeModuleJsDepth === 2) {
      delete compilerOptions.maxNodeModuleJsDepth;
      compilerOptionsChanged = true;
    }
    for (const [key, value] of Object.entries(DEFAULT_EDITOR_COMPILER_OPTIONS)) {
      if (compilerOptions[key] === undefined) {
        compilerOptions[key] = value;
        compilerOptionsChanged = true;
      }
    }

    if (!needsInclude && !compilerOptionsChanged && hasAllDefaultInclude && hasAllDefaultExclude && !hasNoisyInclude) {
      return { mode: 'jsconfig_already_has_include', filePath: jsconfigPath, includeAdded: false };
    }

    parsed.compilerOptions = compilerOptions;
    parsed.include = needsInclude ? [...include, declarationGlob] : include;
    const includeSet = new Set(
      (Array.isArray(parsed.include) ? parsed.include : []).filter((entry) => !NOISY_INCLUDE_PATTERNS.has(entry))
    );
    DEFAULT_EDITOR_INCLUDE.forEach((entry) => includeSet.add(entry));
    parsed.include = Array.from(includeSet);

    const excludeSet = new Set(Array.isArray(parsed.exclude) ? parsed.exclude : []);
    desiredExcludes.forEach((entry) => excludeSet.add(entry));
    parsed.exclude = Array.from(excludeSet);
    await fs.writeFile(jsconfigPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    return { mode: 'updated_jsconfig', filePath: jsconfigPath, includeAdded: needsInclude };
  } catch (error) {
    return {
      mode: 'editor_config_error',
      filePath: projectRoot,
      includeAdded: false,
      errorMessage: error?.message || 'Unknown editor config setup error'
    };
  }
};

const runGenerateTypes = async ({ projectRoot, outputPath, json = false, silent = false }) => {
  const asJson = Boolean(json);
  const quiet = asJson || Boolean(silent);
  const warnings = [];
  let result;
  try {
    result = await generateTypesFile({ projectRoot, outputPath, silent: quiet, warnings });
  } catch (error) {
    if (asJson) {
      reportAgenticError({
        command: 'slice types generate',
        code: 'types.generate-failed',
        file: 'src/Components/components.js',
        message: error?.message || String(error),
        fix: 'Ensure src/Components/components.js and src/sliceConfig.json exist (run "slice component list"), then re-run "slice types generate".',
        json: true
      });
      return false;
    }
    throw error;
  }

  const editorConfig = await ensureEditorConfigForTypes({ projectRoot, outputPath });
  const publicVendorSuppression = await ensureNoCheckInPublicVendorFiles(projectRoot);

  if (editorConfig.mode === 'reset_jsconfig') {
    const why = editorConfig.reason === 'invalid_json' ? 'contained invalid JSON' : 'could not be read';
    warnings.push({
      severity: 'warning',
      code: 'types.jsconfig-reset',
      file: 'jsconfig.json',
      line: null,
      component: null,
      prop: null,
      message: `jsconfig.json ${why}; wrote the default options so editor IntelliSense keeps working.`,
      fix: 'Review jsconfig.json if you had custom settings there.'
    });
  } else if (editorConfig.mode === 'editor_config_error') {
    warnings.push({
      severity: 'warning',
      code: 'types.editor-config-error',
      file: 'jsconfig.json',
      line: null,
      component: null,
      prop: null,
      message: `Unexpected editor config setup error: ${editorConfig.errorMessage}`,
      fix: 'Check file permissions on jsconfig.json and re-run "slice types generate".'
    });
  }

  if (asJson) {
    reportCommandGate({
      ok: true,
      command: 'slice types generate',
      findings: warnings,
      data: {
        outputPath: toPosixRelative(projectRoot, result.outputPath),
        runtimeShimPath: toPosixRelative(projectRoot, result.runtimeShimPath),
        manifestPath: result.manifestPath ? toPosixRelative(projectRoot, result.manifestPath) : null,
        componentsProcessed: result.componentsProcessed,
        eventsProcessed: result.eventsProcessed,
        graphSites: result.graphSites,
        editorConfig: {
          mode: editorConfig.mode,
          includeAdded: Boolean(editorConfig.includeAdded)
        },
        publicVendorUpdated: publicVendorSuppression.updatedFiles
      },
      json: true
    });
    return result;
  }

  if (!quiet) {
    Print.success(`Generated TypeScript declarations at ${result.outputPath}`);
    Print.info(`Components with static props: ${result.componentsProcessed}`);
    if (typeof result.eventsProcessed === 'number') {
      Print.info(`Registered events typed: ${result.eventsProcessed}`);
    }
    if (result.manifestPath) {
      Print.info(`Event graph manifest: ${toPosixRelative(projectRoot, result.manifestPath)} (${result.graphSites} call site(s))`);
    }
    if (editorConfig.mode === 'created_jsconfig') {
      Print.info(`Created jsconfig.json and included declaration glob for editor IntelliSense.`);
    } else if (editorConfig.mode === 'updated_jsconfig') {
      Print.info(`Updated jsconfig.json include list for declaration IntelliSense.`);
    } else if (editorConfig.mode === 'jsconfig_already_has_include') {
      Print.info(`jsconfig.json already includes declaration glob. Editor IntelliSense should pick generated types.`);
    } else if (editorConfig.mode === 'tsconfig_exists') {
      Print.info(`tsconfig.json detected. Types declaration is generated; ensure include covers ${toPosixRelative(projectRoot, outputPath)}.`);
    } else if (editorConfig.mode === 'reset_jsconfig') {
      const why = editorConfig.reason === 'invalid_json' ? 'contained invalid JSON' : 'could not be read';
      Print.warning(`jsconfig.json ${why}; wrote the default options so editor IntelliSense keeps working.`);
      Print.info(`Review ${editorConfig.filePath} if you had custom settings there.`);
    } else if (editorConfig.mode === 'editor_config_error') {
      Print.warning(`Unexpected editor config setup error: ${editorConfig.errorMessage}`);
    }
    if (publicVendorSuppression.updatedFiles > 0) {
      Print.info(`Added // @ts-nocheck to ${publicVendorSuppression.updatedFiles} vendor JS files under src/public/.`);
    }
  }
  return result;
};

export {
  ensureNoCheckInPublicVendorFiles,
  ensureEditorConfigForTypes,
  extractStaticPropsFromSource,
  generateDeclarationContent,
  generateTypesFile,
  parseComponentsRegistry,
  validateComponentProps,
  collectEventRegistry,
  collectEventGraph,
  buildEventManifest,
  payloadToTs,
  runGenerateTypes
};
