import fs from 'fs-extra';
import path from 'path';
import { createServer } from 'net';
import chalk from 'chalk';
import Table from 'cli-table3';
import Print from '../Print.js';
import { getProjectRoot, getSrcPath, getApiPath, getConfigPath, getPath, getComponentsJsPath } from '../utils/PathHelper.js';
import { resolvePackageManager, installCommand } from '../utils/PackageManager.js';
import updateManager from '../utils/updateManager.js';
import { parseComponentsRegistry } from '../types/types.js';
import {
    validateConfigRules,
    validateProject,
    validateServerEntry,
    classifyValidation,
    describeIssue,
    formatAgenticIssue,
    buildAgenticNextSteps
} from '../utils/ProjectValidation.js';
import { loadConfigSchema, validateAgainstSchema } from '../utils/sliceConfigSchema.js';
import { rangeMismatch } from '../utils/semver.js';
import { parse as parseModule } from '@babel/parser';
import traverse from '@babel/traverse';
import ExternalModuleBundler from '../utils/bundling/ExternalModuleBundler.js';
import { loadFrameworkSeo, loadManifest, loadSeoTranslator } from '../seo/support.js';
import { loadRoutes } from '../seo/check.js';
import { checkProject as checkTranslatorProject } from '../translator/scan.js';
import { scanComponentCatalog } from '../utils/componentCatalog.js';
import { checkAgents } from '../docs/agents.js';
import { checkEventDocs } from '../docs/events.js';
import {
    checkOrphanComponentFolders,
    checkUndeclaredEvents,
    checkExpress5SendFile,
    checkSkillVersionDrift,
    checkGeneratedTypesPresence
} from '../utils/audit/projectRules.js';
import { RULE_CATALOG } from './ruleCatalog.js';
import { runDoctorFixes, getFixer } from './fixers/index.js';
import {
    SUPPORTED_FORMATS,
    resolveOutputFormat,
    emitFormattedResult,
    reportAgenticError
} from '../utils/DiagnosticReporter.js';

const CLI_VERSION = (() => {
    try {
        const pkgUrl = new URL('../../package.json', import.meta.url);
        return JSON.parse(fs.readFileSync(pkgUrl, 'utf8')).version || '0.0.0';
    } catch {
        return '0.0.0';
    }
})();

/**
 * Translator: is it configured, and does every key on the page exist in every locale?
 * Same scan as `slice translator check`, so the row and the command cannot disagree.
 */
async function checkTranslatorConfiguration() {
    const projectRoot = getProjectRoot(import.meta.url);

    let result;
    try {
        result = await checkTranslatorProject(projectRoot);
    } catch (error) {
        return {
            message: `Translator check could not run: ${error.message}`,
            suggestion: 'Update slicejs-web-framework (the template rules live in Translator/dom.js)'
        };
    }

    if (!result.config?.enabled) {
        return {
            warn: true,
            message: 'Not configured: data-t and slice.t() fall back to the key',
            suggestion: 'Run `slice translator init`'
        };
    }

    if (result.errors.length) {
        return {
            message: `${result.errors.length} problem(s): ${result.errors[0]}`,
            suggestion: result.errors.length > 1 ? `${result.errors[1]} (run \`slice translator check\`)` : 'Run `slice translator check`'
        };
    }

    if (result.warnings.length) {
        return {
            warn: true,
            message: `${result.entries.length} key(s) x ${result.locales.length} locale(s)${contentSuffix(result)}, ${result.warnings.length} warning(s): ${result.warnings[0]}`,
            suggestion: 'Run `slice translator check` for the full list'
        };
    }

    return { pass: true, message: `${result.entries.length} key(s) across ${result.locales.length} locale(s)${contentSuffix(result)}` };
}

/** `, 2 content document(s)` when the app has content documents. */
function contentSuffix(result) {
    return result.contentCount ? `, ${result.contentCount} content document(s)` : '';
}

/**
 * SEO: is it configured, and is it safe to deploy?
 *
 * Warns rather than fails for an unconfigured project (SEO is opt-in), and
 * fails only for input the user has to fix. The rules are the framework's
 * validator, the same one `slice seo check` uses, so the two cannot disagree.
 */
async function checkSeoConfiguration() {
    const projectRoot = getProjectRoot(import.meta.url);

    if (!fs.existsSync(path.join(projectRoot, 'api', 'index.js'))) {
        return { pass: true, message: 'Not a server app (no api/index.js)' };
    }

    let loaded;
    try {
        loaded = loadManifest(projectRoot);
    } catch (error) {
        return {
            message: `seo.json is not valid JSON: ${error.message}`,
            suggestion: 'Fix the file: the server fails at startup on the same error'
        };
    }

    const { manifest } = loaded;
    if (!manifest) {
        return {
            warn: true,
            message: 'Not configured: every route shares one <head> and unknown paths answer 200',
            suggestion: 'Add seo.json and pass it to createSliceServer({ seo: { manifest: "seo.json" } })'
        };
    }

    let framework;
    try {
        framework = await loadFrameworkSeo(projectRoot);
    } catch (error) {
        return { warn: true, message: `seo.json exists, but the installed framework has no SEO module: ${error.message}` };
    }

    const routes = await loadRoutes(projectRoot).catch(() => []);
    const translator = await loadSeoTranslator(projectRoot, framework);
    const { errors, warnings } = framework.validateSeoManifest(manifest, {
        routes,
        publicDir: path.join(projectRoot, 'src', 'public'),
        translator
    });

    // The sitemap is a committed artifact, so a stale one is a deploy problem.
    const seoFindings = [];
    if (manifest.sitemap !== false) {
        const sitemapFile = path.join(projectRoot, 'src', 'public', 'sitemap.xml');
        const origin = framework.normalizeOrigin(manifest.origin);
        if (!fs.existsSync(sitemapFile)) {
            const msg = 'sitemap.xml is missing: run `slice seo sitemap`';
            warnings.push(msg);
            seoFindings.push({
                severity: 'warning',
                code: 'seo.sitemap-stale',
                file: 'src/public/sitemap.xml',
                line: null,
                component: 'SEO',
                prop: null,
                message: 'src/public/sitemap.xml is missing.',
                fix: 'Run "slice doctor --fix --only seo.sitemap-stale" or "slice seo sitemap --yes".'
            });
        } else if (origin && fs.readFileSync(sitemapFile, 'utf8') !== framework.buildSitemap({ manifest, origin, translator })) {
            const msg = 'sitemap.xml is out of date: run `slice seo sitemap`';
            warnings.push(msg);
            seoFindings.push({
                severity: 'warning',
                code: 'seo.sitemap-stale',
                file: 'src/public/sitemap.xml',
                line: null,
                component: 'SEO',
                prop: null,
                message: 'src/public/sitemap.xml is out of date relative to seo.json.',
                fix: 'Run "slice doctor --fix --only seo.sitemap-stale" or "slice seo sitemap --yes".'
            });
        }
    }

    const routeCount = Object.keys(manifest.routes || {}).length;

    if (errors.length) {
        return {
            message: `${errors.length} problem(s) in seo.json: ${errors[0]}`,
            suggestion: errors.length > 1 ? `${errors[1]} (run \`slice seo check\` for the full list)` : 'Run `slice seo check`'
        };
    }

    if (warnings.length) {
        for (const w of warnings) {
            if (w.startsWith('sitemap.xml ')) continue;
            seoFindings.push({
                severity: 'warning',
                code: 'doctor.seo',
                file: 'seo.json',
                line: null,
                component: 'SEO',
                prop: null,
                message: w,
                fix: 'Run "slice seo check" for the full list and fix seo.json.'
            });
        }
        return {
            warn: true,
            message: `origin ${manifest.origin}, ${routeCount} routes — ${warnings.length} warning(s): ${warnings[0]}`,
            suggestion: warnings.length > 1 ? `${warnings[1]} (run \`slice seo check\` for the full list)` : undefined,
            findings: seoFindings
        };
    }

    return {
        pass: true,
        message: `origin ${manifest.origin}, ${routeCount} routes, sitemap ${manifest.sitemap === false ? 'off' : 'ok'}`
    };
}

/**
 * Checks the Node.js version
 */
async function checkNodeVersion() {
    const currentVersion = process.version;
    const majorVersion = parseInt(currentVersion.slice(1).split('.')[0]);
    const required = 20;

    if (majorVersion >= required) {
        return {
            pass: true,
            message: `Node.js version: ${currentVersion} (required: >= v${required})`
        };
    } else {
        return {
            pass: false,
            message: `Node.js version: ${currentVersion} (required: >= v${required})`,
            suggestion: `Update Node.js to v${required} or higher`
        };
    }
}

/**
 * Checks the directory structure
 */
async function checkDirectoryStructure() {
    const srcPath = getSrcPath(import.meta.url);
    const apiPath = getApiPath(import.meta.url);

    const srcExists = await fs.pathExists(srcPath);
    const apiExists = await fs.pathExists(apiPath);

    if (srcExists && apiExists) {
        return {
            pass: true,
            message: 'Project structure (src/ and api/) exists'
        };
    }

    if (srcExists && !apiExists) {
        return {
            pass: true,
            message: 'Project structure (src/ — static or external-backend app, no api/)'
        };
    }

    return {
        pass: false,
        message: 'Missing directories: src/',
        suggestion: 'Run "slice init" to initialize your project'
    };
}

/**
 * Checks sliceConfig.json
 */
async function checkConfig() {
    const configPath = getConfigPath(import.meta.url);

    if (!await fs.pathExists(configPath)) {
        return {
            pass: false,
            message: 'sliceConfig.json not found',
            suggestion: 'Run "slice init" to create configuration'
        };
    }

    try {
        const config = await fs.readJson(configPath);

        if (!config.paths || !config.paths.components) {
            return {
                pass: false,
                message: 'sliceConfig.json is invalid (missing paths.components)',
                suggestion: 'Check your configuration file'
            };
        }

        // The framework publishes a JSON Schema for this file and nothing read
        // it. Type errors are silent killers: `"port": "3001"` makes listen()
        // open a pipe, `"enabled": "false"` is truthy.
        const schema = await loadConfigSchema(getProjectRoot(import.meta.url));
        if (schema) {
            const schemaIssues = validateAgainstSchema(config, schema);
            if (schemaIssues.length > 0) {
                return {
                    pass: false,
                    message: `sliceConfig.json does not match the published schema: ${schemaIssues[0].path} ${schemaIssues[0].message}`,
                    suggestion: schemaIssues
                        .slice(0, 5)
                        .map((issue) => `${issue.path} ${issue.message}`)
                        .join('\n') + (schemaIssues.length > 5 ? `\n… ${schemaIssues.length - 5} more` : '')
                };
            }
        }

        // Same rules `slice build` applies before bundling. A config that passes
        // here but blocks the build is worse than no check at all.
        const ruleProblems = validateConfigRules(config);
        if (ruleProblems.length > 0) {
            return {
                pass: false,
                message: `sliceConfig.json would build a broken bundle: ${ruleProblems[0].path}`,
                suggestion: ruleProblems.map((problem) => `${problem.path} ${problem.message}`).join('\n'),
                findings: ruleProblems.map((problem) => ({
                    severity: 'error',
                    code: problem.code || 'config.invalid-rule',
                    file: problem.file || 'src/sliceConfig.json',
                    line: problem.line ?? null,
                    component: problem.path,
                    message: `${problem.path} ${problem.message}`,
                    fix: problem.fix || 'Fix src/sliceConfig.json and re-run "slice doctor".'
                }))
            };
        }

        return {
            pass: true,
            message: 'sliceConfig.json is valid'
        };
    } catch (error) {
        return {
            pass: false,
            message: `sliceConfig.json is invalid JSON: ${error.message}`,
            suggestion: 'Fix JSON syntax errors in sliceConfig.json'
        };
    }
}

/**
 * Checks port availability
 */
async function checkPort() {
    const configPath = getConfigPath(import.meta.url);
    let port = 3000;

    try {
        if (await fs.pathExists(configPath)) {
            const config = await fs.readJson(configPath);
            port = config.server?.port || 3000;
        }
    } catch { /* config missing or unreadable — use default port */ }

    return new Promise((resolve) => {
        const server = createServer();

        server.once('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                resolve({
                    warn: true,
                    message: `Port ${port} is already in use`,
                    suggestion: `Stop the process using port ${port} or use: slice dev -p <other-port>`
                });
            } else {
                resolve({
                    pass: true,
                    message: `Port ${port} is available`
                });
            }
        });

        server.once('listening', () => {
            server.close();
            resolve({
                pass: true,
                message: `Port ${port} is available`
            });
        });

        server.listen(port);
    });
}

/**
 * Checks the package manager setup: mixed lockfiles, packageManager field
 * consistency, and a project-local CLI install (required for local delegation).
 * Exported for tests.
 */
export async function checkPackageManagerSetup(projectRoot = getProjectRoot(import.meta.url)) {
    const issues = [];
    const suggestions = [];

    const LOCKFILE_PM = {
        'package-lock.json': 'npm',
        'pnpm-lock.yaml': 'pnpm'
    };
    const lockfiles = [];
    for (const lockfile of Object.keys(LOCKFILE_PM)) {
        if (await fs.pathExists(path.join(projectRoot, lockfile))) {
            lockfiles.push(lockfile);
        }
    }

    let pkg = null;
    const pkgPath = path.join(projectRoot, 'package.json');
    if (await fs.pathExists(pkgPath)) {
        try { pkg = await fs.readJson(pkgPath); } catch { /* reported by Dependencies check */ }
    }
    const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : null;
    const pm = resolvePackageManager(projectRoot).name;

    if (lockfiles.length > 1) {
        issues.push(`Mixed lockfiles found: ${lockfiles.join(', ')}`);
        const keep = pmField || pm;
        const keepLockfile = Object.entries(LOCKFILE_PM).find(([, name]) => name === keep)?.[0];
        suggestions.push(`Keep only ${keepLockfile ?? 'the lockfile of your package manager'} and delete the rest`);
    }

    if (pkg && !pmField) {
        issues.push('No "packageManager" field in package.json');
        suggestions.push(`Pin it (e.g. "packageManager": "${pm}@<version>") so every tool resolves the same package manager`);
    } else if (pmField && lockfiles.length === 1 && LOCKFILE_PM[lockfiles[0]] !== pmField) {
        issues.push(`packageManager is "${pmField}" but the lockfile is ${lockfiles[0]}`);
        suggestions.push(`Reinstall with ${pmField} (or update the packageManager field) so they agree`);
    }

    const localCliPath = path.join(projectRoot, 'node_modules', 'slicejs-cli', 'package.json');
    if (pkg && !(await fs.pathExists(localCliPath))) {
        issues.push('slicejs-cli is not installed locally');
        suggestions.push(`Run "${installCommand(pm, 'slicejs-cli', { dev: true })}" so the launcher delegates to a version pinned per project`);
    }

    if (issues.length === 0) {
        return {
            pass: true,
            message: `Package manager setup is consistent (${pmField || pm})`
        };
    }
    return {
        warn: true,
        message: issues.join(' | '),
        suggestion: suggestions.join(' | ')
    };
}

/**
 * Checks dependencies in package.json
 */
async function checkDependencies() {
    const projectRoot = getProjectRoot(import.meta.url);
    const packagePath = getPath(import.meta.url, 'package.json');

    if (!await fs.pathExists(packagePath)) {
        return {
            warn: true,
            message: 'package.json not found',
            suggestion: 'Run "npm init" to create package.json'
        };
    }

    try {
        const pkg = await fs.readJson(packagePath);
        const hasFrameworkDep = pkg.dependencies?.['slicejs-web-framework'] || pkg.devDependencies?.['slicejs-web-framework'];
        const frameworkNodePath = getPath(import.meta.url, 'node_modules', 'slicejs-web-framework', 'package.json');
        const hasFrameworkNode = await fs.pathExists(frameworkNodePath);
        const hasFramework = !!(hasFrameworkDep || hasFrameworkNode);

        if (hasFramework) {
            // A declared range that does not accept the installed version is a
            // reproducibility bug: the next clean install gets a different
            // runtime. The CLI's own requirement matters more — a published CLI
            // declaring ^3.5.0 while the app runs 4.x shipped a broken install.
            const mismatches = [];
            const installed = await fs.readJson(frameworkNodePath).catch(() => null);

            if (installed?.version) {
                const appRange = pkg.dependencies?.['slicejs-web-framework'] || pkg.devDependencies?.['slicejs-web-framework'];
                const appMismatch = appRange ? rangeMismatch(appRange, installed.version) : null;
                if (appMismatch) {
                    mismatches.push(`package.json declares ${appMismatch}, but ${installed.version} is installed`);
                }

                const cliPkgPath = getPath(import.meta.url, 'node_modules', 'slicejs-cli', 'package.json');
                const cliPkg = await fs.pathExists(cliPkgPath) ? await fs.readJson(cliPkgPath).catch(() => null) : null;
                const cliRange = cliPkg?.dependencies?.['slicejs-web-framework'];
                const cliMismatch = cliRange ? rangeMismatch(cliRange, installed.version) : null;
                if (cliMismatch) {
                    mismatches.push(`slicejs-cli@${cliPkg.version} requires slicejs-web-framework@${cliRange}, but ${installed.version} is installed`);
                }
            }

            if (mismatches.length > 0) {
                return {
                    warn: true,
                    message: `Version mismatch: ${mismatches[0]}`,
                    suggestion: mismatches.length > 1
                        ? mismatches.slice(1).join('\n')
                        : 'Align the declared range with the installed version, or reinstall from the lockfile.'
                };
            }

            return {
                pass: true,
                message: 'Required framework dependency is installed'
            };
        } else {
            const missing = ['slicejs-web-framework'];

            return {
                warn: true,
                message: `Missing dependencies: ${missing.join(', ')}`,
                suggestion: missing.includes('slicejs-web-framework')
                    ? `Run "${installCommand(resolvePackageManager(getProjectRoot(import.meta.url)).name, 'slicejs-web-framework@latest')}" in your project`
                    : `Run "${installCommand(resolvePackageManager(getProjectRoot(import.meta.url)).name, 'slicejs-cli@latest', { dev: true })}" in your project`,
                missing
            };
        }
    } catch (error) {
        return {
            pass: false,
            message: `package.json is invalid: ${error.message}`,
            suggestion: 'Fix JSON syntax errors in package.json'
        };
    }
}

/**
 * Components and routes: one verdict for everything the build validates statically.
 *
 * The same pass `slice build` runs, classified by the same helper. It used to be
 * two rows that disagreed with each other and with the build: "Components"
 * scanned folders, "Component Props" read only prop definitions and dropped the
 * source errors the build blocks on, and routes were never checked at all.
 */
async function checkComponents() {
    const registryPath = getComponentsJsPath(import.meta.url);

    if (!await fs.pathExists(registryPath)) {
        return { pass: true, message: 'No components registered (components.js not found)' };
    }

    try {
        const projectRoot = getProjectRoot(import.meta.url);
        const validation = await validateProject({ projectRoot });
        const { blocking, advisory } = classifyValidation(validation);
        const config = await fs.readJson(getConfigPath(import.meta.url)).catch(() => null);
        const orphanFindings = await checkOrphanComponentFolders({ projectRoot, config });
        if (orphanFindings.length > 0) {
            advisory.push(...orphanFindings);
        }
        const summary = `${validation.registeredCount} components, ${validation.routeCount} routes`;

        if (blocking.length > 0) {
            const componentCount = new Set(blocking.map((issue) => issue.component)).size;
            return {
                message: `${blocking.length} issue(s) in ${componentCount} file(s) block "slice build"`,
                suggestion: blocking
                    .slice(0, 5)
                    .map(describeIssue)
                    .join('\n') + (blocking.length > 5 ? `\n… ${blocking.length - 5} more (see full findings below)` : ''),
                issues: blocking,
                findings: [...blocking, ...advisory]
            };
        }

        if (advisory.length > 0) {
            return {
                warn: true,
                message: `${summary}, ${advisory.length} warning(s) — none block the build`,
                suggestion: advisory
                    .slice(0, 3)
                    .map(describeIssue)
                    .join('\n') + (advisory.length > 3 ? `\n… ${advisory.length - 3} more (see full findings below)` : ''),
                issues: advisory,
                findings: advisory
            };
        }

        return {
            pass: true,
            message: `${summary}, ${validation.checkedCount} with static props: all valid`
        };
    } catch (error) {
        return { warn: true, message: `Cannot check components: ${error.message}` };
    }
}

/**
 * The deployment entrypoint. `slice build` bundles `src/` and never runs `api/`,
 * so a syntax error there reached production as a 500.
 */
async function checkServerEntry() {
    const projectRoot = getProjectRoot(import.meta.url);
    const { serverErrors, hasServer } = await validateServerEntry({ projectRoot });

    if (!hasServer) return { pass: true, message: 'No api/index.js (static app)' };
    if (serverErrors.length > 0) {
        return {
            message: `api/index.js does not parse: ${serverErrors[0].message.split('\n')[0]}`,
            suggestion: 'Fix the syntax error: the deploy fails on the same file.',
            findings: serverErrors.map((issue) => ({
                severity: 'error',
                code: issue.code || 'server.syntax-error',
                file: issue.file || 'api/index.js',
                line: issue.line ?? null,
                component: 'api/index.js',
                message: issue.message,
                fix: issue.fix || 'Fix the syntax error in api/index.js.'
            }))
        };
    }

    const express5Findings = await checkExpress5SendFile({ projectRoot });
    if (express5Findings.length > 0) {
        return {
            warn: true,
            message: `${express5Findings.length} Express 5 compatibility warning(s) in api/`,
            suggestion: express5Findings[0].fix,
            findings: express5Findings
        };
    }

    return { pass: true, message: 'api/index.js parses' };
}

/**
 * Event registry: when a project opts into `slice.events.register(...)`,
 * surface undeclared literal event names emitted or subscribed.
 */
async function checkEvents() {
    const projectRoot = getProjectRoot(import.meta.url);
    const findings = await checkUndeclaredEvents({ projectRoot });
    if (findings.length === 0) {
        return { pass: true, message: 'Event contracts valid (or opt-in registry not used)' };
    }
    return {
        warn: true,
        message: `${findings.length} undeclared event(s): ${findings[0].component}`,
        suggestion: findings[0].fix,
        findings
    };
}

/**
 * Tooling hygiene: generated types presence and installed coding-agent skill alignment.
 */
async function checkTooling() {
    const projectRoot = getProjectRoot(import.meta.url);
    const findings = [
        ...(await checkGeneratedTypesPresence({ projectRoot })),
        ...(await checkSkillVersionDrift({ projectRoot }))
    ];
    if (findings.length === 0) {
        return { pass: true, message: 'Generated types and agent skill alignment ok' };
    }
    return {
        warn: true,
        message: `${findings.length} tooling warning(s): ${findings[0].message}`,
        suggestion: findings[0].fix,
        findings
    };
}

/** Package root of a bare specifier: 'lodash/fp' -> 'lodash', '@s/p/x' -> '@s/p'. */
function packageRootOf(spec) {
    const parts = spec.split('/');
    return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Collects bare (node_modules) import specifiers from a module's source. */
function extractBareImports(source) {
    const found = new Set();
    const add = (spec) => {
        if (typeof spec === 'string' && ExternalModuleBundler.isBareSpecifier(spec)) found.add(spec);
    };
    try {
        const ast = parseModule(source, { sourceType: 'module', plugins: ['jsx'] });
        traverse.default(ast, {
            ImportDeclaration(p) { add(p.node.source?.value); },
            ExportNamedDeclaration(p) { if (p.node.source) add(p.node.source.value); },
            ExportAllDeclaration(p) { add(p.node.source?.value); },
            CallExpression(p) {
                if (p.node.callee?.type === 'Import' && p.node.arguments?.[0]?.type === 'StringLiteral') {
                    add(p.node.arguments[0].value);
                }
            }
        });
    } catch { /* unparseable → skip */ }
    return found;
}

/**
 * Verifies that every node_modules package imported by a component is actually
 * installed. Bare imports are resolved from node_modules at build/dev time, so a
 * missing package would fail there — this surfaces it early.
 */
async function checkExternalDependencies() {
    const registryPath = getComponentsJsPath(import.meta.url);
    const configPath = getConfigPath(import.meta.url);
    const projectRoot = getProjectRoot(import.meta.url);

    if (!await fs.pathExists(registryPath)) {
        return { pass: true, message: 'No components to check' };
    }

    try {
        const content = await fs.readFile(registryPath, 'utf-8');
        const entries = Object.entries(parseComponentsRegistry(content, registryPath));

        const categoryPathCache = new Map();
        if (await fs.pathExists(configPath)) {
            try {
                const config = await fs.readJson(configPath);
                for (const [cat, catMeta] of Object.entries(config.paths?.components || {})) {
                    categoryPathCache.set(cat, catMeta.path?.replace(/^[/\\]+/, '') || '');
                }
            } catch { /* config issues reported elsewhere */ }
        }

        const usedBy = new Map(); // packageRoot -> Set(component names)
        for (const [compName, meta] of entries) {
            const category = typeof meta === 'string' ? meta : (meta.category || '');
            const relPath = categoryPathCache.get(category);
            if (!relPath) continue;
            const jsPath = getSrcPath(import.meta.url, relPath, compName, `${compName}.js`);
            if (!await fs.pathExists(jsPath)) continue;

            const source = await fs.readFile(jsPath, 'utf-8');
            for (const spec of extractBareImports(source)) {
                const root = packageRootOf(spec);
                if (!usedBy.has(root)) usedBy.set(root, new Set());
                usedBy.get(root).add(compName);
            }
        }

        if (usedBy.size === 0) {
            return { pass: true, message: 'No external (node_modules) imports' };
        }

        const missing = [];
        for (const root of usedBy.keys()) {
            const pkgJson = path.join(projectRoot, 'node_modules', root, 'package.json');
            if (!await fs.pathExists(pkgJson)) missing.push(root);
        }

        if (missing.length === 0) {
            return { pass: true, message: `${usedBy.size} external package(s) imported, all installed` };
        }

        const pm = resolvePackageManager(projectRoot).name;
        const sortedMissing = missing.sort();
        return {
            warn: true,
            message: `${sortedMissing.length} imported package(s) not in node_modules: ${sortedMissing.join(', ')}`,
            suggestion: `Run "${installCommand(pm, sortedMissing.join(' '))}"`,
            details: sortedMissing.map((m) => `Install "${m}" — used by: ${Array.from(usedBy.get(m)).sort().join(', ')}`),
            findings: sortedMissing.map((m) => {
                const importers = Array.from(usedBy.get(m)).sort();
                return {
                    severity: 'warning',
                    code: 'deps.missing-external',
                    file: importers[0] || 'package.json',
                    line: null,
                    component: m,
                    message: `Imported package "${m}" is not installed in node_modules (used by: ${importers.join(', ')}).`,
                    fix: `Run "${installCommand(pm, m)}" to install "${m}".`
                };
            })
        };
    } catch (error) {
        return { warn: true, message: `Cannot check external dependencies: ${error.message}` };
    }
}

/**
 * Documentation: AGENTS guides, component inventories and the generated event catalog.
 * Read-only; `slice docs generate` is the fix.
 */
async function checkDocumentation() {
    const projectRoot = getProjectRoot(import.meta.url);
    const configPath = getConfigPath(import.meta.url);
    if (!fs.existsSync(configPath)) {
        return { warn: true, message: 'No sliceConfig.json', suggestion: 'Run `slice init`' };
    }

    try {
        const config = await fs.readJson(configPath);
        const catalog = await scanComponentCatalog({ projectRoot, config });
        const agents = await checkAgents({ projectRoot, catalog });
        const events = await checkEventDocs({ projectRoot });
        const issues = [...agents.issues, ...events.issues];
        if (issues.length === 0) {
            return { pass: true, message: 'AGENTS guides, inventories and event docs are current' };
        }
        const previewFiles = issues.slice(0, 6).join(', ') + (issues.length > 6 ? `, +${issues.length - 6} more` : '');
        return {
            warn: true,
            message: `${issues.length} documentation item(s): ${issues[0]}`,
            suggestion: 'Run `slice docs generate`',
            findings: [{
                severity: 'warning',
                code: 'docs.drift',
                file: 'AGENTS.md',
                line: null,
                component: 'Documentation',
                message: `${issues.length} generated doc file(s) out of date (${previewFiles}).`,
                fix: 'Run "slice docs generate" to regenerate AGENTS.md inventories, generated types, and event docs.'
            }]
        };
    } catch (error) {
        return { warn: true, message: `Could not check documentation: ${error.message}`, suggestion: 'Run `slice docs generate`' };
    }
}

/**
 * Main diagnostic command
 */
export {
    checkNodeVersion,
    checkDirectoryStructure,
    checkConfig,
    checkSeoConfiguration,
    checkTranslatorConfiguration,
    checkPort,
    checkDependencies,
    checkComponents,
    checkServerEntry,
    checkEvents,
    checkTooling,
    checkExternalDependencies
};

function normalizeDoctorFinding(finding) {
    return {
        severity: finding.severity === 'error' ? 'error' : 'warning',
        code: finding.code || 'doctor.issue',
        file: finding.file ?? null,
        line: finding.line ?? null,
        component: finding.component ?? null,
        prop: finding.prop ?? null,
        message: finding.message || '',
        fix: finding.fix ?? null
    };
}

function collectDoctorFindings(results) {
    const blocking = [];
    const advisory = [];

    for (const r of results) {
        if (r.pass) continue;
        if (Array.isArray(r.findings) && r.findings.length > 0) {
            for (const raw of r.findings) {
                const f = normalizeDoctorFinding(raw);
                if (f.severity === 'error') blocking.push(f);
                else advisory.push(f);
            }
            continue;
        }
        const severity = r.warn ? 'warning' : 'error';
        const fallback = normalizeDoctorFinding({
            severity,
            code: `doctor.${r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
            file: null,
            line: null,
            component: r.name,
            prop: null,
            message: r.message,
            fix: r.suggestion || null
        });
        if (severity === 'error') blocking.push(fallback);
        else advisory.push(fallback);
    }

    return { blocking, advisory };
}

async function executeChecks() {
    const checks = [
        { name: 'Node.js Version', fn: checkNodeVersion },
        { name: 'Project Structure', fn: checkDirectoryStructure },
        { name: 'Configuration', fn: checkConfig },
        { name: 'SEO', fn: checkSeoConfiguration },
        { name: 'Translator', fn: checkTranslatorConfiguration },
        { name: 'Port Availability', fn: checkPort },
        { name: 'Package Manager', fn: checkPackageManagerSetup },
        { name: 'Dependencies', fn: checkDependencies },
        { name: 'Components & Routes', fn: checkComponents },
        { name: 'Events', fn: checkEvents },
        { name: 'Documentation', fn: checkDocumentation },
        { name: 'Tooling', fn: checkTooling },
        { name: 'Server entry', fn: checkServerEntry },
        { name: 'External Dependencies', fn: checkExternalDependencies }
    ];

    const results = [];
    for (const check of checks) {
        const result = await check.fn();
        results.push({ ...result, name: check.name });
    }
    return results;
}

export default async function runDiagnostics(options = {}) {
    let format;
    try {
        format = resolveOutputFormat({ format: options?.format, json: options?.json }, SUPPORTED_FORMATS);
    } catch (error) {
        return reportAgenticError({
            command: 'slice doctor',
            code: 'cli.invalid-format',
            message: error.message,
            fix: `Re-run with one of: --format ${SUPPORTED_FORMATS.join('|')}.`,
            json: Boolean(options?.json)
        });
    }

    const fixMode = Boolean(options?.fix);
    const dryRun = Boolean(options?.dryRun);
    const strict = Boolean(options?.strict);
    const only = options?.only ?? null;
    const projectRoot = getProjectRoot(import.meta.url);

    let results = await executeChecks();
    let { blocking, advisory } = collectDoctorFindings(results);
    let fixReport = null;

    if (fixMode) {
        fixReport = await runDoctorFixes({
            projectRoot,
            findings: [...blocking, ...advisory],
            dryRun,
            only
        });
        if (!dryRun && fixReport.applied.length > 0) {
            results = await executeChecks();
            ({ blocking, advisory } = collectDoctorFindings(results));
        }
    }

    const issues = results.filter(r => !r.pass && !r.warn).length;
    const warnings = results.filter(r => r.warn).length;
    const passed = results.filter(r => r.pass).length;
    const allFindings = [...blocking, ...advisory];
    const fixErrors = fixReport?.errors?.length || 0;
    const ok = issues === 0 && (!strict || warnings === 0) && fixErrors === 0;

    const nextSteps = buildAgenticNextSteps({ blocking, advisory, command: 'slice doctor' });
    if (!fixMode) {
        const fixableCount = allFindings.filter((f) => Boolean(getFixer(f.code))).length;
        if (fixableCount > 0) {
            nextSteps.unshift(
                `Run "slice doctor --fix --dry-run" (or "slice doctor --fix") to automatically resolve ${fixableCount} deterministic finding(s).`
            );
        }
    } else if (dryRun && (fixReport?.applied?.length || 0) > 0) {
        nextSteps.unshift('Re-run "slice doctor --fix" (without --dry-run) to apply the planned fixes.');
    }
    if (allFindings.length > 0) {
        nextSteps.push('Run "slice doctor explain <code>" to inspect any rule with examples and remediation details.');
    }

    const payload = {
        ok,
        command: fixMode ? (dryRun ? 'slice doctor --fix --dry-run' : 'slice doctor --fix') : 'slice doctor',
        ...(strict ? { strict: true } : {}),
        summary: {
            errors: blocking.length,
            passed,
            warnings,
            failures: issues,
            blockingFindings: blocking.length,
            advisoryFindings: advisory.length
        },
        ...(fixReport ? { fixReport } : {}),
        checks: results.map((r) => ({
            name: r.name,
            status: r.pass ? 'pass' : r.warn ? 'warn' : 'fail',
            message: r.message,
            suggestion: r.suggestion || null
        })),
        findings: allFindings,
        nextSteps
    };

    if (format !== 'text') {
        emitFormattedResult({ format, payload, rules: RULE_CATALOG, version: CLI_VERSION });
        if (!ok) process.exitCode = 1;
        return payload;
    }

    Print.newLine();
    Print.title('Slice.js diagnostics');
    Print.newLine();

    // Avoid wide box-drawing tables in non-TTY / agent shells; keep compact scan lines.
    if (!process.stdout.isTTY || process.env.CI || process.env.SLICE_AGENT === '1') {
        for (const result of results) {
            const tag = result.pass ? 'PASS' : result.warn ? 'WARN' : 'FAIL';
            console.log(`[${tag}] ${result.name}: ${result.message}`);
        }
    } else {
        const table = new Table({
            head: [chalk.cyan.bold('Check'), chalk.cyan.bold('Status'), chalk.cyan.bold('Details')],
            colWidths: [25, 10, 55],
            style: {
                head: [],
                border: ['gray']
            },
            wordWrap: true
        });

        results.forEach(result => {
            let status;
            if (result.pass) {
                status = chalk.green('PASS');
            } else if (result.warn) {
                status = chalk.yellow('WARN');
            } else {
                status = chalk.red('FAIL');
            }

            const details = result.suggestion
                ? `${result.message}\n${chalk.gray('→ ' + result.suggestion)}`
                : result.message;

            table.push([result.name, status, details]);
        });

        console.log(table.toString());
    }

    if (fixReport) {
        Print.newLine();
        console.log(chalk.cyan.bold(`Fix report (${fixReport.dryRun ? 'dry-run' : 'applied'})`));
        if (fixReport.applied.length === 0 && fixReport.skipped.length === 0 && fixReport.errors.length === 0) {
            console.log('  No fixable findings matched.');
        } else {
            for (const item of fixReport.applied) {
                const verb = fixReport.dryRun ? 'PLAN' : 'FIXED';
                console.log(chalk.green(`  [${verb}] [${item.code}] ${item.file || 'project'}: ${item.action}`));
            }
            for (const item of fixReport.skipped) {
                console.log(chalk.yellow(`  [SKIP] [${item.code}] ${item.file || 'project'}: ${item.reason}`));
            }
            for (const item of fixReport.errors) {
                console.error(chalk.red(`  [ERR] [${item.code}] ${item.file || 'project'}: ${item.message}`));
            }
        }
    }

    Print.newLine();
    Print.separator();

    const depsResult = results.find(r => r.name === 'Dependencies');
    if (depsResult && depsResult.warn && Array.isArray(depsResult.missing) && depsResult.missing.length > 0) {
        const pm = resolvePackageManager(projectRoot).name;
        for (const pkg of depsResult.missing) {
            Print.info(`Missing: ${pkg}. Install with: ${installCommand(pm, `${pkg}@latest`)}`);
        }
    }

    if (issues === 0 && warnings === 0 && fixErrors === 0) {
        Print.success('All checks passed');
        Print.info('Your Slice.js project is correctly configured');
    } else {
        console.log(chalk.bold('Summary'));
        console.log(chalk.green(`  Passed: ${passed}`));
        if (warnings > 0) console.log(chalk.yellow(`  Warnings: ${warnings} (${advisory.length} finding(s))`));
        if (issues > 0) console.log(chalk.red(`  Failures: ${issues} (${blocking.length} blocking finding(s))`));

        Print.newLine();
        console.log(chalk.bold('Actionable findings'));

        if (blocking.length > 0) {
            Print.newLine();
            console.error(chalk.red.bold(`Errors (blocking — ${blocking.length})`));
            for (const finding of blocking) {
                console.error(formatAgenticIssue(finding));
            }
        }

        if (advisory.length > 0) {
            Print.newLine();
            console.log(chalk.yellow.bold(`Warnings (advisory — ${advisory.length})`));
            for (const finding of advisory) {
                console.log(formatAgenticIssue(finding));
            }
        }

        if (nextSteps.length > 0) {
            Print.newLine();
            console.log(chalk.cyan.bold('How to proceed'));
            nextSteps.forEach((step, idx) => Print.step(idx + 1, step));
        }

        Print.newLine();

        if (issues > 0 || fixErrors > 0) {
            Print.warning('Fix the blocking findings above: they block "slice build" and would ship a broken project');
            // A diagnostic command that always exits 0 cannot gate a pipeline.
            process.exitCode = 1;
        } else if (strict && warnings > 0) {
            Print.warning('Strict mode enabled (--strict): exiting with code 1 because advisory warnings are present');
            process.exitCode = 1;
        } else {
            Print.info('No blocking errors — warnings above are advisory and recommended to resolve');
        }
    }

    Print.separator();
    return { ok, blocking, advisory, nextSteps, ...(fixReport ? { fixReport } : {}) };
}
