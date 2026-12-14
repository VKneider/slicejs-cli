import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import Print from '../commands/Print.js';
import { findUnscopedSelectors } from '../commands/utils/cssScope.js';
import { extractStaticPropsFromSource } from '../commands/types/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, '../client.js');

async function createMinimalProject() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-agentic-cli-'));
  await fs.writeJson(path.join(root, 'package.json'), {
    name: 'agentic-test-app',
    version: '1.0.0',
    type: 'module'
  }, { spaces: 2 });
  await fs.ensureDir(path.join(root, 'src', 'Components', 'AppComponents', 'HomePage'));
  await fs.ensureDir(path.join(root, 'src', 'App'));
  await fs.ensureDir(path.join(root, 'api'));
  await fs.writeFile(path.join(root, 'api', 'index.js'), 'export default {};\n');
  await fs.writeFile(path.join(root, 'src', 'App', 'index.html'), '<!doctype html><html><body></body></html>\n');
  await fs.writeFile(path.join(root, 'src', 'App', 'index.js'), 'export default {};\n');
  await fs.writeFile(path.join(root, 'src', 'routes.js'), 'export default [{ path: "/", component: "HomePage" }];\n');
  await fs.writeJson(path.join(root, 'src', 'sliceConfig.json'), {
    server: { port: 3001, host: 'localhost' },
    paths: {
      components: {
        AppComponents: { path: '/Components/AppComponents', type: 'Visual' }
      },
      themes: '/Themes',
      styles: '/Styles',
      routesFile: '/routes.js'
    }
  }, { spaces: 2 });
  await fs.writeFile(
    path.join(root, 'src', 'Components', 'components.js'),
    'const components = {\n  "HomePage": "AppComponents"\n};\nexport default components;\n'
  );
  await fs.writeFile(
    path.join(root, 'src', 'Components', 'AppComponents', 'HomePage', 'HomePage.js'),
    [
      'const SIZES = Object.freeze(["sm", "md", "lg"]);',
      'export default class HomePage extends HTMLElement {',
      '  static props = {',
      '    size: { type: "string", default: "md", allowedValues: SIZES }',
      '  };',
      '  async init() {}',
      '  async update() {}',
      '}',
      'customElements.define("slice-homepage", HomePage);'
    ].join('\n')
  );
  await fs.writeFile(
    path.join(root, 'src', 'Components', 'AppComponents', 'HomePage', 'HomePage.html'),
    '<div>Home</div>\n'
  );
  await fs.writeFile(
    path.join(root, 'src', 'Components', 'AppComponents', 'HomePage', 'HomePage.css'),
    'slice-homepage { display: block; }\n'
  );
  return root;
}

function runCli(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1', CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || '')
    };
  }
}

test('Print.warning writes to stderr rather than stdout so JSON pipelines stay clean', () => {
  const origLog = console.log;
  const origErr = console.error;
  const logs = [];
  const errs = [];
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errs.push(args.join(' '));
  try {
    Print.warning('watch out');
    Print.serverStatus('error', 'boom');
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  assert.equal(logs.length, 0);
  assert.equal(errs.length, 2);
  assert.match(errs[0], /watch out/);
  assert.match(errs[1], /boom/);
});

test('cssScope recognizes theme-prefixed and functional :is()/:where() component selectors as scoped', () => {
  const css = `
    html[data-slice-theme='Dark'] slice-landingview .story-panel.is-after { color: #fff; }
    html[data-slice-theme='light'] slice-landingview, slice-landingview .card { display: grid; }
    slice-landingview .item > :is(p, ul, ol, pre) { margin: 0; }
    slice-landingview :where(.a, .b):not(.c, .d) { color: inherit; }
    .unscoped-global { margin: 0; }
  `;
  const unscoped = findUnscopedSelectors(css, 'slice-landingview');
  assert.deepEqual(unscoped, ['.unscoped-global']);
});

test('extractStaticPropsFromSource preserves default values when includeDefault is true', () => {
  const src = `
    const TONES = ['info', 'danger'];
    export default class Badge extends HTMLElement {
      static props = {
        tone: { type: ['string', 'object'], default: 'info', allowedValues: TONES }
      };
    }
  `;
  const withoutDefault = extractStaticPropsFromSource(src, '/tmp/Badge.js');
  assert.equal('default' in withoutDefault.tone, false);

  const withDefault = extractStaticPropsFromSource(src, '/tmp/Badge.js', new Map(), { includeDefault: true });
  assert.equal(withDefault.tone.default, 'info');
  assert.deepEqual(withDefault.tone.type, ['string', 'object']);
  assert.deepEqual(withDefault.tone.allowedValues, ['info', 'danger']);
});

test('slice types generate --json emits unified DiagnosticReporter envelope on stdout', async () => {
  const root = await createMinimalProject();
  try {
    const res = runCli(['types', 'generate', '--json'], root);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, 'slice types generate');
    assert.deepEqual(parsed.summary, { errors: 0, warnings: 0 });
    assert.ok(Array.isArray(parsed.findings));
    assert.ok(Array.isArray(parsed.nextSteps));
    assert.equal(parsed.data.componentsProcessed, 1);
    assert.equal(parsed.data.outputPath, 'src/slice-build.generated.d.ts');
  } finally {
    await fs.remove(root);
  }
});

test('slice docs generate --json emits unified envelope without stdout noise', async () => {
  const root = await createMinimalProject();
  try {
    const res = runCli(['docs', 'generate', 'agents', '--json'], root);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, 'slice docs generate agents');
    assert.equal(parsed.summary.errors, 0);
    assert.ok(Array.isArray(parsed.data.written));
    assert.ok(parsed.data.written.includes('AGENTS.md'));
  } finally {
    await fs.remove(root);
  }
});

test('slice component create/delete --json produce valid unified JSON and sync components.js', async () => {
  const root = await createMinimalProject();
  try {
    const created = runCli(['component', 'create', 'MetricCard', '-c', 'AppComponents', '--json'], root);
    assert.equal(created.status, 0, created.stderr);
    const createdJson = JSON.parse(created.stdout);
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.command, 'slice component create');
    assert.equal(createdJson.data.name, 'MetricCard');
    assert.equal(createdJson.data.files.length, 3);

    const dup = runCli(['component', 'create', 'MetricCard', '-c', 'AppComponents', '--json'], root);
    assert.equal(dup.status, 1);
    const dupJson = JSON.parse(dup.stdout);
    assert.equal(dupJson.ok, false);
    assert.equal(dupJson.findings[0].code, 'component.already-exists');
    assert.match(dupJson.findings[0].fix, /slice component delete MetricCard/);

    const deleted = runCli(['component', 'delete', 'MetricCard', '-c', 'AppComponents', '-y', '--json'], root);
    assert.equal(deleted.status, 0, deleted.stderr);
    const deletedJson = JSON.parse(deleted.stdout);
    assert.equal(deletedJson.ok, true);
    assert.equal(deletedJson.command, 'slice component delete');
    assert.equal(deletedJson.data.name, 'MetricCard');
  } finally {
    await fs.remove(root);
  }
});

test('slice build --json blocks cleanly with unified JSON on invalid routes.js and --preview conflict', async () => {
  const root = await createMinimalProject();
  try {
    const conflict = runCli(['build', '--preview', '--json'], root);
    assert.equal(conflict.status, 1);
    const conflictJson = JSON.parse(conflict.stdout);
    assert.equal(conflictJson.ok, false);
    assert.equal(conflictJson.findings[0].code, 'build.invalid-flag-combination');

    // Syntax error in routes.js triggers a blocking pre-flight error in --json mode
    await fs.writeFile(path.join(root, 'src', 'routes.js'), 'export default [{{ broken syntax;\n');
    const blocked = runCli(['build', '--json'], root);
    assert.equal(blocked.status, 1);
    const blockedJson = JSON.parse(blocked.stdout);
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.command, 'slice build');
    assert.ok(blockedJson.summary.errors >= 1);
    assert.ok(blockedJson.nextSteps.length >= 1);
  } finally {
    await fs.remove(root);
  }
});

test('slice translator init --json and slice version --json emit unified envelopes', async () => {
  const root = await createMinimalProject();
  try {
    const tr = runCli(['translator', 'init', '--locales', 'en,es', '--json'], root);
    assert.equal(tr.status, 0, tr.stderr);
    const trJson = JSON.parse(tr.stdout);
    assert.equal(trJson.ok, true);
    assert.equal(trJson.command, 'slice translator init');
    assert.deepEqual(trJson.data.locales, ['en', 'es']);

    const ver = runCli(['version', '--json', '--offline'], root);
    assert.equal(ver.status, 0, ver.stderr);
    const verJson = JSON.parse(ver.stdout);
    assert.equal(verJson.ok, true);
    assert.equal(verJson.command, 'slice version');
    assert.deepEqual(verJson.summary, { errors: 0, warnings: 0 });
    assert.ok(verJson.data.cli);
    assert.ok(verJson.cli);
  } finally {
    await fs.remove(root);
  }
});

test('P2 polish: init --json, docs error envelope, and single startServer error without duplication', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-p2-polish-'));
  try {
    // 1. init --json without -y fails with structured JSON cli.non-interactive
    const nonInteractive = runCli(['init', 'demo-app', '--json'], root);
    assert.equal(nonInteractive.status, 1);
    const nonIntJson = JSON.parse(nonInteractive.stdout);
    assert.equal(nonIntJson.ok, false);
    assert.equal(nonIntJson.command, 'slice init');
    assert.equal(nonIntJson.findings[0].code, 'cli.non-interactive');
    assert.match(nonIntJson.findings[0].fix, /slice init demo-app -y --json/);

    // 2. init --json with unsupported --pm
    const badPm = runCli(['init', 'demo-app', '-y', '--pm', 'bogus', '--json'], root);
    assert.equal(badPm.status, 1);
    const badPmJson = JSON.parse(badPm.stdout);
    assert.equal(badPmJson.ok, false);
    assert.equal(badPmJson.findings[0].code, 'init.unsupported-pm');

    // 3. init --json on non-empty target directory
    const existingDir = path.join(root, 'occupied');
    await fs.ensureDir(existingDir);
    await fs.writeFile(path.join(existingDir, 'keep.txt'), 'hi', 'utf8');
    const occupied = runCli(['init', 'occupied', '-y', '--json'], root);
    assert.equal(occupied.status, 1);
    const occupiedJson = JSON.parse(occupied.stdout);
    assert.equal(occupiedJson.ok, false);
    assert.equal(occupiedJson.findings[0].code, 'init.dir-not-empty');

    // 4. docs list with invalid source emits agentic JSON error
    const badDocs = runCli(['docs', 'list', '--source', 'bogus', '--json'], root);
    assert.equal(badDocs.status, 1);
    const badDocsJson = JSON.parse(badDocs.stdout);
    assert.equal(badDocsJson.ok, false);
    assert.equal(badDocsJson.command, 'slice docs list');
    assert.equal(badDocsJson.findings[0].code, 'docs.invalid-source');
    assert.match(badDocsJson.findings[0].fix, /--source/);

    // 5. dev outside a Slice project emits one structured error (no duplicate Print.error)
    const devOutside = runCli(['dev', '--no-hmr'], root);
    assert.equal(devOutside.status, 1);
    assert.match(devOutside.stderr, /\[server\.missing-project\]/);
    assert.match(devOutside.stderr, /→ Fix:/);
    const errorMatches = devOutside.stderr.match(/Failed to start development server/g) || [];
    assert.equal(errorMatches.length, 1, `Expected single error message, got:\n${devOutside.stderr}`);
  } finally {
    await fs.remove(root);
  }
});
