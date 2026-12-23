import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import { compileNativeEsmBundles } from '../commands/utils/bundling/emit/EsmBundleCompiler.js';

// Source maps (--sourcemap) and content-hashed filenames (--hash-filenames)
// exercised through the native ESM esbuild compiler.
async function emitSingleComponent(options, sourceCode = 'export default class Home { run() { return 1; } }\n') {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-emit-'));
  const srcDir = path.join(tmp, 'src');
  const bundlesDir = path.join(tmp, 'dist', 'bundles');
  const compDir = path.join(srcDir, 'Components', 'AppComponents', 'Home');
  await fs.ensureDir(compDir);
  await fs.ensureDir(bundlesDir);
  await fs.writeFile(path.join(compDir, 'Home.js'), sourceCode);

  const gen = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} }, { ...options, silent: true });
  gen.srcPath = srcDir;
  gen.bundlesPath = bundlesDir;
  gen.bundles.routes = {
    home: {
      path: '/',
      components: [{ name: 'Home', fileName: 'Home', category: 'AppComponents', path: compDir }],
      size: 100
    }
  };

  const files = await compileNativeEsmBundles(gen);
  const entry = files.find((f) => f.bundleKey === 'home');
  return {
    entry,
    bundlesDir,
    async cleanup() {
      await fs.remove(tmp);
    }
  };
}

describe('bundle output options (sourcemap + hash filenames)', () => {
  test('default: stable name, no .map, no sourceMappingURL comment', async () => {
    const run = await emitSingleComponent({ minify: true, obfuscate: true });
    try {
      assert.equal(run.entry.file, 'slice-bundle.home.js');
      const code = await fs.readFile(path.join(run.bundlesDir, run.entry.file), 'utf8');
      assert.doesNotMatch(code, /sourceMappingURL/);
      assert.equal(await fs.pathExists(path.join(run.bundlesDir, 'slice-bundle.home.js.map')), false);
    } finally {
      await run.cleanup();
    }
  });

  test('--sourcemap: writes a .map and appends the sourceMappingURL', async () => {
    const run = await emitSingleComponent({ minify: true, sourcemap: true });
    try {
      const code = await fs.readFile(path.join(run.bundlesDir, run.entry.file), 'utf8');
      assert.match(code, /\/\/# sourceMappingURL=slice-bundle\.home\.js\.map/);
      const mapPath = path.join(run.bundlesDir, 'slice-bundle.home.js.map');
      assert.ok(await fs.pathExists(mapPath));
      const map = JSON.parse(await fs.readFile(mapPath, 'utf8'));
      assert.equal(map.version, 3);
      assert.ok((map.sourcesContent || []).join('').includes('SLICE_BUNDLE_META'));
    } finally {
      await run.cleanup();
    }
  });

  test('--hash-filenames: content hash in the emitted name (+ matching .map name)', async () => {
    const run = await emitSingleComponent({ minify: true, sourcemap: true, hashFilenames: true });
    try {
      assert.match(run.entry.file, /^slice-bundle\.home\.[0-9a-f]{8}\.js$/);
      assert.ok(await fs.pathExists(path.join(run.bundlesDir, run.entry.file)));
      const code = await fs.readFile(path.join(run.bundlesDir, run.entry.file), 'utf8');
      assert.match(code, new RegExp(`sourceMappingURL=${run.entry.file.replace(/\./g, '\\.')}\\.map`));
      assert.ok(await fs.pathExists(path.join(run.bundlesDir, `${run.entry.file}.map`)));
    } finally {
      await run.cleanup();
    }
  });

  test('hash is stable for identical content and changes with content', async () => {
    const prevEpoch = process.env.SOURCE_DATE_EPOCH;
    process.env.SOURCE_DATE_EPOCH = '1700000000';
    const a = await emitSingleComponent({ minify: true, hashFilenames: true }, 'export default class Home { run() { return 1; } }\n');
    const b = await emitSingleComponent({ minify: true, hashFilenames: true }, 'export default class Home { run() { return 1; } }\n');
    const c = await emitSingleComponent({ minify: true, hashFilenames: true }, 'export default class Home { run() { return 2; } }\n');
    try {
      assert.equal(a.entry.file, b.entry.file);
      assert.notEqual(a.entry.file, c.entry.file);
    } finally {
      if (prevEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
      else process.env.SOURCE_DATE_EPOCH = prevEpoch;
      await Promise.all([a.cleanup(), b.cleanup(), c.cleanup()]);
    }
  });

  test('hashing off by default keeps the plain filename', async () => {
    const run = await emitSingleComponent({ minify: true });
    try {
      assert.equal(run.entry.file, 'slice-bundle.home.js');
    } finally {
      await run.cleanup();
    }
  });
});
