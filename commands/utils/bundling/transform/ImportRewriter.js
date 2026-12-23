// commands/utils/bundling/transform/ImportRewriter.js
import fs from 'fs-extra';
import path from 'path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import ExternalModuleBundler from '../ExternalModuleBundler.js';

/**
 * Extensions resolveImportPath() will try. A relative import of one of these
 * (or of nothing, meaning extensionless) points at a JavaScript module that is
 * expected to exist in the repo — so failing to resolve it is a typo, not a
 * supported pattern. Anything else (an asset, say) is left alone.
 */
export const RESOLVABLE_MODULE_EXTENSIONS = ['.js', '.json', '.mjs'];

export function normalizeImportPath(importPath) {
  if (typeof importPath !== 'string') return '';
  const cleanPath = importPath.split(/[?#]/)[0];
  return cleanPath.replace(/\\+/g, '/').replace(/\/+/g, '/');
}

export function isRelativeImport(importPath) {
  return importPath.startsWith('./') || importPath.startsWith('../');
}

export function isAbsoluteImport(importPath) {
  return importPath.startsWith('/');
}

/**
 * True when an absolute import resolves to a real file under `src/public/`.
 * Anything served at the root URL from public/ can be imported by its
 * absolute path.
 */
export function isImportInPublicDir(srcPath, importPath) {
  const normalizedImport = normalizeImportPath(importPath).replace(/^\/+/, '');
  if (!normalizedImport) return false;
  try {
    return fs.existsSync(path.join(srcPath, 'public', normalizedImport));
  } catch {
    return false;
  }
}

export function classifyImport(srcPath, importPath) {
  if (typeof importPath !== 'string' || !importPath) {
    return { keep: false, warning: 'Warning: Removing bare import: <unknown>' };
  }

  if (isRelativeImport(importPath)) {
    return { keep: false, warning: null };
  }

  if (isAbsoluteImport(importPath)) {
    if (isImportInPublicDir(srcPath, importPath)) {
      return { keep: true, warning: null };
    }

    return {
      keep: false,
      warning: `Warning: Removing absolute import not found under public/: ${importPath}`
    };
  }

  // Bare specifier (node_modules package). Strip it silently from the
  // component body: it is resolved + bundled separately and re-bound in the
  // component's class-factory prologue via SLICE_BUNDLE_DEPENDENCIES.
  return { keep: false, warning: null, external: true };
}

export function buildImportWarningMessage(baseMessage, sourceContext) {
  const message = String(baseMessage).replace(/^Warning:\s*/, '');
  if (!sourceContext) return `! ${message}`;
  // Keep warnings readable: the full absolute path of a framework dependency
  // adds noise without helping identify the file. Two trailing segments are
  // enough (`Controller/Controller.js`).
  const short = sourceContext.includes(path.sep)
    ? sourceContext.split(path.sep).slice(-2).join('/')
    : sourceContext;
  return `! ${message} (${short})`;
}

export function extractLocalBindingsFromImportStatement(statement) {
  const source = String(statement || '').trim();
  if (!source.startsWith('import ')) return [];
  if (/^import\s+['"][^'"]+['"]\s*;?$/.test(source)) return [];

  const bindings = [];

  const defaultMatch = source.match(/^import\s+([A-Za-z_$][\w$]*)\s*(,|\s+from\s+)/);
  if (defaultMatch && defaultMatch[1] !== '*') {
    bindings.push(defaultMatch[1]);
  }

  const namespaceMatch = source.match(/,?\s*\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]/);
  if (namespaceMatch) {
    bindings.push(namespaceMatch[1]);
  }

  const namedMatch = source.match(/\{([\s\S]*?)\}\s*from\s*['"]/);
  if (namedMatch) {
    const namedSection = namedMatch[1];
    for (const part of namedSection.split(',')) {
      const cleanPart = part.trim();
      if (!cleanPart) continue;
      const aliasParts = cleanPart.split(/\s+as\s+/i).map((v) => v.trim()).filter(Boolean);
      const localName = aliasParts.length > 1 ? aliasParts[1] : aliasParts[0];
      if (/^[A-Za-z_$][\w$]*$/.test(localName)) {
        bindings.push(localName);
      }
    }
  }

  return Array.from(new Set(bindings));
}

export function validateHoistedImportCollisions(importStatements, reservedIdentifiers = new Set()) {
  const reserved = reservedIdentifiers instanceof Set
    ? reservedIdentifiers
    : new Set(reservedIdentifiers || []);
  const bindingToStatement = new Map();

  for (const statement of importStatements || []) {
    const normalizedStatement = String(statement || '').trim();
    if (!normalizedStatement) continue;
    const localBindings = extractLocalBindingsFromImportStatement(normalizedStatement);

    for (const localBinding of localBindings) {
      if (reserved.has(localBinding)) {
        throw new Error(`Hoisted import reserved identifier collision: ${localBinding}`);
      }
      const previousStatement = bindingToStatement.get(localBinding);
      if (previousStatement && previousStatement !== normalizedStatement) {
        throw new Error(`Hoisted import binding collision: ${localBinding}`);
      }
      bindingToStatement.set(localBinding, normalizedStatement);
    }
  }
}

export function parseImportsFromCode(code) {
  const ast = parse(code, {
    sourceType: 'module',
    plugins: ['jsx']
  });

  const importNodes = [];
  traverse.default(ast, {
    ImportDeclaration(pathNode) {
      importNodes.push(pathNode.node);
    }
  });

  return importNodes
    .filter((node) => typeof node.start === 'number' && typeof node.end === 'number')
    .sort((a, b) => a.start - b.start);
}

export function parseImportsWithFallbackScanner(code) {
  const entries = [];
  const importRegex = /\bimport\b/g;
  let match;

  while ((match = importRegex.exec(code)) !== null) {
    const start = match.index;
    const nextChar = code[start + 'import'.length];
    if (nextChar === '(') {
      continue;
    }

    let index = start + 'import'.length;
    let quote = null;
    let escaped = false;

    while (index < code.length) {
      const char = code[index];

      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === quote) {
          quote = null;
        }
        index += 1;
        continue;
      }

      if (char === '\'' || char === '"' || char === '`') {
        quote = char;
        index += 1;
        continue;
      }

      if (char === ';') {
        index += 1;
        break;
      }

      index += 1;
    }

    const end = index;
    const statement = code.slice(start, end);
    const fromMatch = statement.match(/\bfrom\s+['"]([^'"]+)['"]/);
    const sideEffectMatch = statement.match(/\bimport\s+['"]([^'"]+)['"]/);
    const importPath = fromMatch?.[1] || sideEffectMatch?.[1] || null;

    if (!importPath) {
      continue;
    }

    entries.push({ start, end, statement, importPath });
    importRegex.lastIndex = end;
  }

  return entries;
}

export function stripImportsWithFallbackRegex(code, options = {}) {
  const {
    srcPath = '',
    sourceContext = null,
    collectHoistedImports = false,
    onWarning = null,
    classify = null
  } = options;
  const hoistedImports = [];
  const importEntries = parseImportsWithFallbackScanner(code);
  if (importEntries.length === 0) {
    return { code, hoistedImports };
  }

  let cleanedCode = '';
  let cursor = 0;
  for (const entry of importEntries) {
    const { start, end, statement, importPath } = entry;
    const classification = classify ? classify(importPath) : classifyImport(srcPath, importPath);
    cleanedCode += code.slice(cursor, start);
    if (classification.keep) {
      if (collectHoistedImports) {
        hoistedImports.push(statement.trim());
      } else {
        cleanedCode += statement;
      }
    } else if (classification.warning && typeof onWarning === 'function') {
      onWarning(classification.warning, sourceContext);
    }
    cursor = end;
  }

  cleanedCode += code.slice(cursor);

  return { code: cleanedCode, hoistedImports };
}

export function stripImports(code, options = {}) {
  const {
    srcPath = '',
    sourceContext = null,
    collectHoistedImports = false,
    onWarning = null,
    classify = null
  } = options;
  const hoistedImports = [];

  try {
    const importNodes = parseImportsFromCode(code);

    if (importNodes.length === 0) {
      return collectHoistedImports ? { code, hoistedImports } : code;
    }

    let cleaned = '';
    let cursor = 0;

    for (const node of importNodes) {
      const importPath = node.source?.value;
      const classification = classify ? classify(importPath) : classifyImport(srcPath, importPath);
      const statement = code.slice(node.start, node.end);

      cleaned += code.slice(cursor, node.start);
      if (classification.keep) {
        if (collectHoistedImports) {
          hoistedImports.push(statement.trim());
        } else {
          cleaned += statement;
        }
      } else if (classification.warning && typeof onWarning === 'function') {
        onWarning(classification.warning, sourceContext);
      }

      cursor = node.end;
    }

    cleaned += code.slice(cursor);
    return collectHoistedImports
      ? { code: cleaned, hoistedImports }
      : cleaned;
  } catch {
    const fallback = stripImportsWithFallbackRegex(code, {
      srcPath,
      sourceContext,
      collectHoistedImports,
      onWarning,
      classify
    });
    return collectHoistedImports ? fallback : fallback.code;
  }
}

/**
 * Extracts bare-package imports from a component's source. Returns one entry
 * per unique bare specifier with the merged local bindings, whether any
 * consumer needs the default export, whether a namespace/dynamic/side-effect
 * import prevents selective tree-shaking, and the set of imported named exports.
 * @param {string} code
 * @param {object} [options={}]
 * @returns {Array<{ name: string, bindings: Array, needsDefault: boolean, needsNamespace: boolean, namedExports: Set<string> }>}
 */
export function analyzeBareImports(code, options = {}) {
  const isExternalAllowed = options.isExternalAllowed || (() => true);
  const byName = new Map();

  const record = (name, bindings, { needsDefault = false, needsNamespace = false, namedExports = [] } = {}) => {
    if (!ExternalModuleBundler.isBareSpecifier(name)) return;
    if (!isExternalAllowed(name)) return;
    if (!byName.has(name)) {
      byName.set(name, { name, bindings: [], needsDefault: false, needsNamespace: false, namedExports: new Set() });
    }
    const entry = byName.get(name);
    entry.bindings.push(...bindings);
    entry.needsDefault = entry.needsDefault || needsDefault;
    entry.needsNamespace = entry.needsNamespace || needsNamespace;
    for (const expName of namedExports) {
      if (expName) entry.namedExports.add(expName);
    }
  };

  try {
    const ast = parse(code, { sourceType: 'module', plugins: ['jsx'] });
    traverse.default(ast, {
      ImportDeclaration(pathNode) {
        const source = pathNode.node.source?.value;
        if (typeof source !== 'string') return;

        const specs = pathNode.node.specifiers || [];
        const bindings = [];
        const namedExports = [];
        let needsDefault = false;
        // Side-effect-only import (`import 'pkg'`) must keep full module semantics.
        let needsNamespace = specs.length === 0;

        for (const spec of specs) {
          if (spec.type === 'ImportDefaultSpecifier') {
            bindings.push({ type: 'default', importedName: 'default', localName: spec.local.name });
            needsDefault = true;
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            bindings.push({ type: 'namespace', localName: spec.local.name });
            needsDefault = true; // namespace may read `.default`
            needsNamespace = true;
          } else if (spec.type === 'ImportSpecifier') {
            const importedName = spec.imported?.name ?? spec.imported?.value;
            bindings.push({
              type: 'named',
              importedName,
              localName: spec.local.name
            });
            if (importedName === 'default') {
              needsDefault = true;
            } else if (importedName) {
              namedExports.push(importedName);
            }
          }
        }

        record(source, bindings, { needsDefault, needsNamespace, namedExports });
      },

      // Re-exports from a bare package (`export * from 'pkg'`,
      // `export { default as X } from 'pkg'`). record() ignores relative
      // sources, so this only registers the package for bundling; the emission
      // is handled in transformDependencyStatement.
      ExportAllDeclaration(pathNode) {
        const source = pathNode.node.source?.value;
        if (typeof source === 'string') {
          record(source, [], { needsDefault: false, needsNamespace: true });
        }
      },

      ExportNamedDeclaration(pathNode) {
        const source = pathNode.node.source?.value;
        if (typeof source !== 'string') return;
        const specs = pathNode.node.specifiers || [];
        const namedExports = [];
        let needsDefault = false;
        let needsNamespace = false;
        for (const s of specs) {
          if (s.type === 'ExportNamespaceSpecifier') {
            needsNamespace = true;
          } else {
            const localName = s.local?.name ?? s.local?.value;
            if (localName === 'default') needsDefault = true;
            else if (localName) namedExports.push(localName);
          }
        }
        record(source, [], { needsDefault, needsNamespace, namedExports });
      },

      // Dynamic `import('pkg')` — resolves to a module namespace at runtime, so
      // register it (no static bindings) and request full namespace + default.
      CallExpression(pathNode) {
        const node = pathNode.node;
        if (node.callee?.type === 'Import' && node.arguments?.[0]?.type === 'StringLiteral') {
          record(node.arguments[0].value, [], { needsDefault: true, needsNamespace: true });
        }
      }
    });
  } catch (error) {
    console.warn(`Warning: Could not analyze bare imports: ${error.message}`);
  }

  return Array.from(byName.values());
}

/**
 * Rewrites dynamic `import('pkg')` of bare packages to resolve from the
 * bundle's registered dependencies (vendor-shared first, then the local
 * SLICE_BUNDLE_DEPENDENCIES). Relative/absolute dynamic imports are left
 * untouched.
 * @param {string} code
 * @param {object} [options={}]
 * @returns {string}
 */
export function rewriteDynamicExternalImports(code, options = {}) {
  const isExternalEnabled = options.isExternalEnabled !== undefined ? options.isExternalEnabled : true;
  if (!isExternalEnabled) return code;
  const isExternalAllowed = options.isExternalAllowed || (() => true);

  let ast;
  try {
    ast = parse(code, { sourceType: 'module', plugins: ['jsx'] });
  } catch {
    return code;
  }

  const edits = [];
  const isAllowedBare = (spec) =>
    ExternalModuleBundler.isBareSpecifier(spec) && isExternalAllowed(spec);

  traverse.default(ast, {
    CallExpression: (pathNode) => {
      const node = pathNode.node;
      if (
        node.callee?.type === 'Import' &&
        node.arguments?.[0]?.type === 'StringLiteral' &&
        typeof node.start === 'number' &&
        typeof node.end === 'number'
      ) {
        const spec = node.arguments[0].value;
        if (isAllowedBare(spec)) {
          edits.push({ start: node.start, end: node.end, spec });
        }
      }
    }
  });

  if (edits.length === 0) return code;

  // Apply from the end so earlier offsets stay valid.
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const { start, end, spec } of edits) {
    const key = JSON.stringify(spec);
    const replacement =
      `Promise.resolve((typeof window!=="undefined"&&window.__SLICE_SHARED_DEPS__&&${key} in window.__SLICE_SHARED_DEPS__)` +
      `?window.__SLICE_SHARED_DEPS__[${key}]:SLICE_BUNDLE_DEPENDENCIES[${key}])`;
    out = out.slice(0, start) + replacement + out.slice(end);
  }
  return out;
}

/**
 * Builds the per-component external-dependency map for bare imports, keyed by
 * bare specifier. Shaped to slot alongside the relative-dependency map so the
 * existing binding/registration machinery treats both uniformly.
 * @param {string} code
 * @param {object} [options={}]
 * @returns {Record<string, { external: true, bindings: Array, needsDefault: boolean }>}
 */
export function collectComponentBareDependencies(code, options = {}) {
  const isExternalEnabled = options.isExternalEnabled !== undefined ? options.isExternalEnabled : true;
  if (!isExternalEnabled) return {};
  const out = {};
  for (const imp of analyzeBareImports(code, options)) {
    out[imp.name] = { external: true, bindings: imp.bindings, needsDefault: imp.needsDefault };
  }
  return out;
}

/**
 * Fails the build on a relative import that points at nothing.
 *
 * Only specifiers that name a JavaScript module are enforced: an extensionless
 * one, or .js/.json/.mjs. A relative asset import is left alone.
 *
 * @param {string[]} specifiers
 * @param {string} componentPath directory the import was resolved against
 * @param {string|null} [sourceFile=null] importing file, when the caller knows it
 * @throws {Error} listing every unresolved specifier
 */
export function assertRelativeImportsResolve(specifiers, componentPath, sourceFile = null) {
  const moduleLike = specifiers.filter((specifier) => {
    const ext = path.extname(specifier);
    return ext === '' || RESOLVABLE_MODULE_EXTENSIONS.includes(ext);
  });
  if (moduleLike.length === 0) return;

  const where = sourceFile || componentPath;
  const details = moduleLike
    .map((specifier) => `  "${specifier}" -> ${path.resolve(componentPath, specifier)}`)
    .join('\n');

  throw new Error(
    `Cannot resolve ${moduleLike.length} import(s) in ${where}:\n${details}\n`
    + `Checked those paths plus ${RESOLVABLE_MODULE_EXTENSIONS.join(', ')} for extensionless specifiers. `
    + 'Fix the path or create the file — an unresolved relative import silently becomes `undefined` at runtime.'
  );
}

/**
 * Analyzes relative import and re-export dependencies of a JavaScript file.
 * @param {string} jsContent
 * @param {string} componentPath
 * @param {string|null} [sourceFile=null]
 * @returns {Array<{ path: string, bindings: Array, specifier: string }>}
 */
export function analyzeDependencies(jsContent, componentPath, sourceFile = null) {
  const dependencies = [];
  const unresolved = [];

  const resolveImportPath = (importPath) => {
    const resolvedPath = path.resolve(componentPath, importPath);
    let finalPath = resolvedPath;
    const ext = path.extname(resolvedPath);
    if (!ext) {
      for (const extension of RESOLVABLE_MODULE_EXTENSIONS) {
        if (fs.existsSync(resolvedPath + extension)) {
          finalPath = resolvedPath + extension;
          break;
        }
      }
    }

    return fs.existsSync(finalPath) ? finalPath : null;
  };

  try {
    const ast = parse(jsContent, {
      sourceType: 'module',
      plugins: ['jsx']
    });

    traverse.default(ast, {
      ImportDeclaration(pathNode) {
        const importPath = pathNode.node.source.value;
        if (!importPath.startsWith('./') && !importPath.startsWith('../')) {
          return;
        }

        const resolvedPath = resolveImportPath(importPath);
        if (!resolvedPath) {
          unresolved.push(importPath);
          return;
        }

        const bindings = pathNode.node.specifiers.map((spec) => {
          if (spec.type === 'ImportDefaultSpecifier') {
            return {
              type: 'default',
              importedName: 'default',
              localName: spec.local.name
            };
          }

          if (spec.type === 'ImportSpecifier') {
            return {
              type: 'named',
              importedName: spec.imported.name,
              localName: spec.local.name
            };
          }

          if (spec.type === 'ImportNamespaceSpecifier') {
            return {
              type: 'namespace',
              localName: spec.local.name
            };
          }

          return null;
        }).filter(Boolean);

        dependencies.push({
          path: resolvedPath,
          bindings,
          specifier: importPath
        });
      },

      // Re-export edges to a RELATIVE module (`export * from './x'`,
      // `export { a, b as c } from './x'`). These must inline + register the
      // target so the re-export can resolve at eval time; the exact binding
      // mapping is read back from the statement in transformDependencyStatement.
      ExportNamedDeclaration(pathNode) {
        const src = pathNode.node.source?.value;
        if (typeof src !== 'string' || (!src.startsWith('./') && !src.startsWith('../'))) return;
        const resolvedPath = resolveImportPath(src);
        if (resolvedPath) dependencies.push({ path: resolvedPath, bindings: [], specifier: src });
        else unresolved.push(src);
      },

      ExportAllDeclaration(pathNode) {
        const src = pathNode.node.source?.value;
        if (typeof src !== 'string' || (!src.startsWith('./') && !src.startsWith('../'))) return;
        const resolvedPath = resolveImportPath(src);
        if (resolvedPath) dependencies.push({ path: resolvedPath, bindings: [], specifier: src });
        else unresolved.push(src);
      }
    });
  } catch (error) {
    console.warn(`Warning: Could not analyze dependencies for ${componentPath}:`, error.message);
  }

  assertRelativeImportsResolve(unresolved, componentPath, sourceFile);

  return dependencies;
}
