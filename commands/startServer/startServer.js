// commands/startServer/startServer.js - IMPROVED WITH VALIDATION AND FEEDBACK

import fs from 'fs-extra';
import path from 'path';
import http from 'http';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { createServer } from 'net';
import setupWatcher, { stopWatcher } from './watchServer.js';
import Print from '../Print.js';
import { getApiPath, getSrcPath, getDistPath, getPath, getProjectRoot } from '../utils/PathHelper.js';
import { loadConfigSync } from '../utils/loadConfig.js';
import build from '../build/build.js';
import { generateDocs, hasDocumentationScaffold } from '../docs/index.js';
import { syncComponentsRegistry } from '../utils/componentCatalog.js';
import { reportAgenticError } from '../utils/DiagnosticReporter.js';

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

    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false);
      } else {
        resolve(false);
      }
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
  return (await fs.pathExists(distDir)) && (await fs.pathExists(bundleConfigPath));
}

/**
 * Checks if the development structure exists
 */
async function checkDevelopmentStructure() {
  const srcDir = getSrcPath(import.meta.url);
  const apiDir = getApiPath(import.meta.url);

  return (await fs.pathExists(srcDir)) && (await fs.pathExists(apiDir));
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
 * Starts the Node.js server with arguments and improved feedback
 */
function startNodeServer(port, mode, { hmrEnabled = false, hmrToken = '' } = {}) {
  return new Promise((resolve, reject) => {
    const apiIndexPath = getApiPath(import.meta.url, 'index.js');

    // Verify the file exists
    if (!fs.existsSync(apiIndexPath)) {
      reject(createServerError(`Server file not found: ${apiIndexPath}`, {
        code: 'server.missing-entrypoint',
        file: 'api/index.js',
        fix: 'Create api/index.js or scaffold a project with "slice init <name> -y".'
      }));
      return;
    }

    Print.serverStatus('starting', 'Starting server...');

    // Build arguments based on mode
    const args = [apiIndexPath];
    if (mode === 'production') {
      args.push('--production');
    } else {
      args.push('--development');
    }

    // Ensure the spawned server process receives NODE_ENV consistent with the
    // requested mode. This guarantees code that only checks process.env.NODE_ENV
    // (instead of CLI flags) will behave as expected.
    const serverEnv = {
      ...process.env,
      PORT: port,
      NODE_ENV: mode === 'production' ? 'production' : (process.env.NODE_ENV || 'development'),
      SLICE_DEV_HMR: mode === 'development' && hmrEnabled ? '1' : '0',
      ...(mode === 'development' && hmrEnabled && hmrToken ? { SLICE_DEV_HMR_TOKEN: hmrToken } : {})
    };

    const serverProcess = spawn('node', args, {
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

    // Capture output line by line so a readiness message split across chunks is
    // still detected and suppressed exactly once.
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
      const output = data.toString();
      process.stderr.write(output);
    });

    serverProcess.on('error', (error) => {
      if (!serverStarted) {
        Print.serverStatus('error', `Failed to start server: ${error.message}`);
        reject(error);
      }
    });

    serverProcess.on('exit', (code, signal) => {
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
let shuttingDown = false;

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
if (process.platform === 'win32') {
  process.on('SIGBREAK', () => shutdown());
}
process.on('exit', () => {
  if (currentServerProcess && currentServerProcess.exitCode === null && !currentServerProcess.killed) {
    try { currentServerProcess.kill(); } catch { /* ignore */ }
  }
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  Print.newLine();
  Print.info('Shutting down server...');
  if (currentWatcher) stopWatcher(currentWatcher);
  if (currentServerProcess && currentServerProcess.exitCode === null) {
    try {
      currentServerProcess.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGINT');
    } catch { /* ignore */ }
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

    // Verify project structure
    if (!await checkDevelopmentStructure()) {
      throw createServerError('Project structure not found (missing src/ or api/).', {
        code: 'server.missing-project',
        fix: 'Run "slice init <project-name> -y" or cd into an existing Slice.js project root.'
      });
    }

    // Keep the generated documentation current while developing. The build
    // command checks it instead of writing, so CI catches a stale commit.
    // Hand-written AGENTS.md files are left alone until the project opts in.
    if (mode === 'development' && watch) {
      const projectRoot = getProjectRoot(import.meta.url);
      try {
        // Keep components.js current without printing the component catalog.
        await syncComponentsRegistry(projectRoot);
        if (await hasDocumentationScaffold(projectRoot)) {
          await generateDocs({ projectRoot, target: 'all' });
        }
      } catch (error) {
        Print.warning(`Could not generate project docs: ${error.message}`);
      }
    }

    let actualPort = await isPortAvailable(port) ? port : port + 1; // Try one more port
    if(actualPort !== port) {
       // Check if the fallback is available
       const fallbackAvailable = await isPortAvailable(actualPort);
       if(!fallbackAvailable) {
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
      // Verify production build exists
      if (!await checkProductionBuild()) {
        Print.info('No production build found. Running "slice build"...');
        const success = await build({});
        if (!success) {
          throw createServerError('Build failed. Cannot start production server.', {
            code: 'server.build-failed',
            fix: 'Run "slice doctor && slice build" to inspect and fix build errors.'
          });
        }
      }
      Print.info('Production mode: serving optimized files from /dist');
    } else {
      Print.info(
        watch
          ? 'Development mode: serving files from /src (live reload & CSS hot-swap enabled)'
          : 'Development mode: serving files from /src (live reload disabled)'
      );
    }

    Print.newLine();

    const hmrEnabled = mode === 'development' && Boolean(watch);
    const hmrToken = hmrEnabled ? randomBytes(16).toString('hex') : '';
    const projectRoot = getProjectRoot(import.meta.url);

    // Start the server with arguments
    currentServerProcess = await startNodeServer(actualPort, mode, { hmrEnabled, hmrToken });

    // Configure watch mode if enabled
    if (watch) {
      Print.newLine();
      currentWatcher = setupWatcher(currentServerProcess, {
        onRestart: async () => {
          if (currentServerProcess) {
            currentServerProcess.kill();
          }

          // Short delay to ensure port is freed
          await new Promise(r => setTimeout(r, 500));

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
