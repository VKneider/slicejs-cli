import chokidar from 'chokidar';
import Print from '../Print.js';

/**
 * Configures the watcher for project files
 * @param {ChildProcess} serverProcess - Server process
 * @returns {FSWatcher} - Chokidar watcher
 */
export default function setupWatcher(serverProcess, onRestart) {
    Print.info('Watch mode enabled; monitoring changes in api/');
    Print.newLine();

    const watcher = chokidar.watch(['api/**/*'], {
        ignored: [
            /(^|[/\\])\../,  // hidden files
            '**/node_modules/**',
            '**/dist/**',
            '**/bundles/**',
            '**/*.log'
        ],
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: {
            stabilityThreshold: 100,
            pollInterval: 50
        }
    });

    let reloadTimeout;

    const handleChange = (changedPath) => {
        clearTimeout(reloadTimeout);
        reloadTimeout = setTimeout(() => {
            if (onRestart) {
                Print.warning(`API change detected (${changedPath}). Restarting server...`);
                onRestart(changedPath);
            }
        }, 500);
    };

    watcher
        .on('change', handleChange)
        .on('add', handleChange)
        .on('unlink', handleChange)
        .on('error', (error) => {
            Print.error(`Watcher error: ${error.message}. If file watching hits OS limits, run "slice dev --no-hmr".`);
        })
        .on('ready', () => {
            Print.info('Watching api/ for changes...');
            Print.newLine();
        });

    return watcher;
}

/**
 * Stops the watcher safely
 * @param {FSWatcher} watcher - Watcher to stop
 */
export function stopWatcher(watcher) {
    if (watcher) {
        watcher.close();
        Print.info('Watch mode stopped.');
    }
}
