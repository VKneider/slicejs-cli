import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import ora from 'ora';
import Print from '../Print.js';
import { generateDocs } from '../docs/index.js';
import { getProjectRoot, getApiPath, getSrcPath, getPath } from '../utils/PathHelper.js';
import { execSync } from 'child_process';
import {
    resolvePackageManager,
    getPackageManagerVersion,
    installCommand
} from '../utils/PackageManager.js';
import { SLICE_SCRIPTS } from '../utils/sliceScripts.js';
import { isInteractive } from '../utils/tty.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';

function startSpinner(text, quiet = false) {
    if (quiet || !isInteractive()) {
        return {
            text,
            succeed() {},
            warn() {},
            fail() {},
            stop() {}
        };
    }
    return ora(text).start();
}

// Import ComponentRegistry class from getComponent
import { ComponentRegistry } from '../getComponent/getComponent.js';

// Fetch the latest published version straight from the npm registry. This is
// informational only (we never pin installs to it): it avoids depending on
// `npm view` (absent on pnpm-only machines) and plays nice with pnpm's
// minimumReleaseAge quarantine, which may legitimately resolve an older version.
async function fetchLatestVersion(packageName) {
    try {
        const response = await fetch(`https://registry.npmjs.org/${packageName}/latest`, {
            headers: { 'Accept': 'application/json' }
        });
        if (!response.ok) return null;
        const data = await response.json();
        return data.version || null;
    } catch {
        return null;
    }
}

function getRunningCliVersion() {
    try {
        const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const cliPkg = fs.readJsonSync(path.join(cliRoot, 'package.json'));
        return typeof cliPkg.version === 'string' ? cliPkg.version : null;
    } catch {
        return null;
    }
}

// Packages whose install scripts a new project needs. `slicejs-cli` has a
// postinstall; `esbuild` (a framework dependency) verifies its platform binary.
// Missing either one makes the *next* `pnpm add` fail with
// ERR_PNPM_IGNORED_BUILDS, which is how it was found.
const REQUIRED_BUILDS = ['esbuild', 'slicejs-cli'];

export async function ensurePnpmAllowBuilds(projectRoot) {
    const workspacePath = path.join(projectRoot, 'pnpm-workspace.yaml');
    const exists = await fs.pathExists(workspacePath);
    const raw = exists ? await fs.readFile(workspacePath, 'utf8') : '';
    const lines = raw ? raw.split(/\r?\n/) : [];

    let result = lines;
    for (const packageName of REQUIRED_BUILDS) {
        result = ensureAllowBuildEntry(result, packageName);
    }

    const content = `${result.join('\n').replace(/\n+$/, '')}\n`;
    await fs.writeFile(workspacePath, content, 'utf8');
}

/** Adds `<name>: true` to the `allowBuilds:` block, creating the block if needed. */
function ensureAllowBuildEntry(lines, packageName) {
    const entry = `  ${packageName}: true`;
    const allowIdx = lines.findIndex((line) => /^allowBuilds:\s*$/.test(line));

    if (allowIdx === -1) {
        const base = [...lines];
        while (base.length && !base[base.length - 1].trim()) base.pop();
        return [...base, 'allowBuilds:', entry];
    }

    let blockEnd = lines.length;
    for (let i = allowIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        if (!/^\s/.test(line)) {
            blockEnd = i;
            break;
        }
    }

    const pattern = new RegExp(`^\\s+${packageName}\\s*:`);
    const existing = lines.findIndex((line, index) => index > allowIdx && index < blockEnd && pattern.test(line));

    if (existing !== -1) {
        const next = [...lines];
        next[existing] = entry;
        return next;
    }

    const next = [...lines];
    next.splice(blockEnd, 0, entry);
    return next;
}

const GITIGNORE_TEMPLATE = `# Dependencies
node_modules/

# Production build output (slice build)
dist/

# Static export output (slice export)
dist-static/

# Local environment overrides
.env
.env.*
!.env.example
`;

/**
 * Writes a .gitignore for a new project. An existing file is never touched:
 * `slice init` can run inside a folder that already has history, and silently
 * replacing its ignore rules would be worse than leaving them alone.
 * Exported for tests (init-gitignore.test.js).
 */
export async function ensureGitignore(projectRoot) {
    const gitignorePath = path.join(projectRoot, '.gitignore');
    if (await fs.pathExists(gitignorePath)) return null;

    await fs.writeFile(gitignorePath, GITIGNORE_TEMPLATE, 'utf8');
    return gitignorePath;
}

// Create the project manifest BEFORE any install runs. Without a package.json in
// the project folder, npm/pnpm walk up the directory tree looking for the nearest
// manifest and anchor node_modules (and the dependency entry) OUTSIDE the project.
// Exported for tests (init-project-isolation.test.js).
export async function ensureProjectManifest(projectRoot, packageManager) {
    const pkgPath = path.join(projectRoot, 'package.json');
    if (await fs.pathExists(pkgPath)) return pkgPath;

    const pkg = {
        name: path.basename(projectRoot),
        version: '1.0.0',
        description: 'Slice.js project',
        main: 'api/index.js',
        type: 'module',
        engines: { node: '>=20.0.0' },
        scripts: {}
    };

    // Persist the chosen package manager (corepack convention) so every later
    // command — slice update, slice doctor — detects it deterministically.
    const pmVersion = getPackageManagerVersion(packageManager);
    if (pmVersion) {
        pkg.packageManager = `${packageManager}@${pmVersion}`;
    }

    await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
    return pkgPath;
}

// Visual components used by the App Shell + MultiRoute starter project.
// We install only these on init; newcomers add more on demand with `slice get <Name>`.
const STARTER_VISUAL_COMPONENTS = [
   'Button',
   'Link',
   'Loading',
   'MultiRoute',
   'Navbar',
   'NotFound',
   'Route'
];

// Service components are now also pulled from the registry on init (instead of
// being vendored in the framework package), so Visual and Service share a single
// source of truth. Newcomers add more on demand with `slice get <Name>`.
const STARTER_SERVICE_COMPONENTS = [
   'FetchManager',
   'IndexedDbManager',
   'StorageService'
];

export default async function initializeProject(options = {}) {
    const asJson = Boolean(options?.json);
    const findings = [];
    const installStdio = asJson ? 'pipe' : 'inherit';
    try {
        const projectRoot = getProjectRoot(import.meta.url);
        const destinationApi = getApiPath(import.meta.url);
        const destinationSrc = getSrcPath(import.meta.url);

        // Resolve the package manager chosen in `slice init` (or detect it when
        // initializeProject is invoked directly, e.g. inside an existing folder).
        const packageManager = options.packageManager
            || resolvePackageManager(projectRoot).name;

        if (packageManager === 'pnpm') {
            await ensurePnpmAllowBuilds(projectRoot);
        }

        // 0. CREATE PROJECT MANIFEST FIRST — must exist before any install so the
        // package manager anchors node_modules inside the project folder.
        await ensureProjectManifest(projectRoot, packageManager);
        await ensureGitignore(projectRoot);

        const fwSpinner = startSpinner('Ensuring latest Slice framework...', asJson);
        let latestVersion = null;
        let installedVersion = null;
        let sliceBaseDir;
        try {
            latestVersion = await fetchLatestVersion('slicejs-web-framework');
            const frameworkPackage = latestVersion
                ? `slicejs-web-framework@${latestVersion}`
                : 'slicejs-web-framework';
            const installedPkgPath = getPath(import.meta.url, 'node_modules', 'slicejs-web-framework', 'package.json');
            let installed = null;
            if (await fs.pathExists(installedPkgPath)) {
                const pkg = await fs.readJson(installedPkgPath);
                installed = pkg.version;
            }
            if (!installed || (latestVersion && installed !== latestVersion)) {
                execSync(installCommand(packageManager, frameworkPackage), { cwd: projectRoot, stdio: installStdio });
            }
            // Verify the project itself, not whatever node_modules the CLI happens
            // to live in: a package manager can finish successfully without adding
            // the dependency here (workspace protocols, a global .npmrc, an offline
            // store), and the scaffold below would then read the wrong tree.
            if (!(await fs.pathExists(installedPkgPath))) {
                throw new Error(`${frameworkPackage} is not in ${path.join(projectRoot, 'node_modules')} after installing`);
            }
            if (await fs.pathExists(installedPkgPath)) {
                const pkg = await fs.readJson(installedPkgPath);
                installedVersion = pkg.version;
            }
            sliceBaseDir = getPath(import.meta.url, 'node_modules', 'slicejs-web-framework');
            fwSpinner.succeed(`slicejs-web-framework@${installedVersion || 'unknown'} ready`);
            if (!asJson && latestVersion && installedVersion && installedVersion !== latestVersion) {
                Print.info(`Latest published is ${latestVersion}; your package manager resolved ${installedVersion} (release-age policy or cached registry).`);
            }
        } catch (err) {
            // The only valid fallback is a framework already inside THIS project
            // (a retry, or a dependency linked before init ran). A copy sitting
            // next to a globally installed CLI is a different runtime: scaffolding
            // from it would ship a version the project does not depend on and the
            // lockfile cannot reproduce. That is how a global install used to win
            // over the package manager.
            const projectFramework = getPath(import.meta.url, 'node_modules', 'slicejs-web-framework');
            if (await fs.pathExists(projectFramework)) {
                sliceBaseDir = projectFramework;
                fwSpinner.warn('Install did not run; using the slicejs-web-framework already in this project');
                findings.push({
                    severity: 'warning',
                    code: 'init.framework-install-fallback',
                    file: 'package.json',
                    line: null,
                    component: null,
                    prop: null,
                    message: 'Framework install did not run; reused slicejs-web-framework already present in this project.',
                    fix: null
                });
            } else {
                fwSpinner.fail('Failed to install slicejs-web-framework');
                const retry = installCommand(packageManager, latestVersion ? `slicejs-web-framework@${latestVersion}` : 'slicejs-web-framework');
                return reportAgenticError({
                    command: 'slice init',
                    code: 'init.framework-install-failed',
                    message: `Failed to install slicejs-web-framework: ${err.message}`,
                    fix: `Retry with: ${retry}`,
                    json: asJson
                });
            }
        }

        // 0b. INSTALL THE CLI LOCALLY (devDependency) so the generated scripts
        // (`npm run dev` → `slice dev`) resolve via local delegation to a version
        // pinned per project, as the docs recommend.
        const cliSpinner = startSpinner('Installing slicejs-cli as devDependency...', asJson);
        try {
            const cliPkgPath = getPath(import.meta.url, 'node_modules', 'slicejs-cli', 'package.json');
            const currentCliVersion = getRunningCliVersion();
            const cliPackage = currentCliVersion
                ? `slicejs-cli@${currentCliVersion}`
                : 'slicejs-cli';

            let installedCliVersion = null;
            if (await fs.pathExists(cliPkgPath)) {
                const pkg = await fs.readJson(cliPkgPath);
                installedCliVersion = pkg.version;
            }

            if (!installedCliVersion || (currentCliVersion && installedCliVersion !== currentCliVersion)) {
                execSync(installCommand(packageManager, cliPackage, { dev: true }), { cwd: projectRoot, stdio: installStdio });
            }
            cliSpinner.succeed('slicejs-cli installed locally');
        } catch (err) {
            cliSpinner.warn('Could not install slicejs-cli locally — scripts will use the global CLI');
            const cliInstallCmd = installCommand(packageManager, `slicejs-cli@${getRunningCliVersion() || 'latest'}`, { dev: true });
            findings.push({
                severity: 'warning',
                code: 'init.local-cli-install-skipped',
                file: 'package.json',
                line: null,
                component: null,
                prop: null,
                message: `Could not install slicejs-cli locally: ${err.message}`,
                fix: `Install locally with: ${cliInstallCmd}`
            });
            if (!asJson) {
                Print.info(`You can add it later with: ${cliInstallCmd}`);
            }
        }

        // These derive from sliceBaseDir (which comes from npm install or fallback),
        // so they're already dynamic — no PathHelper needed.
        const apiDir = path.join(sliceBaseDir, 'api');
        const srcDir = path.join(sliceBaseDir, 'src');

        try {
            if (fs.existsSync(path.join(destinationApi, 'index.js'))) throw new Error(`api/index.js already exists: ${path.join(destinationApi, 'index.js')}`);
            if (fs.existsSync(destinationSrc)) throw new Error(`The "src" directory already exists: ${destinationSrc}`);
        } catch (error) {
            if (!asJson) Print.stack(error);
            return reportAgenticError({
                command: 'slice init',
                code: 'init.destination-exists',
                message: `Validating destination directories failed: ${error.message}`,
                fix: 'Initialize in an empty directory or pass a new project name: slice init <new-name> -y',
                json: asJson
            });
        }

        // 1. COPY ONLY api/index.js — the rest is imported from the framework package
        const apiSpinner = startSpinner('Creating api/index.js...', asJson);
        try {
            const srcIndex = path.join(apiDir, 'index.js');
            if (!fs.existsSync(srcIndex)) throw new Error(`api/index.js not found: ${srcIndex}`);
            await fs.ensureDir(destinationApi);
            await fs.copy(srcIndex, path.join(destinationApi, 'index.js'));
            apiSpinner.succeed('api/index.js created successfully');
        } catch (error) {
            apiSpinner.fail('Error creating api/index.js');
            if (!asJson) Print.stack(error);
            return reportAgenticError({
                command: 'slice init',
                code: 'init.api-copy-failed',
                file: 'api/index.js',
                message: `Error creating api/index.js: ${error.message}`,
                fix: 'Verify slicejs-web-framework installed cleanly and re-run "slice init".',
                json: asJson
            });
        }

        // 2. CREATE BASIC SRC STRUCTURE (without copying Visual components)
        const srcSpinner = startSpinner('Creating src structure...', asJson);
        try {
            if (!fs.existsSync(srcDir)) throw new Error(`src folder not found: ${srcDir}`);

            // Copy only base src files, excluding Components/Visual
            await fs.ensureDir(destinationSrc);

            // Copy src files and folders except Components/Visual
            const srcItems = await fs.readdir(srcDir);

            for (const item of srcItems) {
                const srcItemPath = path.join(srcDir, item);
                const destItemPath = path.join(destinationSrc, item);
                const stat = await fs.stat(srcItemPath);

                if (stat.isDirectory()) {
                    if (item === 'Components') {
                        // Create Components structure but without copying Visual or Service
                        await fs.ensureDir(destItemPath);

                        const componentItems = await fs.readdir(srcItemPath);
                        for (const componentItem of componentItems) {
                            const componentItemPath = path.join(srcItemPath, componentItem);
                            const destComponentItemPath = path.join(destItemPath, componentItem);

                            if (componentItem !== 'Visual' && componentItem !== 'Service') {
                                // Copy AppComponents and other template types from the framework
                                await fs.copy(componentItemPath, destComponentItemPath, { recursive: true });
                            } else {
                                // Visual and Service are installed from the registry below
                                await fs.ensureDir(destComponentItemPath);
                            }
                        }
                    } else {
                        // Copy other folders normally
                        await fs.copy(srcItemPath, destItemPath, { recursive: true });
                    }
                } else {
                    // Copy files normally
                    await fs.copy(srcItemPath, destItemPath);
                }
            }

            srcSpinner.succeed('Source structure created successfully');
        } catch (error) {
            srcSpinner.fail('Error creating source structure');
            if (!asJson) Print.stack(error);
            return reportAgenticError({
                command: 'slice init',
                code: 'init.src-copy-failed',
                file: 'src',
                message: `Error creating source structure: ${error.message}`,
                fix: 'Check directory permissions and verify slicejs-web-framework installed cleanly.',
                json: asJson
            });
        }

        // 3. DOWNLOAD ALL VISUAL COMPONENTS FROM OFFICIAL REPOSITORY
        let visualResults = [];
        const componentsSpinner = startSpinner('Loading component registry...', asJson);
        try {
            const registry = new ComponentRegistry({ quiet: asJson });
            await registry.loadRegistry();

            // Install only the Visual components the starter project uses.
            const allVisualComponents = STARTER_VISUAL_COMPONENTS;

            if (allVisualComponents.length > 0) {
                componentsSpinner.text = `Installing ${allVisualComponents.length} starter Visual components...`;

                visualResults = await registry.installMultipleComponents(
                    allVisualComponents,
                    'Visual',
                    true // force = true for initial installation
                );

                const successful = visualResults.filter(r => r.success).length;
                const failed = visualResults.filter(r => !r.success).length;

                if (successful > 0 && failed === 0) {
                    componentsSpinner.succeed(`All ${successful} Visual components installed successfully`);
                } else if (successful > 0) {
                    componentsSpinner.warn(`${successful} components installed, ${failed} failed`);
                } else {
                    componentsSpinner.fail('Failed to install Visual components');
                }
            } else {
                componentsSpinner.warn('No Visual components found in registry');
                if (!asJson) Print.info(`You can add components later using "${packageManager} run get -- <component-name>"`);
            }

        } catch (error) {
            componentsSpinner.fail('Could not download Visual components from official repository');
            findings.push({
                severity: 'warning',
                code: 'init.visual-registry-failed',
                file: null,
                line: null,
                component: null,
                prop: null,
                message: `Could not download Visual components from registry: ${error.message}`,
                fix: `Install components later with: ${packageManager} run get -- <component-name>`
            });
            if (!asJson) {
                Print.error(`Repository error: ${error.message}`);
                Print.info('Project initialized without Visual components');
                Print.info(`You can add them later using "${packageManager} run get -- <component-name>"`);
            }
        }

        // 3b. DOWNLOAD STARTER SERVICE COMPONENTS FROM OFFICIAL REPOSITORY
        let serviceResults = [];
        const serviceSpinner = startSpinner('Installing starter Service components...', asJson);
        try {
            const registry = new ComponentRegistry({ quiet: asJson });
            await registry.loadRegistry();

            if (STARTER_SERVICE_COMPONENTS.length > 0) {
                serviceSpinner.text = `Installing ${STARTER_SERVICE_COMPONENTS.length} starter Service components...`;

                serviceResults = await registry.installMultipleComponents(
                    STARTER_SERVICE_COMPONENTS,
                    'Service',
                    true // force = true for initial installation
                );

                const successful = serviceResults.filter(r => r.success).length;
                const failed = serviceResults.filter(r => !r.success).length;

                if (successful > 0 && failed === 0) {
                    serviceSpinner.succeed(`All ${successful} Service components installed successfully`);
                } else if (successful > 0) {
                    serviceSpinner.warn(`${successful} Service components installed, ${failed} failed`);
                } else {
                    serviceSpinner.fail('Failed to install Service components');
                }
            } else {
                serviceSpinner.succeed('No starter Service components to install');
            }
        } catch (error) {
            serviceSpinner.fail('Could not download Service components from official repository');
            findings.push({
                severity: 'warning',
                code: 'init.service-registry-failed',
                file: null,
                line: null,
                component: null,
                prop: null,
                message: `Could not download Service components from registry: ${error.message}`,
                fix: `Install components later with: ${packageManager} run get -- <component-name>`
            });
            if (!asJson) {
                Print.error(`Repository error: ${error.message}`);
                Print.info(`You can add them later using "${packageManager} run get -- <component-name>"`);
            }
        }

        // 4. CONFIGURE SCRIPTS IN PROJECT package.json
        const pkgSpinner = startSpinner('Configuring npm scripts...', asJson);
        try {
            const projectRoot = getProjectRoot(import.meta.url);
            const pkgPath = getPath(import.meta.url, 'package.json');

            let pkg;
            if (await fs.pathExists(pkgPath)) {
                pkg = await fs.readJson(pkgPath);
            } else {
                pkg = {
                    name: path.basename(projectRoot),
                    version: '1.0.0',
                    description: 'Slice.js project',
                    main: 'api/index.js',
                    scripts: {}
                };
            }

            pkg.scripts = pkg.scripts || {};
            pkg.dependencies = pkg.dependencies || {};

            // Main scripts (local CLI path, no global launcher dependency)
            pkg.scripts['dev'] = SLICE_SCRIPTS['slice:dev'];
            pkg.scripts['build'] = SLICE_SCRIPTS['slice:build'];
            pkg.scripts['start'] = SLICE_SCRIPTS['slice:start'];

            // Component management
            pkg.scripts['component:create'] = SLICE_SCRIPTS['slice:create'];
            pkg.scripts['component:list'] = SLICE_SCRIPTS['slice:list'];
            pkg.scripts['component:delete'] = SLICE_SCRIPTS['slice:delete'];

            // Registry shortcuts
            pkg.scripts['get'] = SLICE_SCRIPTS['slice:get'];
            pkg.scripts['browse'] = SLICE_SCRIPTS['slice:browse'];
            pkg.scripts['sync'] = SLICE_SCRIPTS['slice:sync'];

            // slice:* namespaced set — shared with `slice postinstall`
            // (commands/utils/sliceScripts.js) so the three never drift apart.
            Object.assign(pkg.scripts, SLICE_SCRIPTS);
            pkg.scripts['run'] = SLICE_SCRIPTS['slice:dev'];

            // Module configuration
            pkg.type = 'module';
            pkg.engines = pkg.engines || { node: '>=20.0.0' };

            // Ensure framework dependency is present (the install above normally
            // already wrote it; this is a fallback for the monorepo-sibling path).
            if (!pkg.dependencies['slicejs-web-framework']) {
                pkg.dependencies['slicejs-web-framework'] = installedVersion ? `^${installedVersion}` : 'latest';
            }

            await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
            pkgSpinner.succeed('Package scripts configured');
        } catch (error) {
            pkgSpinner.fail('Failed to configure npm scripts');
            findings.push({
                severity: 'warning',
                code: 'init.package-scripts-failed',
                file: 'package.json',
                line: null,
                component: null,
                prop: null,
                message: `Failed to configure npm scripts: ${error.message}`,
                fix: 'Check package.json and re-run "slice postinstall".'
            });
            if (!asJson) {
                Print.error(error.message);
                Print.stack(error);
            }
        }

        // 5. SEED THE AGENT DOCUMENTATION
        const docsSpinner = startSpinner('Documenting the project for agents...', asJson);
        try {
            await generateDocs({ projectRoot, target: 'all', silent: asJson });
            docsSpinner.succeed('AGENTS.md, category guides, types and event docs created');
        } catch (error) {
            docsSpinner.warn('Project created, but the agent docs could not be generated');
            findings.push({
                severity: 'warning',
                code: 'init.docs-generate-failed',
                file: 'AGENTS.md',
                line: null,
                component: null,
                prop: null,
                message: `Agent docs could not be generated: ${error.message}`,
                fix: 'Run "slice docs generate" inside the project.'
            });
            if (!asJson) Print.error(`Documentation error: ${error.message}`);
        }

        const projectName = path.basename(process.cwd());

        const failedComponents = [...visualResults, ...serviceResults].filter(r => !r.success);
        const failedCount = failedComponents.length;
        if (failedCount > 0) {
            const suffix = failedCount === 1 ? '' : 's';
            const msg = `${failedCount} component${suffix} failed to install. Retry with "${packageManager} run get -- <name>".`;
            findings.push({
                severity: 'warning',
                code: 'init.components-partial-install',
                file: null,
                line: null,
                component: null,
                prop: null,
                message: msg,
                fix: `Retry failed components with: ${packageManager} run get -- <name>`
            });
            if (!asJson) Print.warning(msg);
        }

        const setupLintHint = packageManager === 'pnpm'
            ? 'pnpm exec slice setup lint --with-types'
            : 'npx slicejs-cli setup lint --with-types';

        if (asJson) {
            reportCommandGate({
                ok: true,
                command: 'slice init',
                findings,
                data: {
                    projectName,
                    projectRoot,
                    packageManager,
                    frameworkVersion: installedVersion || null,
                    visualInstalled: visualResults.filter(r => r.success).map(r => r.name || r.component).filter(Boolean),
                    serviceInstalled: serviceResults.filter(r => r.success).map(r => r.name || r.component).filter(Boolean),
                    failedCount
                },
                nextSteps: [
                    `cd ${projectName}`,
                    `${packageManager} run dev`,
                    setupLintHint
                ],
                json: true
            });
            return true;
        }

        Print.success(`Project initialized in ${projectName}/`);
        Print.newLine();
        Print.title('Next steps');
        console.log(`  cd ${projectName}`);
        console.log(`  ${packageManager} run dev                     Start the development server`);
        console.log(`  ${packageManager} run browse                  Browse registry components`);
        console.log(`  ${packageManager} run get -- Button           Add a component`);
        console.log(`  ${packageManager} run sync                    Update installed components`);
        console.log(`  ${setupLintHint}   ESLint, type checking and generated types`);
        return true;

    } catch (error) {
        if (!asJson) Print.stack(error);
        return reportAgenticError({
            command: 'slice init',
            code: 'init.unexpected-error',
            message: `Unexpected error initializing project: ${error.message}`,
            fix: 'Re-run with SLICE_DEBUG=1 to inspect the stack trace.',
            json: asJson
        });
    }
}

// NOTE: `slice init` installs only STARTER_VISUAL_COMPONENTS and
// STARTER_SERVICE_COMPONENTS (see top of file); both Visual and Service are pulled
// from the registry rather than vendored in the framework package.
// To install every registry component instead, iterate
// `Object.keys(registry.getAvailableComponents('Visual'))` (and likewise 'Service').
