// commands/startServer/startServer.js - Lean server launcher (single-process production, isolated dev tasks)

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Print from '../Print.js';
import { getApiPath, getSrcPath, getDistPath, getPath, getProjectRoot } from '../utils/PathHelper.js';
import { loadConfigSync } from '../utils/loadConfig.js';
import { reportAgenticError } from '../utils/DiagnosticReporter.js';

const CLI_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client.js');

function createServerError(message, { code = 'server.start-failed', file = null, fix = null } = {}) {
  const err = new Error(message);
  err.code = code;
  err.file = file;
  err.fix = fix;
  return err;
}

/**
 * Checks if a port is available
 */
async function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = createServer();

    server.once('error', () => {
      resolve(false);
    });

    server.once('listening', () => {
      server.close();
      resolve(true);
    });

    server.listen(port);
  });
}

/**
 * Checks if a production build exists
 */
async function checkProductionBuild() {
  const distDir = getDistPath(import.meta.url);
  const bundleConfigPath = getPath(import.meta.url, 'dist', 'bundles', 'bundle.config.json');
  return fs.existsSync(distDir) && fs.existsSync(bundleConfigPath);
}

/**
 * Checks if the development structure exists
 */
async function checkDevelopmentStructure() {
  const srcDir = getSrcPath(import.meta.url);
  const apiDir = getApiPath(import.meta.url);

  return fs.existsSync(srcDir) && fs.existsSync(apiDir);
}

/**
 * Checks if a project can run in production mode (`api/` plus either `dist/` or `src/`).
 */
function checkProductionStructure() {
  const apiDir = getApiPath(import.meta.url);
  const distDir = getDistPath(import.meta.url);
  const srcDir = getSrcPath(import.meta.url);
  return fs.existsSync(apiDir) && (fs.existsSync(distDir) || fs.existsSync(srcDir));
}

/**
 * Lightweight check for the Slice documentation scaffold without importing
 * the AST/types/diagram pipeline into a long-lived process.
 */
function hasDocsScaffoldFast(projectRoot) {
  const rootAgents = path.join(projectRoot, 'AGENTS.md');
  if (fs.existsSync(rootAgents)) {
    try {
      const content = fs.readFileSync(rootAgents, 'utf8');
      if (content.includes('<!-- slice:generated:categories:start -->')) return true;
    } catch {
      /* intentional: non-critical scaffold probe */
    }
  }
  return fs.existsSync(path.join(projectRoot, 'docs', 'events', 'index.md'));
}

/**
 * Runs a heavy one-shot CLI subcommand (`build`, `docs generate`) in an isolated
 * short-lived Node process so its build/AST memory is immediately returned to the OS.
 */
function runCliSubcommand(args, projectRoot, { inheritStdio = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: projectRoot,
      env: {
        ...process.env,
        INIT_CWD: projectRoot,
        SLICE_NO_LOCAL_DELEGATION: '1',
        SLICE_NO_VERSION_CHECK: '1'
      },
      stdio: inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    if (!inheritStdio && child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }

    child.on('error', reject);
    child.on('exit', (code) => {
      resolve({ code: code ?? 1, stderr: stderr.trim() });
    });
  });
}

/**
 * Push a live-reload / CSS hot-swap event to the running local dev server.
 * Silently ignores connection errors (e.g. mid-restart) so the watcher never crashes.
 */
function notifyDevServer(port, token, payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload || {});
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/@slice-hmr/notify',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(token ? { 'x-slice-hmr-token': token } : {})
        },
        timeout: 1500
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.write(body);
    req.end();
  });
}

/**
 * Runs the production server directly inside the current Node process so `slice start`
 * does not keep a second idle CLI parent process resident in memory.
 */
async function startProductionInProcess(port, projectRoot) {
  const apiIndexPath = getApiPath(import.meta.url, 'index.js');

  if (!fs.existsSync(apiIndexPath)) {
    throw createServerError(`Server file not found: ${apiIndexPath}`, {
      code: 'server.missing-entrypoint',
      file: 'api/index.js',
      fix: 'Create api/index.js or scaffold a project with "slice init <name> -y".'
    });
  }

  Print.serverStatus('starting', 'Starting server...');

  process.env.NODE_ENV = 'production';
  process.env.PORT = String(port);
  process.env.SLICE_DEV_HMR = '0';
  process.env.SLICE_CLI_MANAGED_BANNER = '1';

  if (!process.argv.includes('--production')) {
    process.argv.push('--production');
  }
  if (process.cwd() !== projectRoot) {
    process.chdir(projectRoot);
  }

  await import(pathToFileURL(apiIndexPath).href);
  Print.serverReady(port);
}

/**
 * Starts the Node.js server in a managed child process (used by development mode
 * so backend `api/` edits can restart the server cleanly).
 */
function startNodeServer(port, mode, { hmrEnabled = false, hmrToken = '' } = {}) {
  return new Promise((resolve, reject) => {
    const apiIndexPath = getApiPath(import.meta.url, 'index.js');

    if (!fs.existsSync(apiIndexPath)) {
      reject(createServerError(`Server file not found: ${apiIndexPath}`, {
        code: 'server.missing-entrypoint',
        file: 'api/index.js',
        fix: 'Create api/index.js or scaffold a project with "slice init <name> -y".'
      }));
      return;
    }

    Print.serverStatus('starting', 'Starting server...');

    const args = [apiIndexPath, mode === 'production' ? '--production' : '--development'];

    const serverEnv = {
      ...process.env,
      PORT: String(port),
      NODE_ENV: mode === 'production' ? 'production' : (process.env.NODE_ENV || 'development'),
      SLICE_DEV_HMR: mode === 'development' && hmrEnabled ? '1' : '0',
      ...(mode === 'development' && hmrEnabled && hmrToken ? { SLICE_DEV_HMR_TOKEN: hmrToken } : {})
    };

    const serverProcess = spawn(process.execPath, args, {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: serverEnv
    });

    let serverStarted = false;
    let readyAnnounced = false;
    let stdoutBuffer = '';

    const isReadyLine = (line) =>
      line.includes('Server running') ||
      line.includes('listening on') ||
      line.includes('Started on') ||
      line.includes(`port ${port}`);

    // The framework announces readiness on stdout. The CLI already prints the
    // READY block, so the announcing line is consumed instead of forwarded;
    // everything else the server logs still reaches the terminal.
    const forwardLine = (line) => {
      if (isReadyLine(line)) {
        if (!readyAnnounced) {
          readyAnnounced = true;
          serverStarted = true;
          Print.serverReady(port);
        }
        return;
      }
      process.stdout.write(line);
    };

    serverProcess.stdout.on('data', (data) => {
      stdoutBuffer += data.toString();
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) !== -1) {
        forwardLine(stdoutBuffer.slice(0, newline + 1));
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
      }
    });

    serverProcess.stdout.on('end', () => {
      if (stdoutBuffer) {
        forwardLine(stdoutBuffer);
        stdoutBuffer = '';
      }
    });

    serverProcess.stderr.on('data', (data) => {
      process.stderr.write(data.toString());
    });

    serverProcess.on('error', (error) => {
      if (!serverStarted) {
        Print.serverStatus('error', `Failed to start server: ${error.message}`);
        reject(error);
      }
    });

    serverProcess.on('exit', (code) => {
      if (code !== null && code !== 0 && !serverStarted) {
        reject(new Error(`Server exited with code ${code}`));
      }
    });

    // If after 3 seconds we haven't detected startup and the process is still alive, assume it's ready
    const readyTimer = setTimeout(() => {
      if (serverProcess.exitCode !== null || serverProcess.killed) {
        return;
      }
      if (!serverStarted) {
        serverStarted = true;
        readyAnnounced = true;
        Print.serverReady(port);
      }
      resolve(serverProcess);
    }, 3000);
    readyTimer.unref?.();
  });
}

let currentServerProcess = null;
let currentWatcher = null;
let currentStopWatcher = null;
let shuttingDown = false;
let childSignalsRegistered = false;

function registerChildShutdownHandlers() {
  if (childSignalsRegistered) return;
  childSignalsRegistered = true;

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => shutdown());
  }
  process.on('exit', () => {
    if (currentServerProcess && currentServerProcess.exitCode === null && !currentServerProcess.killed) {
      try {
        currentServerProcess.kill();
      } catch {
        /* intentional: best-effort child cleanup on exit */
      }
    }
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  Print.newLine();
  Print.info('Shutting down server...');
  if (currentWatcher && currentStopWatcher) currentStopWatcher(currentWatcher);
  if (currentServerProcess && currentServerProcess.exitCode === null) {
    try {
      currentServerProcess.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGINT');
    } catch {
      /* intentional: best-effort child termination */
    }
  }
  const timer = setTimeout(() => process.exit(0), 100);
  timer.unref?.();
}

/**
 * Main function to start the server
 */
export default async function startServer(options = {}) {
  const config = loadConfigSync(import.meta.url);
  const defaultPort = config?.server?.port || 3000;

  const { mode = 'development', port = defaultPort, watch = false } = options;

  try {
    Print.title(`Starting Slice.js ${mode} server`);
    Print.newLine();

    const projectRoot = getProjectRoot(import.meta.url);

    // Verify project structure
    const hasStructure = mode === 'production'
      ? checkProductionStructure()
      : await checkDevelopmentStructure();
    if (!hasStructure) {
      throw createServerError('Project structure not found (missing src/ or api/).', {
        code: 'server.missing-project',
        fix: 'Run "slice init <project-name> -y" or cd into an existing Slice.js project root.'
      });
    }

    // Keep the generated documentation current while developing. Run heavy docs/types/diagram
    // generation in a short-lived child process so its AST memory is reclaimed immediately.
    if (mode === 'development' && watch) {
      try {
        const { syncComponentsRegistry } = await import('../utils/componentCatalog.js');
        await syncComponentsRegistry(projectRoot);
        if (hasDocsScaffoldFast(projectRoot)) {
          const docsResult = await runCliSubcommand(['docs', 'generate', 'all'], projectRoot);
          if (docsResult.code !== 0) {
            Print.warning(`Could not generate project docs${docsResult.stderr ? `: ${docsResult.stderr}` : ''}`);
          }
        }
      } catch (error) {
        Print.warning(`Could not generate project docs: ${error.message}`);
      }
    }

    let actualPort = await isPortAvailable(port) ? port : port + 1;
    if (actualPort !== port) {
      const fallbackAvailable = await isPortAvailable(actualPort);
      if (!fallbackAvailable) {
        throw createServerError(`Ports ${port} and ${actualPort} are in use.`, {
          code: 'server.ports-busy',
          fix: `Stop the process holding port ${port} or pass an explicit port: slice ${mode === 'production' ? 'start' : 'dev'} -p <port>`
        });
      }
      Print.info(`Port ${port} is busy; using ${actualPort}.`);
    }

    Print.serverStatus('checking', `Port ${actualPort} available`);
    Print.newLine();

    if (mode === 'production') {
      if (!await checkProductionBuild()) {
        Print.info('No production build found. Running "slice build"...');
        const buildResult = await runCliSubcommand(['build'], projectRoot, { inheritStdio: true });
        if (buildResult.code !== 0) {
          throw createServerError('Build failed. Cannot start production server.', {
            code: 'server.build-failed',
            fix: 'Run "slice doctor && slice build" to inspect and fix build errors.'
          });
        }
      }
      Print.info('Production mode: serving optimized files from /dist');
      Print.newLine();

      // Run in-process so production uses a single lean Node process.
      await startProductionInProcess(actualPort, projectRoot);
      return;
    }

    Print.info(
      watch
        ? 'Development mode: serving files from /src (live reload & CSS hot-swap enabled)'
        : 'Development mode: serving files from /src (live reload disabled)'
    );
    Print.newLine();

    const hmrEnabled = Boolean(watch);
    const hmrToken = hmrEnabled ? randomBytes(16).toString('hex') : '';

    registerChildShutdownHandlers();
    currentServerProcess = await startNodeServer(actualPort, mode, { hmrEnabled, hmrToken });

    if (watch) {
      Print.newLine();
      const { default: setupWatcher, stopWatcher } = await import('./watchServer.js');
      const { syncComponentsRegistry } = await import('../utils/componentCatalog.js');
      currentStopWatcher = stopWatcher;
      currentWatcher = setupWatcher(currentServerProcess, {
        onRestart: async () => {
          if (currentServerProcess) {
            currentServerProcess.kill();
          }

          await new Promise((r) => setTimeout(r, 500));

          try {
            Print.info('File changed. Restarting server...');
            currentServerProcess = await startNodeServer(actualPort, mode, { hmrEnabled, hmrToken });
          } catch (e) {
            Print.error(`Failed to restart server: ${e.message}`);
          }
        },
        onFrontendChange: async (event) => {
          try {
            if (event.syncRegistry) {
              await syncComponentsRegistry(projectRoot);
            }
            if (event.action === 'css-update') {
              Print.info(`CSS hot-swap: ${event.file}`);
              await notifyDevServer(actualPort, hmrToken, {
                type: 'css-update',
                kind: event.kind,
                name: event.name,
                url: event.url,
                file: event.file
              });
            } else if (event.action === 'reload') {
              Print.info(`Reloading browser: ${event.file}`);
              await notifyDevServer(actualPort, hmrToken, {
                type: 'reload',
                file: event.file
              });
            }
          } catch (error) {
            Print.warning(`Live reload notification failed: ${error.message}`);
          }
        }
      });
    }
  } catch (error) {
    Print.newLine();
    return reportAgenticError({
      command: mode === 'production' ? 'slice start' : 'slice dev',
      code: error.code || 'server.start-failed',
      file: error.file || null,
      message: `Failed to start ${mode} server: ${error.message}`,
      fix: error.fix || `Check api/index.js and src/sliceConfig.json, or try another port with "slice ${mode === 'production' ? 'start' : 'dev'} -p <port>".`
    });
  }
}

/**
 * Exported utility functions
 */
export { checkProductionBuild, checkDevelopmentStructure, isPortAvailable };
