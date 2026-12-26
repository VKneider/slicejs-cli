import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, '../client.js');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function buildBlockHeavyImportsHook() {
  const hook = `
    import { register } from 'node:module';
    const forbidden = ['esbuild', '@babel/parser', 'terser', 'chokidar', 'inquirer', 'commands/build/build.js', 'commands/docs/index.js'];
    const loader = \`export async function resolve(specifier, context, nextResolve) {
      const normalized = specifier.replace(/\\\\\\\\/g, '/');
      for (const bad of \${JSON.stringify(forbidden)}) {
        if (normalized === bad || normalized.includes('/' + bad) || normalized.endsWith(bad)) {
          throw new Error('Forbidden heavy import on lean CLI path: ' + specifier);
        }
      }
      return nextResolve(specifier, context);
    }\`;
    register('data:text/javascript,' + encodeURIComponent(loader));
  `;
  return `data:text/javascript;base64,${Buffer.from(hook).toString('base64')}`;
}

test('client.js lazy-loads heavy command modules so lightweight commands never load build/AST/watcher deps', () => {
  const res = spawnSync(
    process.execPath,
    ['--import', buildBlockHeavyImportsHook(), CLI_ENTRY, '--help'],
    {
      encoding: 'utf8',
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1', SLICE_NO_VERSION_CHECK: '1' }
    }
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Usage: slice/);
});

test('slice start runs production api/index.js in-process (same PID), works without src/, and loads no heavy CLI deps', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slice-start-inproc-'));
  let child = null;

  try {
    fs.mkdirSync(path.join(root, 'api'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist', 'bundles'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'bundles', 'bundle.config.json'), JSON.stringify({ production: true }));
    fs.writeFileSync(
      path.join(root, 'api', 'index.js'),
      `
import http from 'node:http';
const port = Number(process.env.PORT || 3001);
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    pid: process.pid,
    nodeEnv: process.env.NODE_ENV,
    hasProdFlag: process.argv.includes('--production'),
    cwd: process.cwd()
  }));
});
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
`
    );

    const port = await findFreePort();
    let output = '';
    child = spawn(
      process.execPath,
      ['--import', buildBlockHeavyImportsHook(), CLI_ENTRY, 'start', '--port', String(port)],
      {
        cwd: root,
        env: {
          ...process.env,
          INIT_CWD: root,
          SLICE_NO_LOCAL_DELEGATION: '1',
          SLICE_NO_VERSION_CHECK: '1',
          NO_COLOR: '1'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    child.stdout.on('data', (d) => { output += d.toString(); });
    child.stderr.on('data', (d) => { output += d.toString(); });

    const deadline = Date.now() + 10000;
    let payload = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        assert.fail(`slice start exited early (${child.exitCode}):\n${output}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          payload = await res.json();
          break;
        }
      } catch {
        /* intentional: retry until listening */
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.ok(payload, `Server did not respond in time:\n${output}`);
    assert.equal(payload.pid, child.pid, 'slice start must run api/index.js inside the same Node process (no extra CLI parent)');
    assert.equal(payload.nodeEnv, 'production');
    assert.equal(payload.hasProdFlag, true);
    assert.equal(fs.realpathSync(payload.cwd), fs.realpathSync(root));
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      try {
        child.kill('SIGKILL');
      } catch {
        /* intentional: test cleanup */
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
