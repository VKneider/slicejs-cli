import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import { withTestProject } from './helpers/setup.js';
import { auditComponentDetails } from '../commands/utils/componentAudit.js';
import {
  validateProject,
  classifyValidation,
  formatAgenticIssue,
  buildAgenticNextSteps
} from '../commands/utils/ProjectValidation.js';
import runDiagnostics from '../commands/doctor/doctor.js';

describe('componentAudit AST checks for innerHTML clears and route update()', () => {
  test('flags innerHTML = "" in a component that builds Slice children without destroyByContainer', () => {
    const source = [
      'export default class OrdersPage extends HTMLElement {',
      '  async init() {',
      "    const card = await slice.build('Card', {});",
      '    this.$list.innerHTML = "";',
      '    this.$list.appendChild(card);',
      '  }',
      '}'
    ].join('\n');

    const details = auditComponentDetails(source);
    assert.equal(details.unsafeInnerHtmlClears.length, 1);
    assert.deepEqual(details.unsafeInnerHtmlClears[0], { target: 'this.$list', line: 4 });
    assert.equal(details.hasUpdate, false);
    assert.equal(details.hasDynamicWork, true);
    assert.equal(details.isShell, false);
  });

  test('does not flag innerHTML = "" when destroyByContainer(target) or swapChildren(target) exists in the class', () => {
    const source = [
      'export default class DashboardView extends HTMLElement {',
      '  async _rebuild() {',
      '    slice.controller.destroyByContainer(this.$root);',
      '    await this._buildShell();',
      '  }',
      '  async _buildShell() {',
      '    this.$root.innerHTML = "";',
      "    const empty = await slice.build('EmptyState', {});",
      '    this.$root.appendChild(empty);',
      '  }',
      '}'
    ].join('\n');

    const details = auditComponentDetails(source);
    assert.deepEqual(details.unsafeInnerHtmlClears, []);
  });

  test('does not flag innerHTML = "" when component does not call slice.build or uses slice-doctor:ignore', () => {
    const plainDom = [
      'export default class PlainList extends HTMLElement {',
      '  clear() { this.$list.innerHTML = ""; }',
      '}'
    ].join('\n');
    const ignored = [
      'export default class IgnoredView extends HTMLElement {',
      '  async init() {',
      "    await slice.build('Card', {});",
      '    // slice-doctor:ignore',
      '    this.$list.innerHTML = "";',
      '  }',
      '}'
    ].join('\n');

    assert.deepEqual(auditComponentDetails(plainDom).unsafeInnerHtmlClears, []);
    assert.deepEqual(auditComponentDetails(ignored).unsafeInnerHtmlClears, []);
  });
});

describe('ProjectValidation: route.missing-update and component.unsafe-innerhtml-clear', () => {
  test('flags dynamic app-owned leaf route without update() and skips MultiRoute shells and registry components', async () => {
    await withTestProject(async (root) => {
      await fs.ensureDir(path.join(root, 'src', 'Components', 'AppComponents', 'AppShell'));
      await fs.writeFile(
        path.join(root, 'src', 'Components', 'AppComponents', 'AppShell', 'AppShell.js'),
        [
          'export default class AppShell extends HTMLElement {',
          '  async init() {',
          "    const mr = await slice.build('MultiRoute', { routes: [] });",
          '    this.appendChild(mr);',
          '  }',
          '}'
        ].join('\n')
      );

      await fs.ensureDir(path.join(root, 'src', 'Components', 'AppComponents', 'OrdersPage'));
      await fs.writeFile(
        path.join(root, 'src', 'Components', 'AppComponents', 'OrdersPage', 'OrdersPage.js'),
        [
          'export default class OrdersPage extends HTMLElement {',
          '  async init() {',
          "    const btn = await slice.build('Widget', {});",
          "    this.$slot.innerHTML = '';",
          '    this.$slot.appendChild(btn);',
          '  }',
          '}'
        ].join('\n')
      );

      await fs.writeFile(
        path.join(root, 'src', 'Components', 'components.js'),
        'const components = {\n  "Widget": "Visual",\n  "AppShell": "AppComponents",\n  "OrdersPage": "AppComponents"\n};\nexport default components;\n'
      );

      await fs.writeFile(
        path.join(root, 'src', 'routes.js'),
        [
          'const routes = [',
          "  { path: '/', component: 'AppShell' },",
          "  { path: '/orders', component: 'OrdersPage' },",
          "  { path: '/widget', component: 'Widget' }",
          '];',
          'export default routes;'
        ].join('\n')
      );

      const validation = await validateProject({ projectRoot: root });
      const { blocking, advisory } = classifyValidation(validation);

      assert.deepEqual(blocking, []);

      const missingUpdate = advisory.find((i) => i.code === 'route.missing-update');
      assert.ok(missingUpdate, `expected route.missing-update in: ${JSON.stringify(advisory)}`);
      assert.equal(missingUpdate.component, 'OrdersPage');
      assert.equal(missingUpdate.file, 'src/Components/AppComponents/OrdersPage/OrdersPage.js');
      assert.equal(missingUpdate.line, 1);
      assert.match(missingUpdate.fix, /async update\(\)/);

      const innerClear = advisory.find((i) => i.code === 'component.unsafe-innerhtml-clear');
      assert.ok(innerClear, `expected component.unsafe-innerhtml-clear in: ${JSON.stringify(advisory)}`);
      assert.equal(innerClear.component, 'OrdersPage');
      assert.equal(innerClear.line, 4);
      assert.match(innerClear.fix, /destroyByContainer\(this\.\$slot\)/);

      // AppShell (hosts MultiRoute) and Widget (Visual registry) must NOT be flagged for route.missing-update
      assert.ok(!advisory.some((i) => i.code === 'route.missing-update' && i.component === 'AppShell'));
      assert.ok(!advisory.some((i) => i.code === 'route.missing-update' && i.component === 'Widget'));
    }, { visualComponents: ['Widget'] });
  });
});

describe('Agentic diagnostic output (doctor default and --json)', () => {
  test('formatAgenticIssue and buildAgenticNextSteps emit file:line, code, fix, and next steps', () => {
    const blocking = [{
      severity: 'error',
      code: 'prop.invalid-type',
      component: 'Widget',
      prop: 'label',
      file: 'src/Components/Visual/Widget/Widget.js',
      line: 3,
      message: 'unknown type "nope"',
      fix: 'Change static props.label.type to string.'
    }];
    const rendered = formatAgenticIssue(blocking[0]);
    assert.match(rendered, /✖ \[prop\.invalid-type\] src\/Components\/Visual\/Widget\/Widget\.js:3 \(Widget\.label\)/);
    assert.match(rendered, /→ Fix: Change static props\.label\.type to string\./);

    const steps = buildAgenticNextSteps({ blocking, advisory: [] });
    assert.equal(steps.length, 2);
    assert.match(steps[0], /src\/Components\/Visual\/Widget\/Widget\.js:3/);
    assert.match(steps[1], /slice doctor && slice build/);
  });

  test('runDiagnostics prints Actionable findings + How to proceed by default and structured JSON with --json', async () => {
    await withTestProject(async (root) => {
      await fs.writeFile(
        path.join(root, 'src', 'Components', 'Visual', 'Widget', 'Widget.js'),
        "export default class Widget {\n  static props = { label: { type: 'nope' } }\n}\n"
      );

      const logs = [];
      const origLog = console.log;
      const origErr = console.error;
      const origExitCode = process.exitCode;
      console.log = (...args) => logs.push(args.join(' '));
      console.error = (...args) => logs.push(args.join(' '));
      try {
        await runDiagnostics();
        const textOut = logs.join('\n');
        assert.match(textOut, /Actionable findings/);
        assert.match(textOut, /\[prop\.invalid-type\]/);
        assert.match(textOut, /src\/Components\/Visual\/Widget\/Widget\.js/);
        assert.match(textOut, /→ Fix:/);
        assert.match(textOut, /How to proceed/);
        assert.equal(process.exitCode, 1);

        logs.length = 0;
        process.exitCode = 0;
        await runDiagnostics({ json: true });
        const parsed = JSON.parse(logs.join('\n'));
        assert.equal(parsed.ok, false);
        assert.ok(parsed.findings.some((f) => f.code === 'prop.invalid-type' && f.file === 'src/Components/Visual/Widget/Widget.js'));
        assert.ok(Array.isArray(parsed.nextSteps) && parsed.nextSteps.length > 0);
      } finally {
        console.log = origLog;
        console.error = origErr;
        process.exitCode = origExitCode;
      }
    }, { visualComponents: ['Widget'] });
  });
});
