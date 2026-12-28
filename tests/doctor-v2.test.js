import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { withTestProject } from './helpers/setup.js';
import {
  RULE_CATALOG,
  RULE_CATEGORIES,
  getRule,
  listRules
} from '../commands/doctor/ruleCatalog.js';
import {
  encodeToon,
  formatSarif,
  formatDiagnosticMarkdown,
  resolveOutputFormat
} from '../commands/utils/formatters/index.js';
import { runComponentRules } from '../commands/utils/audit/componentRules.js';
import {
  checkHiddenOverriddenByDisplay,
  checkNativeInternalLinks
} from '../commands/utils/audit/cssHtmlRules.js';
import {
  checkOrphanComponentFolders,
  checkDuplicateComponentNames,
  checkUndeclaredEvents,
  checkExpress5SendFile,
  checkSkillVersionDrift,
  checkGeneratedTypesPresence
} from '../commands/utils/audit/projectRules.js';
import { applySourcePatches } from '../commands/doctor/fixers/astPatch.js';
import {
  getRegisteredFixerCodes,
  runDoctorFixes
} from '../commands/doctor/fixers/index.js';
import { runDoctorRules, runDoctorExplain } from '../commands/doctor/rulesCmd.js';
import runDiagnostics from '../commands/doctor/doctor.js';

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function captureStdout(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  return Promise.resolve()
    .then(fn)
    .then((result) => ({
      result,
      stdout: out.join('\n'),
      stderr: err.join('\n'),
      exitCode: process.exitCode
    }))
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = origExit;
    });
}

describe('Doctor v2 — Rule Catalog & Parity', () => {
  it('every rule in RULE_CATALOG has valid category, severity, summary, and why', () => {
    assert.ok(RULE_CATALOG.length >= 30);
    for (const rule of RULE_CATALOG) {
      assert.ok(rule.code, 'rule.code required');
      assert.ok(RULE_CATEGORIES.includes(rule.category), `invalid category for ${rule.code}: ${rule.category}`);
      assert.ok(['error', 'warning'].includes(rule.severity), `invalid severity for ${rule.code}`);
      assert.ok(rule.summary && rule.summary.length > 5, `summary required for ${rule.code}`);
      assert.ok(rule.why && rule.why.length > 5, `why required for ${rule.code}`);
    }
  });

  it('every registered fixer code exists in RULE_CATALOG with fixable metadata', () => {
    const fixerCodes = getRegisteredFixerCodes();
    assert.ok(fixerCodes.length >= 6);
    for (const code of fixerCodes) {
      const rule = getRule(code);
      assert.ok(rule, `fixer code "${code}" is missing from RULE_CATALOG`);
      assert.ok(rule.fixable === 'artifact' || rule.fixable === 'ast', `rule "${code}" should declare fixable: 'artifact'|'ast'`);
    }
  });

  it('all rule codes emitted by modular audit files are registered in RULE_CATALOG', async () => {
    const filesToScan = [
      path.join(CLI_ROOT, 'commands/utils/audit/componentRules.js'),
      path.join(CLI_ROOT, 'commands/utils/audit/cssHtmlRules.js'),
      path.join(CLI_ROOT, 'commands/utils/audit/projectRules.js'),
      path.join(CLI_ROOT, 'commands/utils/ProjectValidation.js')
    ];
    const codeRe = /\bcode\s*:\s*['"]([a-z0-9.-]+)['"]/g;
    for (const file of filesToScan) {
      const content = await fs.readFile(file, 'utf8');
      let m;
      while ((m = codeRe.exec(content)) !== null) {
        const code = m[1];
        assert.ok(getRule(code), `Code "${code}" emitted in ${path.basename(file)} is missing from RULE_CATALOG`);
      }
    }
  });

  it('runDoctorRules and runDoctorExplain support filters, toon/json/md formats, and unknown codes', async () => {
    const fixableRules = listRules({ fixable: true });
    assert.ok(fixableRules.length >= 6);

    const toonRules = await captureStdout(() => runDoctorRules({ fixable: true, format: 'toon' }));
    assert.match(toonRules.stdout, /command: slice doctor rules/);
    assert.match(toonRules.stdout, /rules\[\d+\]\{code,category,severity,blocksBuild,fixable,summary\}:/);

    const explain = await captureStdout(() => runDoctorExplain('route.colon-param', { format: 'md' }));
    assert.match(explain.stdout, /# `route\.colon-param`/);
    assert.match(explain.stdout, /## Avoid/);
    assert.match(explain.stdout, /## Prefer/);

    const unknown = await captureStdout(() => runDoctorExplain('route.nonexistent', { format: 'json' }));
    assert.equal(unknown.exitCode, 1);
    const parsed = JSON.parse(unknown.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.findings[0].code, 'doctor.unknown-rule');
  });
});

describe('Doctor v2 — Shared Formatters (TOON, SARIF, Markdown)', () => {
  it('encodes objects, primitive arrays, and uniform tabular arrays in TOON', () => {
    const sample = {
      ok: false,
      command: 'slice doctor',
      summary: { passed: 10, warnings: 2 },
      tags: ['alpha', 'beta'],
      findings: [
        { severity: 'warning', code: 'route.colon-param', file: 'src/routes.js', line: 4, message: 'Uses ":id", not ${id}' },
        { severity: 'error', code: 'server.syntax-error', file: 'api/index.js', line: 1, message: 'Unexpected token' }
      ]
    };
    const toon = encodeToon(sample);
    assert.match(toon, /^ok: false$/m);
    assert.match(toon, /^tags\[2\]: alpha,beta$/m);
    assert.match(toon, /^findings\[2\]\{severity,code,file,line,message\}:$/m);
    assert.match(toon, /warning,route\.colon-param,src\/routes\.js,4,"Uses \\":id\\", not \$\{id\}"/);
  });

  it('emits valid SARIF 2.1.0 log with tool rules and result locations', () => {
    const sarifRaw = formatSarif({
      toolName: 'slice doctor',
      version: '4.9.3',
      rules: RULE_CATALOG,
      findings: [
        {
          severity: 'warning',
          code: 'route.colon-param',
          file: 'src/routes.js',
          line: 12,
          message: 'Uses :id',
          fix: 'Use ${id}'
        }
      ]
    });
    const sarif = JSON.parse(sarifRaw);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].tool.driver.rules.length, 1);
    assert.equal(sarif.runs[0].tool.driver.rules[0].id, 'route.colon-param');
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/routes.js');
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 12);
  });

  it('renders diagnostic markdown and resolves format aliases safely', () => {
    assert.equal(resolveOutputFormat({ format: 'markdown' }), 'md');
    assert.equal(resolveOutputFormat({ json: true }), 'json');
    assert.equal(resolveOutputFormat({}), 'text');
    assert.throws(() => resolveOutputFormat({ format: 'xml' }), /Unknown format/);

    const md = formatDiagnosticMarkdown({
      ok: true,
      command: 'slice doctor',
      summary: { passed: 12, warnings: 0, failures: 0, errors: 0 },
      checks: [{ name: 'Configuration', status: 'pass', message: 'valid' }],
      findings: [],
      nextSteps: []
    });
    assert.match(md, /# `slice doctor` — PASS/);
    assert.match(md, /\| Configuration \| `PASS` \| valid \|/);
  });
});

describe('Doctor v2 — Modular AST, CSS/HTML, and Project Rules', () => {
  it('detects component.query-before-attach and ignores clean Pattern A', () => {
    const bad = `
      export default class BadCard extends HTMLElement {
        constructor(props) {
          super();
          this.$title = this.querySelector('.title');
          slice.attachTemplate(this);
          slice.controller.setComponentProps(this, props);
        }
      }
    `;
    const findings = runComponentRules(bad, { file: 'BadCard.js', hasHtmlTemplate: true });
    assert.ok(findings.some((f) => f.code === 'component.query-before-attach'));

    const missingAttach = `
      export default class NoAttach extends HTMLElement {
        constructor(props) {
          super();
          slice.controller.setComponentProps(this, props);
        }
      }
    `;
    const missingFindings = runComponentRules(missingAttach, { file: 'NoAttach.js', hasHtmlTemplate: true });
    assert.ok(missingFindings.some((f) => f.code === 'component.query-before-attach'));

    const good = `
      export default class GoodCard extends HTMLElement {
        constructor(props) {
          super();
          slice.attachTemplate(this);
          this.$title = this.querySelector('.title');
          slice.controller.setComponentProps(this, props);
        }
      }
    `;
    const goodFindings = runComponentRules(good, { file: 'GoodCard.js', hasHtmlTemplate: true });
    assert.equal(goodFindings.filter((f) => f.code === 'component.query-before-attach').length, 0);
  });

  it('detects component.set-props-not-last', () => {
    const bad = `
      export default class BadProps extends HTMLElement {
        constructor(props) {
          super();
          slice.attachTemplate(this);
          slice.controller.setComponentProps(this, props);
          this._isActive = false;
        }
      }
    `;
    const findings = runComponentRules(bad, { file: 'BadProps.js' });
    assert.ok(findings.some((f) => f.code === 'component.set-props-not-last'));
  });

  it('detects component.unawaited-build while allowing await, Promise.all, return, and *Promise fields', () => {
    const source = `
      export default class BuilderView extends HTMLElement {
        async init() {
          slice.build('Card', {});
          const ok1 = await slice.build('Card', {});
          const ok2 = await Promise.all([
            slice.build('Card', {}),
            this.hasExtra ? slice.build('Select', {}) : Promise.resolve(null)
          ]);
          this._modalPromise = slice.build('Modal', {});
          return ok1 || ok2;
        }
        makeCard() {
          return slice.build('Card', {});
        }
      }
    `;
    const findings = runComponentRules(source, { file: 'BuilderView.js' })
      .filter((f) => f.code === 'component.unawaited-build');
    assert.equal(findings.length, 1);
  });

  it('detects component.update-in-init but allows callbacks registered inside init()', () => {
    const bad = `
      export default class BadInit extends HTMLElement {
        async init() {
          await this.update();
        }
        async update() {}
      }
    `;
    assert.equal(
      runComponentRules(bad, { file: 'BadInit.js' }).filter((f) => f.code === 'component.update-in-init').length,
      1
    );

    const good = `
      export default class GoodInit extends HTMLElement {
        async init() {
          slice.context.watch('data', this, () => this.update());
        }
        async update() {}
      }
    `;
    assert.equal(
      runComponentRules(good, { file: 'GoodInit.js' }).filter((f) => f.code === 'component.update-in-init').length,
      0
    );
  });

  it('detects promoted rules: detached-update-isconnected, unsafe-innerhtml-xss, route.history-bypass', () => {
    const source = `
      export default class LegacyView extends HTMLElement {
        async update() {
          if (!this.isConnected) return;
          this.$bio.innerHTML = \`<p>\${this.user.bio}</p>\`;
          this.$safe.innerHTML = \`<p>\${esc(this.user.bio)} (\${this.items.length})</p>\`;
          window.history.replaceState({}, '', '/orders');
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
          window.history.replaceState({}, '', \`\${url.pathname}\${url.search}\`);
        }
      }
    `;
    const findings = runComponentRules(source, { file: 'LegacyView.js' });
    assert.equal(findings.filter((f) => f.code === 'component.detached-update-isconnected').length, 1);
    assert.equal(findings.filter((f) => f.code === 'component.unsafe-innerhtml-xss').length, 1);
    assert.equal(findings.filter((f) => f.code === 'route.history-bypass').length, 1);
  });

  it('respects inline slice-doctor:ignore pragmas per rule', () => {
    const source = `
      export default class IgnoredView extends HTMLElement {
        async update() {
          // slice-doctor:ignore component.detached-update-isconnected
          if (!this.isConnected) return;
        }
      }
      customElements.define('slice-ignored-view', IgnoredView);
    `;
    const findings = runComponentRules(source, { file: 'IgnoredView.js' });
    assert.equal(findings.length, 0);
  });

  it('detects duplicate-static-sliceid-in-loop, double-init-call, shadow-dom-attach, timer-leak, and missing-custom-element-define', () => {
    const bad = `
      export default class BrokenWidget extends HTMLElement {
        constructor(props) {
          super();
          this.attachShadow({ mode: 'open' });
          slice.controller.setComponentProps(this, props);
        }
        async init() {
          const store = await slice.build('DataStore', { singleton: true, sliceId: 'data-store' });
          await store.init();
          for (const item of this.items) {
            await slice.build('Card', { sliceId: 'static-card', title: item.title });
            await slice.build('Card', { sliceId: \`card-\${item.id}\`, title: item.title });
            await slice.build('ToastProvider', { singleton: true, sliceId: 'toast' });
          }
          this.items.map((x) => slice.build('Badge', { sliceId: 'static-badge' }));
          setInterval(() => this._tick(), 1000);
        }
      }
    `;
    const findings = runComponentRules(bad, { file: 'BrokenWidget.js' });
    assert.equal(findings.filter((f) => f.code === 'component.duplicate-static-sliceid-in-loop').length, 2);
    assert.equal(findings.filter((f) => f.code === 'component.double-init-call').length, 1);
    assert.equal(findings.filter((f) => f.code === 'component.shadow-dom-attach').length, 1);
    assert.equal(findings.filter((f) => f.code === 'component.timer-leak').length, 1);
    assert.equal(findings.filter((f) => f.code === 'component.missing-custom-element-define').length, 1);

    const clean = `
      export default class CleanWidget extends HTMLElement {
        constructor(props) {
          super();
          slice.attachTemplate(this);
          slice.controller.setComponentProps(this, props);
        }
        async init() {
          const store = await slice.build('DataStore', { singleton: true });
          for (const item of this.items) {
            await slice.build('Card', { sliceId: \`card-\${item.id}\` });
          }
          this._timer = setInterval(() => this._tick(), 1000);
          return store;
        }
        beforeDestroy() {
          clearInterval(this._timer);
        }
      }
      customElements.define('slice-clean-widget', CleanWidget);
    `;
    const cleanFindings = runComponentRules(clean, { file: 'CleanWidget.js' });
    assert.equal(cleanFindings.length, 0);
  });

  it('detects css.hidden-overridden-by-display and route.native-internal-link', () => {
    const jsSource = `
      export default class FilterRow extends HTMLElement {
        constructor(props) {
          super();
          slice.attachTemplate(this);
          this.$extra = this.querySelector('.row-extra');
          this.hidden = true;
          this.$extra.hidden = true;
        }
      }
    `;
    const badCss = `
      slice-filter-row { display: flex; }
      slice-filter-row .row-extra { display: grid; }
    `;
    const cssFindings = checkHiddenOverriddenByDisplay({
      jsSource,
      cssSource: badCss,
      componentTag: 'slice-filter-row',
      cssFile: 'FilterRow.css'
    });
    assert.equal(cssFindings.length, 2);

    const fixedCss = `
      slice-filter-row { display: flex; }
      slice-filter-row[hidden] { display: none; }
      slice-filter-row .row-extra { display: grid; }
      slice-filter-row .row-extra[hidden] { display: none; }
    `;
    assert.equal(
      checkHiddenOverriddenByDisplay({
        jsSource,
        cssSource: fixedCss,
        componentTag: 'slice-filter-row',
        cssFile: 'FilterRow.css'
      }).length,
      0
    );

    const html = `<a href="/orders">Orders</a><a href="/api/export">API</a><a href="/ext" target="_blank">Ext</a>`;
    assert.equal(
      checkNativeInternalLinks({ htmlSource: html, htmlFile: 'Nav.html', hasRoutesFile: true }).length,
      1
    );
    assert.equal(
      checkNativeInternalLinks({ htmlSource: html, htmlFile: 'Nav.html', hasRoutesFile: false }).length,
      0
    );
  });

  it('detects project rules: orphan-folder, undeclared-event, express5-sendfile-abs, skill.version-drift, types.missing', async () => {
    await withTestProject(async (tmpDir) => {
      // 1. Orphan folder
      await fs.ensureDir(path.join(tmpDir, 'src/Components/UnconfiguredCat/Widget'));
      await fs.writeFile(path.join(tmpDir, 'src/Components/UnconfiguredCat/Widget/Widget.js'), 'export default class Widget {}');
      const config = await fs.readJson(path.join(tmpDir, 'src/sliceConfig.json'));
      const orphans = await checkOrphanComponentFolders({ projectRoot: tmpDir, config });
      assert.equal(orphans.length, 1);
      assert.equal(orphans[0].code, 'registry.orphan-folder');

      // 2. Undeclared event
      await fs.ensureDir(path.join(tmpDir, 'src/Components/AppComponents/EvtComp'));
      await fs.writeFile(
        path.join(tmpDir, 'src/Components/AppComponents/EvtComp/EvtComp.js'),
        `export default class EvtComp extends HTMLElement {
          init() {
            slice.events.register({ 'toast:show': { payload: { text: 'string' } } });
            slice.events.emit('toast:show', { text: 'ok' });
            slice.events.emit('toats:typo', {});
            slice.events.emit('context:settings', {});
          }
        }`
      );
      const undeclared = await checkUndeclaredEvents({ projectRoot: tmpDir });
      assert.ok(undeclared.some((f) => f.code === 'events.undeclared-event' && /toats:typo/.test(f.message)));
      assert.equal(undeclared.some((f) => /toast:show/.test(f.message)), false);
      assert.equal(undeclared.some((f) => /context:settings/.test(f.message)), false);

      // 3. Express 5 sendFile
      const pkgPath = path.join(tmpDir, 'package.json');
      const pkg = (await fs.pathExists(pkgPath)) ? await fs.readJson(pkgPath) : { name: 'test-app', version: '1.0.0' };
      pkg.dependencies = { ...(pkg.dependencies || {}), express: '^5.1.0', 'slicejs-web-framework': '^4.5.0' };
      pkg.scripts = { ...(pkg.scripts || {}), 'slice:types': 'slice types generate' };
      await fs.writeJson(pkgPath, pkg);
      await fs.ensureDir(path.join(tmpDir, 'api'));
      await fs.writeFile(
        path.join(tmpDir, 'api/index.js'),
        `import path from 'node:path';
        export default function handler(req, res) {
          res.sendFile(path.join('/app', 'dist', 'index.html'));
        }`
      );
      const sendFileFindings = await checkExpress5SendFile({ projectRoot: tmpDir });
      assert.equal(sendFileFindings.length, 1);
      assert.equal(sendFileFindings[0].code, 'server.express5-sendfile-abs');

      // 4. Skill version drift
      await fs.ensureDir(path.join(tmpDir, '.claude/skills/slice-js-developer'));
      await fs.writeFile(
        path.join(tmpDir, '.claude/skills/slice-js-developer/VERSION'),
        'slice-js-developer\nversion: 1.0.0\ntargets: slicejs-web-framework ^3.x\n'
      );
      const skillFindings = await checkSkillVersionDrift({ projectRoot: tmpDir });
      assert.equal(skillFindings.length, 1);
      assert.equal(skillFindings[0].code, 'skill.version-drift');

      // 5. Missing generated types
      await fs.remove(path.join(tmpDir, 'src/slice-build.generated.d.ts'));
      const typesFindings = await checkGeneratedTypesPresence({ projectRoot: tmpDir });
      assert.equal(typesFindings.length, 1);
      assert.equal(typesFindings[0].code, 'types.missing');
    });
  });

  it('allows monorepo/static frontends with src/ and no api/ directory in checkDirectoryStructure', async () => {
    const { checkDirectoryStructure } = await import('../commands/doctor/doctor.js');
    await withTestProject(async (tmpDir) => {
      await fs.remove(path.join(tmpDir, 'api'));
      const res = await checkDirectoryStructure();
      assert.equal(res.pass, true);
      assert.match(res.message, /src\//);
    });
  });
});

describe('Doctor v2 — Deterministic AST & Artifact Fixers (--fix, --dry-run, --only, idempotency)', () => {
  it('applySourcePatches preserves formatting and aborts safely on invalid JS', () => {
    const src = "const a = '/users/:id'; // keep comment\n";
    const res = applySourcePatches(src, [{ start: 10, end: 22, replacement: "'/users/${id}'" }]);
    assert.equal(res.changed, true);
    assert.equal(res.code, "const a = '/users/${id}'; // keep comment\n");
    assert.throws(() => applySourcePatches(src, [{ start: 10, end: 22, replacement: 'const {{{' }]), /unparseable/);
  });

  it('applies AST fixes with --dry-run preview, --only filtering, and strict idempotency', async () => {
    await withTestProject(async (tmpDir) => {
      // Seed routes.js with :param
      const routesPath = path.join(tmpDir, 'src/routes.js');
      await fs.writeFile(
        routesPath,
        `// preserve route comment\nconst routes = [\n  { path: '/users/:id/posts/:postId', component: 'HomeView' }\n];\nexport default routes;\n`
      );

      // Seed AppComponent with unsafe innerHTML = '' and history.replaceState
      const compDir = path.join(tmpDir, 'src/Components/AppComponents/HomeView');
      await fs.ensureDir(compDir);
      const compFile = path.join(compDir, 'HomeView.js');
      await fs.writeFile(
        compFile,
        `export default class HomeView extends HTMLElement {
  constructor(props) {
    super();
    slice.attachTemplate(this);
    slice.controller.setComponentProps(this, props);
  }
  async init() {
    this.$list.innerHTML = '';
    const card = await slice.build('Button', {});
    this.$list.appendChild(card);
    window.history.replaceState({}, '', '/dashboard');
    window.history.pushState({ custom: 1 }, '', '/keep-manual');
  }
  async update() {}
}
customElements.define('slice-home-view', HomeView);
`
      );
      await fs.writeFile(
        path.join(tmpDir, 'src/Components/components.js'),
        `const components = {\n  "Button": "Visual",\n  "HomeView": "AppComponents"\n};\n\nexport default components;\n`
      );

      const findings = [
        { code: 'route.colon-param', file: 'src/routes.js', line: 3 },
        { code: 'component.unsafe-innerhtml-clear', file: 'src/Components/AppComponents/HomeView/HomeView.js', line: 8 },
        { code: 'route.history-bypass', file: 'src/Components/AppComponents/HomeView/HomeView.js', line: 11 }
      ];

      // 1. Dry-run must NOT modify files
      const dry = await runDoctorFixes({ projectRoot: tmpDir, findings, dryRun: true });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.applied.length, 3);
      assert.equal(dry.skipped.length, 1); // custom state object skipped safely
      assert.match(await fs.readFile(routesPath, 'utf8'), /\/users\/:id/);

      // 2. --only filters to one fixer
      const onlyRoutes = await runDoctorFixes({
        projectRoot: tmpDir,
        findings,
        dryRun: false,
        only: 'route.colon-param'
      });
      assert.equal(onlyRoutes.applied.length, 1);
      const updatedRoutes = await fs.readFile(routesPath, 'utf8');
      assert.match(updatedRoutes, /\/\/ preserve route comment/);
      assert.match(updatedRoutes, /'\/users\/\$\{id\}\/posts\/\$\{postId\}'/);
      assert.match(await fs.readFile(compFile, 'utf8'), /this\.\$list\.innerHTML = ''/);

      // 3. Full --fix resolves remaining AST issues
      const full = await runDoctorFixes({ projectRoot: tmpDir, findings, dryRun: false });
      assert.equal(full.applied.length, 2);
      const updatedComp = await fs.readFile(compFile, 'utf8');
      assert.match(updatedComp, /slice\.controller\.destroyByContainer\(this\.\$list\);/);
      assert.match(updatedComp, /this\.\$list\.replaceChildren\(\);/);
      assert.match(updatedComp, /slice\.router\.navigate\('\/dashboard', \{ replace: true \}\)/);
      // Custom history state preserved untouched
      assert.match(updatedComp, /window\.history\.pushState\(\{ custom: 1 \}, '', '\/keep-manual'\)/);

      // 4. Second run is strictly idempotent (zero changes)
      const second = await runDoctorFixes({ projectRoot: tmpDir, findings, dryRun: false });
      assert.equal(second.applied.length, 0);
    }, { visualComponents: ['Button'] });
  });

  it('runDiagnostics supports --format toon, --strict exit code, and --fix end-to-end', async () => {
    await withTestProject(async (tmpDir) => {
      await fs.writeFile(
        path.join(tmpDir, 'src/routes.js'),
        `const routes = [{ path: '/items/:id', component: 'Button' }];\nexport default routes;\n`
      );

      // TOON output + --strict fails because warnings exist
      const strictRun = await captureStdout(() => runDiagnostics({ format: 'toon', strict: true }));
      assert.equal(strictRun.exitCode, 1);
      assert.match(strictRun.stdout, /command: slice doctor/);
      assert.match(strictRun.stdout, /route\.colon-param/);

      // --fix --only route.colon-param fixes routes.js and re-runs diagnostics
      const fixRun = await captureStdout(() => runDiagnostics({
        format: 'json',
        fix: true,
        only: 'route.colon-param'
      }));
      const payload = JSON.parse(fixRun.stdout);
      assert.equal(payload.fixReport.applied.length, 1);
      assert.equal(payload.findings.some((f) => f.code === 'route.colon-param'), false);
    }, { visualComponents: ['Button'] });
  });

  it('checkDuplicateComponentNames flags collisions across categories and registers rule in RULE_CATALOG', async () => {
    const rule = getRule('component.duplicate-name');
    assert.ok(rule, 'component.duplicate-name must exist in RULE_CATALOG');
    assert.equal(rule.severity, 'error');
    assert.equal(rule.blocksBuild, true);

    await withTestProject(async (root) => {
      const cfg = await fs.readJson(path.join(root, 'src', 'sliceConfig.json'));
      // Clean project -> zero duplicate findings
      const clean = await checkDuplicateComponentNames({ projectRoot: root, config: cfg });
      assert.deepEqual(clean, []);

      // Two categories pointing to the exact same path -> not a duplicate
      const samePathCfg = structuredClone(cfg);
      samePathCfg.paths.components.VisualAlias = { path: '/Components/Visual', type: 'Visual' };
      const samePath = await checkDuplicateComponentNames({ projectRoot: root, config: samePathCfg });
      assert.deepEqual(samePath, []);

      // Distinct library category also declaring Button -> blocking error naming both categories
      const dupCfg = structuredClone(cfg);
      dupCfg.paths.components.ChartsVisual = { path: '/Components/Charts/Visual', type: 'Visual' };
      const dupDir = path.join(root, 'src', 'Components', 'Charts', 'Visual', 'Button');
      await fs.ensureDir(dupDir);
      await fs.writeFile(path.join(dupDir, 'Button.js'), 'export default class Button {}\n');
      // Dotfiles and shared helper folders must be ignored
      await fs.ensureDir(path.join(root, 'src', 'Components', 'Visual', 'shared'));
      await fs.ensureDir(path.join(root, 'src', 'Components', 'Charts', 'Visual', 'shared'));

      const findings = await checkDuplicateComponentNames({ projectRoot: root, config: dupCfg });
      assert.equal(findings.length, 1);
      assert.equal(findings[0].code, 'component.duplicate-name');
      assert.equal(findings[0].severity, 'error');
      assert.equal(findings[0].component, 'Button');
      assert.match(findings[0].message, /Visual/);
      assert.match(findings[0].message, /ChartsVisual/);
      assert.match(findings[0].fix, /prefix|rename|reuse/i);
    }, { visualComponents: ['Button'] });
  });
});

describe('Doctor v2 — client.js CLI contract', () => {
  it('registers --format, --fix, --dry-run, --only, --strict, rules, and explain subcommands', async () => {
    const clientSource = await fs.readFile(path.join(CLI_ROOT, 'client.js'), 'utf8');
    assert.match(clientSource, /\.option\("--format <format>"/);
    assert.match(clientSource, /\.option\("--fix"/);
    assert.match(clientSource, /\.option\("--dry-run"/);
    assert.match(clientSource, /\.option\("--only <codes>"/);
    assert.match(clientSource, /\.option\("--strict"/);
    assert.match(clientSource, /doctorCommand[\s\S]*?\.command\("rules"\)/);
    assert.match(clientSource, /doctorCommand[\s\S]*?\.command\("explain <code>"\)/);
  });

  it('executes `slice doctor rules --fixable --format toon` and `slice doctor explain` cleanly via CLI', () => {
    const clientPath = path.join(CLI_ROOT, 'client.js');
    const rulesOut = execFileSync(
      process.execPath,
      [clientPath, 'doctor', 'rules', '--fixable', '--format', 'toon'],
      { encoding: 'utf8', env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1', SLICE_NO_VERSION_CHECK: '1' } }
    );
    assert.match(rulesOut, /^ok: true$/m);
    assert.match(rulesOut, /^command: slice doctor rules$/m);
    assert.match(rulesOut, /^rules\[\d+\]\{code,category,severity,blocksBuild,fixable,summary\}:$/m);
    assert.match(rulesOut, /route\.colon-param,routes,warning,false,ast,/);

    const explainOut = execFileSync(
      process.execPath,
      [clientPath, 'doctor', 'explain', 'route.colon-param', '--format', 'toon'],
      { encoding: 'utf8', env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1', SLICE_NO_VERSION_CHECK: '1' } }
    );
    assert.match(explainOut, /^command: slice doctor explain route\.colon-param$/m);
    assert.match(explainOut, /fixable: ast/);
  });
});
