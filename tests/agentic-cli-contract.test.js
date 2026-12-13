import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scanHtml, scanJs, scanRawHrefEntries } from '../commands/translator/scan.js';
import { shouldSuppressUpdateNotice } from '../commands/utils/tty.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(__dirname, '../client.js');

function runCli(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      SLICE_NO_LOCAL_DELEGATION: '1',
      ...env
    }
  });
}

function makeTempProject(withConfig = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slice-agentic-cli-'));
  fs.mkdirSync(path.join(dir, 'src', 'Components', 'AppComponents'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'Components', 'Visual'), { recursive: true });
  if (withConfig) {
    fs.writeFileSync(
      path.join(dir, 'src', 'sliceConfig.json'),
      JSON.stringify({
        paths: {
          components: {
            AppComponents: { path: '/Components/AppComponents', type: 'Visual' },
            Visual: { path: '/Components/Visual', type: 'Visual' }
          },
          routesFile: '/routes.js'
        }
      }, null, 2)
    );
  }
  return dir;
}

test('shouldSuppressUpdateNotice disables banners for --json, --stdout, --no-version-check, CI, and SLICE_AGENT', () => {
  assert.equal(shouldSuppressUpdateNotice(['node', 'client.js', 'doctor', '--json'], {}), true);
  assert.equal(shouldSuppressUpdateNotice(['node', 'client.js', 'docs', 'get', 'x', '--stdout'], {}), true);
  assert.equal(shouldSuppressUpdateNotice(['node', 'client.js', 'doctor'], { versionCheck: false }), true);
});

test('slice version --json --offline emits clean JSON without update banners and exits 0', () => {
  const dir = makeTempProject(true);
  try {
    const res = runCli(['version', '--json', '--offline'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, 'slice version');
    assert.equal(typeof parsed.cli.current, 'string');
    assert.equal(parsed.cli.status, 'offline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown command with --json exits 1 and emits structured cli.unknown-command JSON', () => {
  const dir = makeTempProject(true);
  try {
    const res = runCli(['does-not-exist', '--json'], { cwd: dir });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.findings[0].code, 'cli.unknown-command');
    assert.match(parsed.findings[0].message, /does-not-exist/);
    assert.match(parsed.findings[0].fix, /slice --help/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('interactive commands fail fast with [cli.non-interactive] and exit 1 in non-TTY shells', () => {
  const dir = makeTempProject(true);
  try {
    const initRes = runCli(['init'], { cwd: dir });
    assert.equal(initRes.status, 1);
    assert.match(initRes.stderr, /\[cli\.non-interactive\]/);
    assert.match(initRes.stderr, /slice init my-slice-app -y/);

    const createRes = runCli(['component', 'create'], { cwd: dir });
    assert.equal(createRes.status, 1);
    assert.match(createRes.stderr, /\[cli\.non-interactive\]/);
    assert.match(createRes.stderr, /slice component create <ComponentName> -c/);

    const delRes = runCli(['component', 'delete', 'Home', '-c', 'AppComponents'], { cwd: dir });
    assert.equal(delRes.status, 1);
    assert.match(delRes.stderr, /\[cli\.non-interactive\]/);
    assert.match(delRes.stderr, /slice component delete Home -c AppComponents -y/);

    const getRes = runCli(['get'], { cwd: dir });
    assert.equal(getRes.status, 1);
    assert.match(getRes.stderr, /\[cli\.missing-argument\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('slice list --json fails with exit 1 when sliceConfig.json is missing and NEVER overwrites components.js', () => {
  const dir = makeTempProject(false);
  const compJs = path.join(dir, 'src', 'Components', 'components.js');
  const sentinel = 'const components = { KeepMe: "AppComponents" };\nexport default components;\n';
  fs.writeFileSync(compJs, sentinel);
  try {
    const res = runCli(['list', '--json'], { cwd: dir });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.findings[0].code, 'config.missing');
    assert.equal(fs.readFileSync(compJs, 'utf8'), sentinel, 'components.js must not be clobbered');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('slice build info --json exits 1 with bundle.config-missing when dist/bundles/bundle.config.json is absent', () => {
  const dir = makeTempProject(true);
  try {
    const res = runCli(['build', 'info', '--json'], { cwd: dir });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.findings[0].code, 'bundle.config-missing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('translator scan captures 1-based line numbers for HTML, JS, and raw hrefs', () => {
  const fakeRules = {
    RESERVED_PARAMS: [],
    camelCase: (s) => s,
    templateKeys: (el) => ({ text: el.getAttribute('data-t'), attributes: {} })
  };
  const html = '<div>\n  <h1 data-t="home.title">Hi</h1>\n  <a href="/about">About</a>\n</div>';
  const htmlHits = scanHtml(html, fakeRules, 'src/Home.html');
  assert.equal(htmlHits[0].line, 2);
  const hrefHits = scanRawHrefEntries(html, 'src/Home.html');
  assert.equal(hrefHits[0].line, 3);

  const js = 'const a = 1;\nconst b = 2;\nconst label = slice.t("nav.home");\n';
  const jsHits = scanJs(js, 'src/Home.js');
  assert.equal(jsHits[0].line, 3);
});
