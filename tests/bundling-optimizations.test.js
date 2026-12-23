import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';

import BundleGenerator from '../commands/utils/bundling/BundleGenerator.js';
import {
  buildBundleAnalysisReport,
  formatBundleAnalysisReport,
  resolveTransitiveBundleKeys
} from '../commands/utils/bundling/emit/BundleReport.js';

function makeComp(name, codeSize, extra = {}) {
  return {
    name,
    size: codeSize,
    codeSize,
    dependencies: new Set(),
    routes: new Set(),
    ...extra
  };
}

describe('Coverage-aware targeted shared component chunks', () => {
  test('heavy low-coverage shared components go to targeted lazy chunks while high-coverage stay in shared-core', () => {
    const gen = new BundleGenerator(import.meta.url, { components: [], routes: [], metrics: {} }, { silent: true });
    gen.config.minSharedUsage = 3;
    gen.config.minTargetedSharedSize = 25 * 1024;
    gen.config.sharedCoreCoverageThreshold = 0.5;

    const navbar = makeComp('Navbar', 40 * 1024); // heavy, 100% coverage -> shared-core
    const table = makeComp('Table', 120 * 1024); // heavy, 3/10 (30%) coverage -> shared-table
    const smallHelper = makeComp('Badge', 4 * 1024); // small, 3/10 coverage -> shared-core

    gen.bundles.routes = {};
    for (let i = 1; i <= 10; i++) {
      const comps = [navbar, makeComp(`Page${i}`, 5 * 1024)];
      if (i <= 3) comps.push(table, smallHelper);
      gen.bundles.routes[`page-${i}`] = {
        path: `/page-${i}`,
        components: comps,
        size: comps.reduce((s, c) => s + c.size, 0),
        file: `slice-bundle.page-${i}.js`
      };
    }

    gen.extractSharedComponents(new Set());
    const config = gen.generateBundleConfig();
    const issues = gen.collectBundleReferentialIssues(config);

    assert.deepEqual(issues.dangling, []);
    assert.deepEqual(issues.orphans, []);

    assert.ok(config.bundles.routes['shared-core'], 'shared-core holds high-coverage & small shared components');
    assert.deepEqual(config.bundles.routes['shared-core'].components, ['Badge', 'Navbar']);

    assert.ok(config.bundles.routes['shared-table'], 'Table gets its own targeted shared chunk');
    assert.deepEqual(config.bundles.routes['shared-table'].components, ['Table']);

    assert.ok(config.routeBundles['/page-1'].includes('shared-table'));
    assert.ok(config.routeBundles['/page-3'].includes('shared-table'));
    assert.equal(config.routeBundles['/page-4'].includes('shared-table'), false);
    assert.equal(config.routeBundles['/page-10'].includes('shared-table'), false);
  });
});

describe('BundleReport size attribution', () => {
  test('computes per-bundle JS/CSS/HTML attribution and transitive First-Load JS including ESM split chunks', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-report-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.framework.js'), 'export const F = 1;\n', 'utf-8');
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.critical.js'), 'export const C = 1;\n', 'utf-8');
      const heavyChunkPayload = Array.from({ length: 400 }, (_, i) => `export const mesh_${i} = ${i * 37};`).join('\n');
      await fs.writeFile(path.join(tmpDir, 'slice-chunk.three.abcd1234.js'), heavyChunkPayload, 'utf-8');
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.home.js'), 'export const H = 1;\n', 'utf-8');
      await fs.writeFile(path.join(tmpDir, 'slice-bundle.game.js'), 'export const G = 1;\n', 'utf-8');

      const config = {
        bundles: {
          framework: { file: 'slice-bundle.framework.js', components: ['Framework/Structural/Controller'] },
          critical: { file: 'slice-bundle.critical.js', components: ['App'] },
          chunks: {
            'slice-chunk.three.abcd1234.js': {
              file: 'slice-chunk.three.abcd1234.js',
              packages: ['three'],
              importers: ['game']
            }
          },
          routes: {
            home: { file: 'slice-bundle.home.js', dependencies: ['critical'], components: ['Home'] },
            game: {
              file: 'slice-bundle.game.js',
              dependencies: ['critical'],
              components: ['Game'],
              esmChunks: ['slice-chunk.three.abcd1234.js']
            }
          }
        },
        routeBundles: {
          '/': ['critical', 'home'],
          '/game': ['critical', 'game']
        }
      };

      assert.deepEqual(resolveTransitiveBundleKeys(config, ['game']), ['critical', 'game']);

      const report = buildBundleAnalysisReport(config, tmpDir, {
        esmExternalPackages: new Map([['three', 2000]]),
        esmAssetSizes: new Map([['home', { cssBytes: 120, htmlBytes: 80 }]])
      });

      assert.equal(report.totals.files, 5);
      assert.equal(report.totals.cssBytes, 120);
      assert.equal(report.totals.htmlBytes, 80);
      assert.equal(report.topRoutes[0].path, '/game', 'route loading three chunk has higher First-Load JS');
      assert.ok(report.topRoutes[0].rawBytes > report.topRoutes[1].rawBytes);
      assert.equal(report.externalPackages[0].name, 'three');

      const text = formatBundleAnalysisReport(report);
      assert.match(text, /Bundle attribution/);
      assert.match(text, /First-load JS by route/);
      assert.match(text, /External npm packages/);
    } finally {
      await fs.remove(tmpDir);
    }
  });
});
