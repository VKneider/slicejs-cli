import fs from 'fs-extra';
import path from 'path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';

import Print from '../Print.js';
import { componentTagFromSource, findUnscopedSelectors } from '../utils/cssScope.js';
import { auditComponentDetails } from '../utils/componentAudit.js';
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
  return undefined;
};

const keyNameFromAst = (keyNode) => {
  if (!keyNode) return null;
  if (keyNode.type === 'Identifier') return keyNode.name;
  if (keyNode.type === 'StringLiteral') return keyNode.value;
  return null;
};

const astNodeToValue = (node) => {
  if (!node) return undefined;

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

const normalizePropConfig = (rawConfig) => {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return { type: 'any', required: false };
  }

  const config = {
    type: typeof rawConfig.type === 'string' ? rawConfig.type.toLowerCase() : 'any',
    required: rawConfig.required === true
  };

  if (Array.isArray(rawConfig.allowedValues) && rawConfig.allowedValues.length > 0) {
    config.allowedValues = rawConfig.allowedValues;
  }

  if (rawConfig.schema && typeof rawConfig.schema === 'object' && !Array.isArray(rawConfig.schema)) {
    const schema = {};
    for (const [name, nestedRaw] of Object.entries(rawConfig.schema)) {
      schema[name] = normalizePropConfig(nestedRaw);
    }
    config.schema = schema;
  }

  if (rawConfig.items && typeof rawConfig.items === 'object' && !Array.isArray(rawConfig.items)) {
    config.items = normalizePropConfig(rawConfig.items);
  }

  return config;
};

const extractStaticPropsFromObjectExpression = (objectExpressionNode) => {
  const raw = astNodeToValue(objectExpressionNode);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const props = {};
  for (const [propName, rawConfig] of Object.entries(raw)) {
    props[propName] = normalizePropConfig(rawConfig);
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

const parseModule = (source, filePath) => {
  try {
    return parse(source, { sourceType: 'module', plugins: ['classProperties'] });
  } catch (parseError) {
    const loc = parseError.loc ? ` at line ${parseError.loc.line}, column ${parseError.loc.column}` : '';
    Print.warning(`Parse error in ${filePath || 'unknown file'}${loc}: ${parseError.message}`);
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

const collectEventRegistry = async ({ projectRoot }) => {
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

    const ast = parseModule(source, file);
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
        pendingCalls.push(pathRef.node.arguments);
      }
    });

    // Resolve a catalog arg node to a plain object (inline literal, local const, or import).
    const resolveCatalogArg = async (arg) => {
      if (!arg) return null;
      if (arg.type === 'ObjectExpression') return astNodeToValue(arg);
      if (arg.type === 'Identifier') {
        if (localObjects.has(arg.name)) return astNodeToValue(localObjects.get(arg.name));
        if (imports.has(arg.name)) {
          const { source: importSource, imported } = imports.get(arg.name);
          const modulePath = await resolveRelativeModule(file, importSource);
          if (modulePath) return resolveExportedObject(modulePath, imported);
          Print.warning(`Could not resolve event catalog import "${arg.name}" from "${importSource}" in ${file}`);
          return null;
        }
        Print.warning(`slice.events.register(${arg.name}) in ${file}: argument is not a literal/imported object — skipped for typing.`);
        return null;
      }
      Print.warning(`slice.events.register(...) in ${file}: argument is not an object literal — skipped for typing.`);
      return null;
    };

    for (const args of pendingCalls) {
      let prefix = '';
      let catalogArg = args[0];
      // register('namespace', catalog) — first arg is a string literal.
      if (args[0] && args[0].type === 'StringLiteral') {
        const ns = String(args[0].value).trim();
        prefix = ns.endsWith(':') ? ns : `${ns}:`;
        catalogArg = args[1];
      }
      const catalog = await resolveCatalogArg(catalogArg);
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
const collectEventGraph = async ({ projectRoot }) => {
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

    const ast = parseModule(source, file);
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

// The prop metadata the type generator has to read from the AST. Anything
// computed (a constant, a function call) is invisible to it: the prop silently
// degrades to `any` and loses autocomplete, with no error anywhere.
const TYPE_METADATA_FIELDS = new Set(['type', 'allowedValues', 'schema', 'items']);


/**
 * Prop metadata written as an expression instead of a literal.
 * @returns {{prop: string, field: string}[]}
 */
export const findComputedPropFields = (source) => {
  let ast;
  try {
    ast = parse(source, { sourceType: 'module', plugins: ['classProperties'] });
  } catch {
    return []; // the syntax error is reported elsewhere
  }

  let propsObject = null;
  const issues = [];
  traverse.default(ast, {
    ClassProperty(pathRef) {
      const node = pathRef.node;
      if (!node.static || keyNameFromAst(node.key) !== "props") return;
      if (node.value?.type === "ObjectExpression") {
        propsObject = node.value;
      } else if (node.value) {
        // `static props = SHARED`: nothing to read at all.
        issues.push({ prop: "props", field: "metadata" });
      }
    }
  });
  if (!propsObject) return issues;
  const isLiteral = (node) => literalValueFromAst(node) !== undefined || node?.type === 'NullLiteral';

  const inspectConfig = (propPath, configNode) => {
    if (configNode?.type !== 'ObjectExpression') {
      issues.push({ prop: propPath, field: 'metadata' });
      return;
    }

    for (const property of configNode.properties || []) {
      if (property.type !== 'ObjectProperty') continue;
      const field = keyNameFromAst(property.key);
      if (!TYPE_METADATA_FIELDS.has(field)) continue;

      const value = property.value;

      if (field === 'type' && !isLiteral(value)) {
        issues.push({ prop: propPath, field });
        continue;
      }

      if (field === 'allowedValues' && !(value.type === 'ArrayExpression'
        && (value.elements || []).every((element) => !element || isLiteral(element)))) {
        issues.push({ prop: propPath, field });
        continue;
      }

      if (field === 'schema' || field === 'items') {
        if (value.type !== 'ObjectExpression') {
          // A computed map (`schema: SHARED`, `items: FIELD`): say which path.
          issues.push({ prop: `${propPath}.${field}`, field: 'metadata' });
          continue;
        }

        if (field === 'items') {
          // `items` is a single prop config, not a map of them.
          inspectConfig(`${propPath}.items`, value);
          continue;
        }

        for (const nested of value.properties || []) {
          if (nested.type !== 'ObjectProperty') continue;
          inspectConfig(`${propPath}.${keyNameFromAst(nested.key)}`, nested.value);
        }
      }
    }
  };

  for (const property of propsObject.properties || []) {
    if (property.type !== 'ObjectProperty') continue;
    inspectConfig(keyNameFromAst(property.key), property.value);
  }

  return issues;
};

const extractStaticPropsFromSource = (source, filePath) => {
  let ast;
  try {
    ast = parse(source, {
      sourceType: 'module',
      plugins: ['classProperties']
    });
  } catch (parseError) {
    const sourceDesc = filePath || 'unknown file';
    const loc = parseError.loc ? ` at line ${parseError.loc.line}, column ${parseError.loc.column}` : '';
    Print.warning(`Parse error in ${sourceDesc}${loc}: ${parseError.message}`);
    return null;
  }

  let staticPropsObject = null;
  traverse.default(ast, {
    ClassProperty(pathRef) {
      const node = pathRef.node;
      if (!node.static || !node.key || keyNameFromAst(node.key) !== 'props') return;
      if (node.value && node.value.type === 'ObjectExpression') {
        staticPropsObject = node.value;
      }
    }
  });

  if (!staticPropsObject) return null;
  return extractStaticPropsFromObjectExpression(staticPropsObject);
};

const typeFromProp = (propMeta) => {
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

const loadComponentStaticProps = async ({ projectRoot, registryMap }) => {
  const configPath = getConfigPath(import.meta.url, projectRoot);
  const categoryPathCache = new Map();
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

    let source;
    try {
      source = await fs.readFile(componentFile, 'utf8');
    } catch (readError) {
      Print.warning(`Cannot read ${componentFile}: ${readError.message}`);
      skippedCount++;
      continue;
    }

    const props = extractStaticPropsFromSource(source, componentFile);
    if (props) {
      componentPropsMap[componentName] = props;
      processedCount++;
    } else {
      componentPropsMap[componentName] = { [DYNAMIC_FALLBACK_PROP]: { type: 'any', required: false } };
    }

    // Anything computed in the metadata is invisible to this generator: warn
    // instead of silently emitting `any`.
    for (const issue of findComputedPropFields(source)) {
      const field = issue.field === 'metadata' ? 'definition' : issue.field;
      Print.warning(`${componentName}.${issue.prop}: ${field} is computed, not a literal — the generated type falls back to any`);
    }
  }

  if (skippedCount > 0) {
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

    // Lifecycle & DOM-clear safety conventions statically visible via AST.
    const lifecycle = auditComponentDetails(source);
    componentAudits.set(componentName, {
      category,
      file: relComponentFile,
      line: lifecycle.classLine,
      extendsHTMLElement: lifecycle.extendsHTMLElement,
      hasUpdate: lifecycle.hasUpdate,
      isShell: lifecycle.isShell,
      hasDynamicWork: lifecycle.hasDynamicWork
    });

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
    if (includeCss && componentTag && await fs.pathExists(cssFile)) {
      const unscoped = findUnscopedSelectors(await fs.readFile(cssFile, 'utf8'), componentTag);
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
    const props = extractStaticPropsFromSource(source, componentFile);
    if (!props) continue;
    checkedCount++;

    const computedFields = findComputedPropFields(source);
    for (const issue of computedFields) {
      const field = issue.field === 'metadata' ? 'definition' : issue.field;
      warnings.push({
        code: 'prop.computed-metadata',
        component: componentName,
        prop: issue.prop,
        file: relComponentFile,
        line: null,
        message: `${field} is computed, not a literal. slice types generate reads the AST and cannot resolve it, so the prop degrades to any. Inline the value.`,
        fix: `Inline literal values for \`static props.${issue.prop}\` in ${relComponentFile} so \`slice types generate\` emits concrete types.`
      });
    }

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
      if (!PROP_VALID_TYPES.has(meta.type)) {
        err(
          'prop.invalid-type',
          `unknown type "${meta.type}"`,
          `Change \`static props.${prop}.type\` in ${relComponentFile} to one of: ${Array.from(PROP_VALID_TYPES).join(', ')}.`
        );
      }
      if (meta.schema && meta.type !== 'object') {
        err(
          'prop.schema-type-mismatch',
          `has "schema" but type is "${meta.type}" (should be "object")`,
          `Set \`static props.${prop}.type = 'object'\` (or remove \`schema\`) in ${relComponentFile}.`
        );
      }
      if (meta.items && meta.type !== 'array') {
        err(
          'prop.items-type-mismatch',
          `has "items" but type is "${meta.type}" (should be "array")`,
          `Set \`static props.${prop}.type = 'array'\` (or remove \`items\`) in ${relComponentFile}.`
        );
      }
      if (Array.isArray(meta.allowedValues) && meta.allowedValues.length > 0 && meta.type !== 'any') {
        if (meta.allowedValues.some((v) => typeof v !== meta.type)) {
          err(
            'prop.allowed-values-mismatch',
            `allowedValues type mismatch (expected all ${meta.type})`,
            `Ensure every item in \`static props.${prop}.allowedValues\` is a ${meta.type} in ${relComponentFile}.`
          );
        }
      }

      const typeIsComputed = computedFields.some((issue) => issue.prop === prop && issue.field === 'type');
      if (meta.type === 'any' && !typeIsComputed) {
        warn(
          'prop.type-any',
          'uses type "any" — specify a concrete type',
          `Replace \`type: 'any'\` on \`static props.${prop}\` in ${relComponentFile} with a concrete type.`
        );
      }
      if (meta.required && meta.type !== 'boolean') {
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

const generateTypesFile = async ({ projectRoot, outputPath }) => {
  const registryPath = getComponentsJsPath(import.meta.url, projectRoot);
  let registryContent;
  try {
    registryContent = await fs.readFile(registryPath, 'utf8');
  } catch (readError) {
    throw new Error(`Cannot read components registry at ${registryPath}: ${readError.message}`, { cause: readError });
  }
  const registryMap = parseComponentsRegistry(registryContent, registryPath);

  const componentPropsMap = await loadComponentStaticProps({ projectRoot, registryMap });
  const eventRegistry = await collectEventRegistry({ projectRoot });

  const declaration = generateDeclarationContent(componentPropsMap, eventRegistry);
  await fs.ensureDir(path.dirname(outputPath));
  await fs.writeFile(outputPath, declaration, 'utf8');

  // `src/App/index.js` is now in the type-check include, and it starts with
  // `import Slice from '/Slice/Slice.js'`. Without this declaration every
  // project fails on that import before anything else is checked.
  const runtimeShimPath = path.join(path.dirname(outputPath), 'slice-runtime.generated.d.ts');
  await fs.writeFile(runtimeShimPath, RUNTIME_MODULE_SHIM, 'utf8');

  // Static pub/sub graph manifest (documentation): emitters/listeners by call site.
  const eventGraph = await collectEventGraph({ projectRoot });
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
    graphSites: siteCount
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

const runGenerateTypes = async ({ projectRoot, outputPath }) => {
  const result = await generateTypesFile({ projectRoot, outputPath });
  const editorConfig = await ensureEditorConfigForTypes({ projectRoot, outputPath });
  const publicVendorSuppression = await ensureNoCheckInPublicVendorFiles(projectRoot);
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
