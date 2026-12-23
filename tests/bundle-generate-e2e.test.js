import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import { parse } from '@babel/parser';
import { withTestProject } from './helpers/setup.js';
import DependencyAnalyzer from '../commands/utils/bundling/DependencyAnalyzer.js';
import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';

const MODULE_URL = import.meta.url;

function parsesAsModule(code) {
  parse(code, { sourceType: 'module', plugins: ['jsx'] });
}

describe('bundle generation end-to-end (real starter project)', () => {
  test('generate() emits parseable native ESM bundles that honour the runtime contract', async () => {
    await withTestProject(async (projectRoot) => {
      const analyzer = new DependencyAnalyzer(MODULE_URL, { silent: true });
      const analysisData = await analyzer.analyze();

      const generator = new BundleGenerator(MODULE_URL, analysisData, {
        minify: false,
        obfuscate: false,
        output: 'src',
        silent: true
      });
      const result = await generator.generate();

      assert.ok(result.files.length > 0, 'at least one bundle file should be produced');

      const bundlesDir = path.join(projectRoot, 'src', 'bundles');
      const written = (await fs.readdir(bundlesDir)).filter(
        (f) => f.startsWith('slice-bundle.') && f.endsWith('.js')
      );
      assert.ok(written.length > 0, 'bundle files should be on disk');

      for (const file of written) {
        const code = await fs.readFile(path.join(bundlesDir, file), 'utf8');
        assert.doesNotThrow(() => parsesAsModule(code), `bundle ${file} is not valid JS`);
        assert.match(
          code,
          /(?:export\s+const\s+SLICE_BUNDLE_META\b|export\s*\{[^}]*\bSLICE_BUNDLE_META\b)/,
          `${file} missing SLICE_BUNDLE_META`
        );
        if (!file.includes('framework')) {
          assert.match(
            code,
            /(?:export\s+async\s+function\s+registerAll\b|export\s*\{[^}]*\bregisterAll\b)/,
            `${file} missing registerAll`
          );
        }
      }
    });
  });

  test('generateBundleConfig produces a well-formed esm config', async () => {
    await withTestProject(async () => {
      const analyzer = new DependencyAnalyzer(MODULE_URL, { silent: true });
      const analysisData = await analyzer.analyze();
      const generator = new BundleGenerator(MODULE_URL, analysisData, { output: 'src', silent: true });
      const result = await generator.generate();

      const cfg = result.config;
      assert.equal(cfg.production, true);
      assert.equal(cfg.format, 'esm');
      assert.ok(cfg.stats, 'config carries stats');
      assert.equal(typeof cfg.generated, 'string');
    });
  });
});
