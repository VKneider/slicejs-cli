// commands/utils/bundling/emit/ArtifactWriter.js
import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import { parse } from '@babel/parser';
import { minifyJs, bundleOptions } from '../../JsMinifier.js';
import { componentNameFromFactory } from '../shared/identifiers.js';

/**
 * Minifies/obfuscates a bundle and (when `--sourcemap` is on) produces a
 * source map. Returns `{ code, map }`; `map` is the raw source-map JSON string
 * or null. The `//# sourceMappingURL` comment is NOT appended here — the
 * caller does that once it knows the final (possibly hashed) filename.
 * @param {string} bundleContent
 * @param {string} fileName
 * @param {object} [options={}]
 * @returns {Promise<{ code: string, map: string|null }>}
 */
export async function applyBundleTransforms(bundleContent, fileName, options = {}) {
  if (!options.minify && !options.obfuscate) {
    return { code: bundleContent, map: null };
  }

  const wantMap = !!options.sourcemap;
  const createOptions = () => bundleOptions({
    minify: !!options.minify,
    obfuscate: !!options.obfuscate,
    sourcemap: wantMap,
    fileName
  });

  let result;
  try {
    // minifyJs normalizes a reported `result.error` into a throw, so both
    // failure shapes land here and the bundle is dumped once.
    result = await minifyJs(bundleContent, createOptions);
  } catch (error) {
    const tmpDir = path.resolve(process.cwd(), '.tmp');
    const safeName = fileName.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const tmpPath = path.join(tmpDir, `terser-fail-${safeName}`);
    try {
      await fs.ensureDir(tmpDir);
      await fs.writeFile(tmpPath, bundleContent, 'utf-8');
    } catch (writeError) {
      console.warn(`Warning: Failed to write ${tmpPath}:`, writeError.message);
    }
    const message = error?.message ? `${error.message}.` : 'Unknown Terser error.';
    throw new Error(`Terser failed for ${fileName}: ${message} Saved bundle to ${tmpPath}`, { cause: error });
  }

  return { code: result.code || bundleContent, map: wantMap ? (result.map || null) : null };
}

/**
 * Inserts an 8-char content hash into a bundle filename for cache-busting
 * (`slice-bundle.home.js` → `slice-bundle.home.a1b2c3d4.js`), matching how
 * traditional bundlers name immutable assets. Only active under `--hash-filenames`.
 * @param {string} baseFileName
 * @param {string} code
 * @param {object} [options={}]
 * @returns {string}
 */
export function hashBundleFileName(baseFileName, code, options = {}) {
  if (!options.hashFilenames) return baseFileName;
  const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 8);
  return baseFileName.replace(/\.js$/, `.${hash}.js`);
}

/**
 * Writes a bundle that could not be processed to `.tmp/` so it can be read.
 * @param {string} bundleContent
 * @param {string} fileName
 * @param {string} prefix
 * @returns {Promise<string>} the path written (or attempted)
 */
export async function saveFailedBundle(bundleContent, fileName, prefix) {
  const tmpDir = path.resolve(process.cwd(), '.tmp');
  const safeName = String(fileName).replace(/[^a-zA-Z0-9_.-]/g, '_');
  const tmpPath = path.join(tmpDir, `${prefix}-${safeName}`);
  try {
    await fs.ensureDir(tmpDir);
    await fs.writeFile(tmpPath, bundleContent, 'utf-8');
  } catch (writeError) {
    console.warn(`Warning: Failed to write ${tmpPath}:`, writeError.message);
  }
  return tmpPath;
}

/**
 * Maps an offset in a generated bundle back to whatever produced that region:
 * a component's class factory, or a dependency module's IIFE.
 * @param {string} bundleContent
 * @param {number} position
 * @returns {string|null}
 */
export function describeBundleOwner(bundleContent, position) {
  const regions = [];

  const depAssignment = /SLICE_BUNDLE_DEPENDENCIES\[("(?:[^"\\]|\\.)*")\]\s*=\s*(__sliceDepExports\d+)\s*;/g;
  for (let match = depAssignment.exec(bundleContent); match; match = depAssignment.exec(bundleContent)) {
    const [, quotedKey, exportVar] = match;
    const openIndex = bundleContent.indexOf(`const ${exportVar} = (() => {`);
    if (openIndex === -1) continue;
    let key = quotedKey;
    try { key = JSON.parse(quotedKey); } catch { /* intentional: keep raw quoted key */ }
    regions.push({ start: openIndex, end: match.index + match[0].length, label: `dependency "${key}"` });
  }

  const factoryStarts = [];
  const factory = /const (SLICE_CLASS_FACTORY_\S+) = \(\) => \{/g;
  for (let match = factory.exec(bundleContent); match; match = factory.exec(bundleContent)) {
    factoryStarts.push({ start: match.index, identifier: match[1] });
  }
  for (const [index, entry] of factoryStarts.entries()) {
    const next = factoryStarts[index + 1]?.start;
    const templates = bundleContent.indexOf('const __templateElement_', entry.start);
    const candidates = [next, templates === -1 ? undefined : templates, bundleContent.length]
      .filter((value) => typeof value === 'number');
    regions.push({
      start: entry.start,
      end: Math.min(...candidates),
      label: `component "${componentNameFromFactory(entry.identifier)}"`
    });
  }

  // Innermost match wins, so a dependency IIFE nested in a factory is named
  // rather than the factory around it.
  const containing = regions
    .filter((region) => position >= region.start && position <= region.end)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start));

  return containing[0]?.label || null;
}

/**
 * Asserts a generated bundle parses as an ES module before it is transformed
 * or written.
 * @param {string} bundleContent
 * @param {string} fileName
 * @returns {Promise<void>}
 */
export async function validateGeneratedBundle(bundleContent, fileName) {
  try {
    parse(bundleContent, { sourceType: 'module', plugins: ['jsx'] });
    return;
  } catch (error) {
    const position = typeof error.pos === 'number' ? error.pos : 0;
    const owner = describeBundleOwner(bundleContent, position);
    const savedPath = await saveFailedBundle(bundleContent, fileName, 'invalid-bundle');

    const where = owner ? ` The invalid code comes from ${owner}.` : '';
    const detail = error.message || 'unknown parse error';
    throw new Error(
      `Generated bundle "${fileName}" is not valid JavaScript: ${detail}.${where}`
      + ` This is a bundler bug, not a problem with your source. Saved bundle to ${savedPath}`,
      { cause: error }
    );
  }
}

/**
 * Central bundle writer: validates raw content, transforms (minify/obfuscate),
 * resolves the final (optionally content-hashed) filename, appends the
 * source-map URL + writes `.map` when enabled, writes the `.js`, and returns
 * the emitted name + paths + integrity hash.
 * @param {string} bundlesPath
 * @param {string} baseFileName
 * @param {string} rawContent
 * @param {object} [options={}]
 * @returns {Promise<{ file: string, path: string, hash: string, rawSize: number }>}
 */
export async function emitBundleArtifact(bundlesPath, baseFileName, rawContent, options = {}) {
  const validate = options.validate || validateGeneratedBundle;
  const transform = options.transform || ((content, name) => applyBundleTransforms(content, name, options));
  const hashName = options.hashName || ((name, code) => hashBundleFileName(name, code, options));

  await validate(rawContent, baseFileName);
  const { code, map } = await transform(rawContent, baseFileName);
  const fileName = hashName(baseFileName, code);
  let finalCode = code;
  if (map) {
    finalCode += `\n//# sourceMappingURL=${fileName}.map\n`;
  }
  const filePath = path.join(bundlesPath, fileName);
  await fs.ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, finalCode, 'utf-8');
  if (map) {
    await fs.writeFile(path.join(bundlesPath, `${fileName}.map`), map, 'utf-8');
  }
  const hash = crypto.createHash('sha256').update(finalCode).digest('hex');
  return { file: fileName, path: filePath, hash, rawSize: Buffer.byteLength(rawContent, 'utf-8') };
}
