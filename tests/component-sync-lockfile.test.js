import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import {
  buildCompactDiffPreview,
  classifyComponentSyncState,
  computeContentHash,
  hashBufferNormalized,
  LOCKFILE_NAME
} from '../commands/utils/componentLockfile.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, '../client.js');

async function runCli(args, cwd, extraEnv = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1', CI: '1', ...extraEnv }
    });
    return { status: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    return {
      status: err.code ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || '')
    };
  }
}

async function createMinimalProject() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-sync-lock-'));
  await fs.ensureDir(path.join(root, 'src', 'Components', 'Visual'));
  await fs.ensureDir(path.join(root, 'src', 'Components', 'Service'));
  await fs.ensureDir(path.join(root, 'api'));
  await fs.writeJson(path.join(root, 'package.json'), { name: 'sync-demo', type: 'module', scripts: {} });
  await fs.writeJson(path.join(root, 'src', 'sliceConfig.json'), {
    paths: {
      components: {
        Visual: { path: '/Components/Visual', type: 'Visual' },
        Service: { path: '/Components/Service', type: 'Service' }
      }
    }
  });
  await fs.writeFile(
    path.join(root, 'src', 'Components', 'components.js'),
    'const components = {};\n\nexport default components;\n',
    'utf8'
  );
  return root;
}

function buildManifest(state) {
  const components = {};
  for (const [key, entry] of Object.entries(state.components)) {
    const [category, name] = key.split('/');
    const fileHashes = {};
    for (const [fileName, content] of Object.entries(entry.files)) {
      const rel = `${category}/${name}/${fileName}`;
      fileHashes[rel] = hashBufferNormalized(Buffer.from(content, 'utf8'), fileName);
    }
    components[key] = {
      name,
      category,
      files: Object.keys(entry.files).sort(),
      sharedFiles: [],
      fileHashes,
      contentHash: computeContentHash(fileHashes),
      lastChanged: entry.recentChanges[0] || null,
      recentChanges: entry.recentChanges
    };
  }
  return {
    schemaVersion: 1,
    catalog: 'slicejs-components',
    version: state.version,
    revision: 'master',
    commit: state.commit,
    components
  };
}

test('componentLockfile classifies all 5 sync states and builds compact diff previews', () => {
  const h1 = hashBufferNormalized(Buffer.from('const a = 1;\n', 'utf8'), 'A.js');
  const h1Crlf = hashBufferNormalized(Buffer.from('const a = 1;\r\n', 'utf8'), 'A.js');
  const h2 = hashBufferNormalized(Buffer.from('const a = 2;\n', 'utf8'), 'A.js');
  const h3 = hashBufferNormalized(Buffer.from('const a = 3;\n', 'utf8'), 'A.js');
  assert.equal(h1, h1Crlf);

  const mk = (hash, hasLocalMarker = false) => ({
    fileHashes: { 'Visual/A/A.js': hash },
    contentHash: computeContentHash({ 'Visual/A/A.js': hash }),
    missingFiles: [],
    hasLocalMarker
  });

  assert.equal(classifyComponentSyncState({ local: mk(h1), lockEntry: mk(h1), upstream: mk(h1) }).status, 'up-to-date');
  assert.equal(classifyComponentSyncState({ local: mk(h1), lockEntry: mk(h1), upstream: mk(h2) }).status, 'update-available');
  assert.equal(classifyComponentSyncState({ local: mk(h2, true), lockEntry: mk(h1), upstream: mk(h1) }).status, 'local-modified');
  assert.equal(classifyComponentSyncState({ local: mk(h2, true), lockEntry: mk(h1), upstream: mk(h3) }).status, 'conflict');
  assert.equal(classifyComponentSyncState({ local: mk(h1), lockEntry: null, upstream: mk(h2) }).status, 'diverged');

  const diff = buildCompactDiffPreview('line1\nold\nline3', 'line1\nnew\nline3');
  assert.deepEqual(diff.lines, ['- L2: old', '+ L2: new']);
  assert.equal(diff.omitted, 0);
});

test('E2E: slice get writes lockfile; sync --check, --diff, -y (preserve), --force (overwrite), and 404 fallback', async () => {
  const state = {
    version: '2.0.0',
    commit: 'aaa1111',
    serveManifest: true,
    components: {
      'Visual/Button': {
        files: {
          'Button.js': 'export default class Button extends HTMLElement { version() { return 1; } }\ncustomElements.define("slice-button", Button);\n',
          'Button.html': '<button></button>\n',
          'Button.css': 'slice-button { display: inline-flex; }\n'
        },
        recentChanges: [{ commit: 'aaa1111', date: '2026-12-01', subject: 'feat(Button): initial' }]
      },
      'Visual/Card': {
        files: {
          'Card.js': 'export default class Card extends HTMLElement { version() { return 1; } }\ncustomElements.define("slice-card", Card);\n',
          'Card.html': '<div></div>\n',
          'Card.css': 'slice-card { display: block; }\n'
        },
        recentChanges: [{ commit: 'aaa1111', date: '2026-12-01', subject: 'feat(Card): initial' }]
      }
    }
  };

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/src/Components/components.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('const components = {\n  "Button": "Visual",\n  "Card": "Visual"\n};\nexport default components;\n');
      return;
    }
    if (urlPath === '/agent/registry-manifest.json') {
      if (!state.serveManifest) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildManifest(state)));
      return;
    }
    const match = urlPath.match(/^\/src\/Components\/(Visual|Service)\/([^/]+)\/(.+)$/);
    if (match) {
      const key = `${match[1]}/${match[2]}`;
      const content = state.components[key]?.files?.[match[3]];
      if (content !== undefined) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(content);
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    SLICE_COMPONENTS_REPO_BASE_URL: `${base}/src/Components`,
    SLICE_COMPONENTS_REGISTRY_URL: `${base}/src/Components/components.js`,
    SLICE_COMPONENTS_REGISTRY_MANIFEST_URL: `${base}/agent/registry-manifest.json`
  };

  const root = await createMinimalProject();
  try {
    // 1. Install Button & Card via `slice get --json` -> writes slice-components.lock.json
    const getRes = await runCli(['get', 'Button', 'Card', '--json'], root, env);
    assert.equal(getRes.status, 0, getRes.stderr + getRes.stdout);
    const getJson = JSON.parse(getRes.stdout);
    assert.equal(getJson.ok, true);
    assert.deepEqual(getJson.data.installed.sort(), ['Button', 'Card']);

    const lock = await fs.readJson(path.join(root, LOCKFILE_NAME));
    assert.equal(lock.schemaVersion, 1);
    assert.equal(lock.registryVersion, '2.0.0');
    assert.ok(lock.components['Visual/Button']?.contentHash);
    assert.ok(lock.components['Visual/Card']?.contentHash);

    // 2. Immediately check -> both up-to-date
    const checkClean = await runCli(['sync', '--check', '--json'], root, env);
    assert.equal(checkClean.status, 0, checkClean.stderr);
    const checkCleanJson = JSON.parse(checkClean.stdout);
    assert.equal(checkCleanJson.ok, true);
    assert.equal(checkCleanJson.data.counts.upToDate, 2);
    assert.equal(checkCleanJson.findings.length, 0);

    // 3. Simulate upstream update to both Button & Card + local customization to Card
    state.version = '2.1.0';
    state.commit = 'bbb2222';
    state.components['Visual/Button'].files['Button.js'] =
      'export default class Button extends HTMLElement { version() { return 2; } }\ncustomElements.define("slice-button", Button);\n';
    state.components['Visual/Button'].recentChanges.unshift({
      commit: 'bbb2222',
      date: '2026-12-14',
      subject: 'feat(Button): add loading state'
    });
    state.components['Visual/Card'].files['Card.js'] =
      'export default class Card extends HTMLElement { version() { return 2; } }\ncustomElements.define("slice-card", Card);\n';
    state.components['Visual/Card'].recentChanges.unshift({
      commit: 'bbb2222',
      date: '2026-12-14',
      subject: 'fix(Card): improve padding'
    });

    const localCardPath = path.join(root, 'src', 'Components', 'Visual', 'Card', 'Card.js');
    await fs.writeFile(
      localCardPath,
      '// slice-local: keep custom brand border\nexport default class Card extends HTMLElement { version() { return 99; } }\ncustomElements.define("slice-card", Card);\n',
      'utf8'
    );

    // 4. `slice sync --check --json` classifies Button = update-available, Card = conflict
    const checkUpdates = await runCli(['sync', '--check', '--json'], root, env);
    assert.equal(checkUpdates.status, 0, checkUpdates.stderr);
    const checkJson = JSON.parse(checkUpdates.stdout);
    assert.equal(checkJson.data.counts.updatesAvailable, 1);
    assert.equal(checkJson.data.counts.conflicts, 1);
    const buttonEntry = checkJson.data.components.find((c) => c.name === 'Button');
    const cardEntry = checkJson.data.components.find((c) => c.name === 'Card');
    assert.equal(buttonEntry.status, 'update-available');
    assert.equal(buttonEntry.lastChanged.subject, 'feat(Button): add loading state');
    assert.equal(cardEntry.status, 'conflict');
    assert.equal(cardEntry.hasLocalMarker, true);

    // 5. `slice sync --diff Card --json` returns file diff preview + recentChanges
    const diffRes = await runCli(['sync', '--diff', 'Card', '--json'], root, env);
    assert.equal(diffRes.status, 0, diffRes.stderr);
    const diffJson = JSON.parse(diffRes.stdout);
    assert.equal(diffJson.ok, true);
    assert.equal(diffJson.data.components.length, 1);
    assert.equal(diffJson.data.components[0].name, 'Card');
    assert.ok(diffJson.data.components[0].diffs[0].preview.length > 0);
    assert.equal(diffJson.data.components[0].recentChanges[0].subject, 'fix(Card): improve padding');

    // 6. `slice sync -y --json` updates Button cleanly AND preserves Card's local edit!
    const safeSync = await runCli(['sync', '-y', '--json'], root, env);
    assert.equal(safeSync.status, 0, safeSync.stderr);
    const safeJson = JSON.parse(safeSync.stdout);
    assert.equal(safeJson.ok, true);
    assert.deepEqual(safeJson.data.updated, ['Button']);
    assert.equal(safeJson.data.preserved.length, 1);
    assert.equal(safeJson.data.preserved[0].name, 'Card');
    assert.ok(safeJson.findings.some((f) => f.code === 'sync.local-modifications-preserved'));

    const buttonDisk = await fs.readFile(path.join(root, 'src', 'Components', 'Visual', 'Button', 'Button.js'), 'utf8');
    const cardDisk = await fs.readFile(localCardPath, 'utf8');
    assert.match(buttonDisk, /return 2;/, 'Button must be updated to v2');
    assert.match(cardDisk, /slice-local: keep custom brand border/, 'Card local edit must be preserved on -y');

    // 7. `slice sync --force --json` overwrites Card too and updates lockfile
    const forceSync = await runCli(['sync', '--force', '--json'], root, env);
    assert.equal(forceSync.status, 0, forceSync.stderr);
    const forceJson = JSON.parse(forceSync.stdout);
    assert.equal(forceJson.ok, true);
    assert.deepEqual(forceJson.data.updated, ['Card']);
    assert.deepEqual(forceJson.data.upToDate, ['Button']);

    const cardAfterForce = await fs.readFile(localCardPath, 'utf8');
    assert.match(cardAfterForce, /return 2;/, 'Card must be overwritten under --force');

    const checkFinal = await runCli(['sync', '--check', '--json'], root, env);
    assert.equal(JSON.parse(checkFinal.stdout).data.counts.upToDate, 2);

    // 8. Manifest 404 fallback: `--check` reports registry.manifest-unavailable, `--force` still works
    state.serveManifest = false;
    const checkNoManifest = await runCli(['sync', '--check', '--json'], root, env);
    assert.equal(checkNoManifest.status, 1);
    assert.equal(JSON.parse(checkNoManifest.stdout).findings[0].code, 'registry.manifest-unavailable');

    const legacySync = await runCli(['sync', '--force', '--json'], root, env);
    assert.equal(legacySync.status, 0, legacySync.stderr);
    assert.equal(JSON.parse(legacySync.stdout).ok, true);
  } finally {
    await fs.remove(root);
    server.close();
  }
});
