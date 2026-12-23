import chokidar from 'chokidar';
import path from 'path';
import Print from '../Print.js';

const IGNORED_GENERATED_FILES = [
  /(^|\/)slice-build\.generated\.d\.ts$/i,
  /(^|\/)slice-events\.generated\.js$/i,
  /(^|\/)documentationRoutes\.generated\.js$/i,
  /(^|\/)AGENTS\.md$/i,
  /(^|\/)\.slice-deps(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)dist(\/|$)/i,
  /(^|\/)bundles(\/|$)/i,
  /(^|\/)\.git(\/|$)/i,
  /\.log$/i
];

function normalizePosix(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/**
 * Pure classifier mapping a changed workspace path to a dev-server action:
 * - `null`: ignored generated/non-source file (prevents watcher reload loops)
 * - `{ action: 'restart', file }`: backend `api/` change requiring Node server restart
 * - `{ action: 'css-update', kind, name?, url, file }`: live stylesheet hot-swap without page reload
 * - `{ action: 'reload', syncRegistry?, file }`: JS/HTML/route/config/locale change requiring browser reload
 *
 * @param {string} rawPath
 * @param {'change'|'add'|'unlink'|string} [eventType]
 * @returns {Object|null}
 */
export function classifyDevChange(rawPath, eventType = 'change') {
  const normalized = normalizePosix(rawPath);
  if (!normalized) return null;

  for (const pattern of IGNORED_GENERATED_FILES) {
    if (pattern.test(normalized)) {
      return null;
    }
  }

  // Strip absolute prefix up to project-relative `api/` or `src/` when needed
  const relMatch = normalized.match(/(?:^|\/)((?:api|src)\/.+)$/);
  const rel = relMatch ? relMatch[1] : normalized;

  // Backend API files -> full Node server restart
  if (rel.startsWith('api/')) {
    return { action: 'restart', file: rel };
  }

  if (!rel.startsWith('src/')) {
    return null;
  }

  // Avoid reload loop when watchServer itself rewrites src/Components/components.js
  if (rel === 'src/Components/components.js') {
    return null;
  }

  const ext = path.posix.extname(rel).toLowerCase();
  const isAddOrUnlink = eventType === 'add' || eventType === 'unlink';

  // Theme stylesheets: src/public/Themes/<ThemeName>.css or src/Themes/<ThemeName>.css
  const themeMatch = rel.match(/^src\/(?:public\/)?Themes\/([^/]+)\.css$/i);
  if (themeMatch && eventType === 'change') {
    return {
      action: 'css-update',
      kind: 'theme',
      name: themeMatch[1],
      url: `/Themes/${themeMatch[1]}.css`,
      file: rel
    };
  }

  // Global requested styles: src/public/Styles/<Style>.css or src/Styles/<Style>.css
  const globalStyleMatch = rel.match(/^src\/(?:public\/)?Styles\/([^/]+)\.css$/i);
  if (globalStyleMatch && eventType === 'change') {
    return {
      action: 'css-update',
      kind: 'style',
      name: globalStyleMatch[1],
      url: `/Styles/${globalStyleMatch[1]}.css`,
      file: rel
    };
  }

  // Component stylesheet: src/Components/<Category>/<ComponentName>/<ComponentName>.css
  const compCssMatch = rel.match(/^src\/(Components\/.+?\/([^/]+)\/\2\.css)$/i);
  if (compCssMatch && eventType === 'change') {
    return {
      action: 'css-update',
      kind: 'component',
      name: compCssMatch[2],
      url: `/${compCssMatch[1]}`,
      file: rel
    };
  }

  // Other CSS files (e.g. src/App/style.css, src/public/*.css) -> <link> hot-swap
  if (ext === '.css' && eventType === 'change') {
    const publicRel = rel.replace(/^src\/public\//, '').replace(/^src\//, '');
    return {
      action: 'css-update',
      kind: 'link',
      url: `/${publicRel}`,
      file: rel
    };
  }

  // Component JS added or removed -> resync components.js registry and reload
  const isComponentJs = rel.startsWith('src/Components/') && ext === '.js';
  if (isComponentJs && isAddOrUnlink) {
    return {
      action: 'reload',
      syncRegistry: true,
      file: rel
    };
  }

  // Any other frontend file (.js, .mjs, .html, .json, routes.js, sliceConfig.json, locales) -> browser reload
  if (['.js', '.mjs', '.html', '.json', '.css'].includes(ext)) {
    return {
      action: 'reload',
      syncRegistry: false,
      file: rel
    };
  }

  return null;
}

/**
 * Configures the watcher for project files (`api/` and `src/`).
 * Supports both legacy `setupWatcher(serverProcess, onRestart)` and
 * `setupWatcher(serverProcess, { onRestart, onFrontendChange })`.
 *
 * @param {import('child_process').ChildProcess} serverProcess
 * @param {Function|{ onRestart?: Function, onFrontendChange?: Function }} callbacks
 * @returns {import('chokidar').FSWatcher}
 */
export default function setupWatcher(serverProcess, callbacks) {
  const onRestart = typeof callbacks === 'function' ? callbacks : callbacks?.onRestart;
  const onFrontendChange = typeof callbacks === 'function' ? null : callbacks?.onFrontendChange;

  Print.info('Watch mode enabled; monitoring changes in api/ and src/');
  Print.newLine();

  const watcher = chokidar.watch(['api/**/*', 'src/**/*'], {
    ignored: [
      /(^|[/\\])\../, // hidden files (.git, .slice-deps, etc.)
      '**/node_modules/**',
      '**/dist/**',
      '**/bundles/**',
      '**/slice-build.generated.d.ts',
      '**/slice-events.generated.js',
      '**/documentationRoutes.generated.js',
      '**/AGENTS.md',
      '**/*.log'
    ],
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 80,
      pollInterval: 40
    }
  });

  let apiRestartTimeout;
  let frontendTimeout;
  let pendingFrontendEvent = null;

  const dispatch = (eventType) => (changedPath) => {
    const classified = classifyDevChange(changedPath, eventType);
    if (!classified) return;

    if (classified.action === 'restart') {
      clearTimeout(apiRestartTimeout);
      apiRestartTimeout = setTimeout(() => {
        if (onRestart) {
          Print.warning(`API change detected (${classified.file}). Restarting server...`);
          onRestart(classified.file);
        }
      }, 350);
      return;
    }

    // Coalesce burst saves: a full `reload` takes precedence over `css-update`
    if (
      !pendingFrontendEvent ||
      classified.action === 'reload' ||
      pendingFrontendEvent.action !== 'reload'
    ) {
      const needsSync = Boolean(pendingFrontendEvent?.syncRegistry || classified.syncRegistry);
      pendingFrontendEvent = { ...classified, syncRegistry: needsSync };
    }

    clearTimeout(frontendTimeout);
    frontendTimeout = setTimeout(() => {
      const eventToSend = pendingFrontendEvent;
      pendingFrontendEvent = null;
      if (eventToSend && onFrontendChange) {
        onFrontendChange(eventToSend);
      }
    }, 80);
  };

  watcher
    .on('change', dispatch('change'))
    .on('add', dispatch('add'))
    .on('unlink', dispatch('unlink'))
    .on('error', (error) => {
      Print.error(`Watcher error: ${error.message}. If file watching hits OS limits, run "slice dev --no-hmr".`);
    })
    .on('ready', () => {
      Print.info('Watching api/ and src/ for live reload & CSS hot-swap...');
      Print.newLine();
    });

  return watcher;
}

/**
 * Stops the watcher safely.
 * @param {import('chokidar').FSWatcher} watcher
 */
export function stopWatcher(watcher) {
  if (watcher) {
    watcher.close();
    Print.info('Watch mode stopped.');
  }
}
