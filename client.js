#!/usr/bin/env node
import { program } from "commander";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "node:child_process";
import { getProjectRoot, getSrcPath, getPath } from "./commands/utils/PathHelper.js";
import { loadConfigSync as sharedLoadConfigSync } from "./commands/utils/loadConfig.js";
import Print from "./commands/Print.js";
import {
  isLocalDelegationDisabled,
  isNonDelegatingCommand,
  findNearestLocalCliEntry,
  resolveLocalCliCandidate,
  shouldDelegateToLocalCli
} from './commands/utils/LocalCliDelegation.js';
import {
  detectPackageManager,
  getAvailablePackageManagers,
  isPackageManagerAvailable,
  resolvePackageManager,
  runScriptCommand,
  SUPPORTED_PACKAGE_MANAGERS
} from './commands/utils/PackageManager.js';
import { SLICE_SCRIPTS, verifySliceScriptsInPackageJson } from './commands/utils/sliceScripts.js';
import { isInteractive, shouldSuppressUpdateNotice } from './commands/utils/tty.js';
import { failNonInteractive, reportAgenticError } from './commands/utils/DiagnosticReporter.js';

const loadInquirer = async () => (await import("inquirer")).default;

async function syncAgentDocs({ quiet = false } = {}) {
  const projectRoot = getProjectRoot(import.meta.url);
  const { generateDocs, hasDocumentationScaffold } = await import('./commands/docs/index.js');
  if (!(await hasDocumentationScaffold(projectRoot))) return;
  try {
    await generateDocs({
      projectRoot,
      target: 'agents',
      silent: quiet
    });
  } catch (error) {
    if (!quiet) {
      Print.warning(`Could not update AGENTS.md: ${error.message} — re-run "slice docs generate agents".`);
    }
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const getCategories = () => {
  const config = sharedLoadConfigSync(import.meta.url);
  return config && config.paths?.components ? Object.keys(config.paths.components) : [];
};

// Helper to validate port number
function parsePort(value) {
  if (!value) return undefined;
  const port = parseInt(value, 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    reportAgenticError({
      command: 'slice',
      code: 'cli.invalid-port',
      message: `Invalid port "${value}". Must be an integer between 1 and 65535.`,
      fix: 'Pass a valid port number, e.g. "-p 3001".',
      json: process.argv.includes('--json')
    });
    process.exit(1);
  }
  return port;
}

async function withNodeEnv(env, fn) {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = env;
  try {
    return await fn();
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
}

// Function to run version check for all commands
async function runWithVersionCheck(commandFunction, ...args) {
  const wantsJson = process.argv.includes('--json');
  try {
    const globalOpts = program.opts();
    // Never pollute stdout with update notices during --json/--stdout, CI, non-TTY agent runs,
    // or production `slice start` (which keeps the process alive to serve traffic).
    const isStartCommand = process.argv.slice(2)[0] === 'start';
    const skipVersionCheck =
      isStartCommand ||
      process.env.SLICE_NO_VERSION_CHECK === '1' ||
      shouldSuppressUpdateNotice(process.argv, globalOpts);

    if (!skipVersionCheck) {
      const { default: updateManager } = await import("./commands/utils/updateManager.js");
      updateManager.notifyAvailableUpdates().catch(() => {});
    }

    const result = await commandFunction(...args);
    if (result === false && !process.exitCode) {
      process.exitCode = 1;
    }

    if (!skipVersionCheck) {
      const timer = setTimeout(async () => {
        try {
          const { default: versionChecker } = await import("./commands/utils/VersionChecker.js");
          versionChecker.checkForUpdates(false);
        } catch {
          /* intentional: non-critical background version check */
        }
      }, 100);
      timer.unref?.();
    }

    return result;
  } catch (error) {
    Print.stack(error);
    return reportAgenticError({
      command: `slice ${process.argv.slice(2).join(' ')}`.trim(),
      code: 'cli.execution-failed',
      message: error?.message || String(error),
      fix: 'Inspect the error above or re-run with SLICE_DEBUG=1 for a stack trace.',
      json: wantsJson
    });
  }
}

function maybeDelegateToLocalCli() {
  if (isLocalDelegationDisabled(process.env)) {
    return;
  }

  // `init` must run on the CLI the user invoked (a global install, `npx`,
  // `pnpm dlx slicejs-cli@latest`). Delegating to a copy found by walking up
  // from the current folder would scaffold with an unrelated project's
  // version, and a version that cannot install the framework fails halfway
  // while still walking the success path.
  if (isNonDelegatingCommand(process.argv.slice(2))) {
    return;
  }

  const currentEntryPath = fileURLToPath(import.meta.url);
  const localEntryPath = findNearestLocalCliEntry(process.cwd(), resolveLocalCliCandidate);

  if (!shouldDelegateToLocalCli(currentEntryPath, localEntryPath)) {
    return;
  }

  const child = spawnSync(
    process.execPath,
    [localEntryPath, ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: { ...process.env, SLICE_NO_LOCAL_DELEGATION: '1' }
    }
  );

  process.exit(child.status ?? 1);
}

maybeDelegateToLocalCli();

const sliceClient = program;

try {
  const pkgPath = path.join(__dirname, "./package.json");
  const pkgRaw = fs.readFileSync(pkgPath, "utf-8");
  const pkg = JSON.parse(pkgRaw);
  sliceClient.name("slice").version(pkg.version).description("Build, run and maintain Slice.js projects");
} catch {
  sliceClient.name("slice").version("0.0.0").description("Build, run and maintain Slice.js projects");
}

// INIT COMMAND
sliceClient
  .command("init")
  .description("Create a new Slice.js project")
  .argument("[name]", "Project name (defaults to my-slice-app)")
  .option("-y, --yes", "Skip prompts")
  .option("--pm <packageManager>", "Package manager to use (pnpm or npm). Auto-detected when omitted")
  .option("--json", "Print machine-readable JSON")
  .action(async (name, options) => {
    const asJson = Boolean(options?.json);
    let projectName = name ? name.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '') : 'my-slice-app';
    if (!options.yes) {
      if (!isInteractive() || asJson) {
        failNonInteractive({
          command: 'slice init',
          reason: asJson
            ? 'JSON mode requires non-interactive flags.'
            : 'Interactive project name prompt requires a TTY.',
          fixCommand: `slice init ${projectName} -y${options.pm ? ` --pm ${options.pm}` : ''}${asJson ? ' --json' : ''}`,
          json: asJson
        });
        return;
      }
      const inquirer = await loadInquirer();
      const answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'projectName',
          message: 'What is the name of your project?',
          default: projectName,
          filter: (input) => input.trim()
            .toLowerCase()
            .replace(/\s+/g, '-')
            .replace(/[^a-z0-9-]/g, '')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, ''),
          validate: (input) => {
            if (!input || !input.trim()) return 'Project name cannot be empty';
            if (input.includes('/') || input.includes('\\')) return 'Use a simple name, not a path';
            return true;
          }
        }
      ]);
      projectName = answers.projectName;
    }

    // Resolve the package manager: --pm flag → detection → interactive prompt.
    let packageManager = options.pm;
    if (packageManager && !SUPPORTED_PACKAGE_MANAGERS.includes(packageManager)) {
      reportAgenticError({
        command: 'slice init',
        code: 'init.unsupported-pm',
        message: `Unsupported package manager "${packageManager}".`,
        fix: `Re-run with --pm set to one of: ${SUPPORTED_PACKAGE_MANAGERS.join(', ')}.`,
        json: asJson
      });
      return;
    }
    if (packageManager && !isPackageManagerAvailable(packageManager)) {
      reportAgenticError({
        command: 'slice init',
        code: 'init.pm-unavailable',
        message: `Package manager "${packageManager}" is not available on this system.`,
        fix: `Install "${packageManager}" or re-run with another available --pm.`,
        json: asJson
      });
      return;
    }
    if (!packageManager) {
      const detected = detectPackageManager(null);
      if (detected) {
        packageManager = detected.name;
      } else if (!options.yes && !asJson && isInteractive()) {
        const available = getAvailablePackageManagers();
        if (available.length === 0) {
          reportAgenticError({
            command: 'slice init',
            code: 'init.no-pm',
            message: 'No supported package manager found (pnpm or npm).',
            fix: 'Install pnpm or npm and re-run "slice init".',
            json: asJson
          });
          return;
        }
        const inquirer = await loadInquirer();
        const { pm } = await inquirer.prompt([
          {
            type: 'list',
            name: 'pm',
            message: 'Which package manager do you want to use?',
            choices: available,
            default: available.includes('pnpm') ? 'pnpm' : available[0]
          }
        ]);
        packageManager = pm;
      } else {
        const available = getAvailablePackageManagers();
        packageManager = available.includes('pnpm') ? 'pnpm' : available[0];
        if (!packageManager) {
          reportAgenticError({
            command: 'slice init',
            code: 'init.no-pm',
            message: 'No supported package manager found (pnpm or npm).',
            fix: 'Install pnpm or npm and re-run "slice init".',
            json: asJson
          });
          return;
        }
      }
    }

    const projectDir = path.resolve(projectName);

    if (fs.existsSync(projectDir)) {
      const contents = fs.readdirSync(projectDir);
      if (contents.length > 0) {
        if (options.yes || asJson || !isInteractive()) {
          reportAgenticError({
            command: 'slice init',
            code: 'init.dir-not-empty',
            file: projectName,
            message: `Directory "${projectName}" already exists and is not empty.`,
            fix: `Choose an empty directory name (e.g. "slice init ${projectName}-2 -y") or clean "${projectName}" first.`,
            json: asJson
          });
          return;
        }
        const inquirer = await loadInquirer();
        const { overwrite } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'overwrite',
            message: `Directory "${projectName}" already exists and is not empty. Continue?`,
            default: false
          }
        ]);
        if (!overwrite) {
          Print.info('Initialization cancelled.');
          return;
        }
      }
    } else {
      fs.mkdirSync(projectDir, { recursive: true });
    }

    process.chdir(projectDir);
    process.env.INIT_CWD = projectDir;

    await runWithVersionCheck(async () => {
      const { default: initializeProject } = await import("./commands/init/init.js");
      return await initializeProject({ packageManager, json: asJson });
    });
  });

// VERSION COMMAND
sliceClient
  .command("version")
  .alias("v")
  .description("Show version information and check for updates")
  .option("--json", "Print machine-readable JSON")
  .option("--offline", "Skip registry lookup and report installed versions only")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: versionChecker } = await import("./commands/utils/VersionChecker.js");
      await versionChecker.showVersionInfo(options);
      return true;
    });
  });

// BUILD COMMAND
const buildCommand = sliceClient.command("build")
  .description("Build for production")
  .action(async (options) => {
    await withNodeEnv('production', () => runWithVersionCheck(async () => {
      const { default: build } = await import('./commands/build/build.js');
      const ok = await build(options);
      if (ok === false) process.exitCode = 1;
      return ok;
    }));
  });

buildCommand
  .command("clean")
  .description("Remove all generated bundles")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    const asJson = Boolean(options?.json || buildCommand.opts().json);
    await runWithVersionCheck(async () => {
      const { cleanBundles } = await import('./commands/bundle/bundle.js');
      return await cleanBundles({ ...options, json: asJson });
    });
  });

buildCommand
  .command("info")
  .description("Show information about generated bundles")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    const asJson = Boolean(options?.json || buildCommand.opts().json);
    await runWithVersionCheck(async () => {
      const { bundleInfo } = await import('./commands/bundle/bundle.js');
      return await bundleInfo({ ...options, json: asJson });
    });
  });

buildCommand
  .option("-a, --analyze", "Analyze project dependencies without bundling")
  .option("-v, --verbose", "Show detailed output")
  .option("--no-minify", "Disable minification (enabled by default)")
  .option("--no-obfuscate", "Disable obfuscation (enabled by default, no prop mangling)")
  .option("--preview", "Start preview server after build")
  .option("--serve", "Start preview server without building")
  // Strict is the default now. `--strict-external` is kept so existing CI
  // scripts keep working — commander rejects unknown options, so dropping it
  // would break them outright. It is a no-op that asks for the default.
  .option("--strict-external", "Fail the build if a node_modules dependency cannot be resolved (default)")
  .option("--no-strict-external", "Allow the build to continue when a node_modules dependency cannot be resolved")
  .option("--allow-unoptimized", "Succeed even if some files could not be minified and shipped as-is")
  .option("--no-validate", "Skip component prop validation before building")
  .option("--sourcemap", "Emit a source map (.map) next to each minified bundle")
  .option("--hash-filenames", "Add a content hash to bundle filenames for immutable CDN caching (default)")
  .option("--no-hash-filenames", "Keep stable bundle filenames without content hashes")
  .option("--compress", "Precompress dist assets to .gz and .br (brotli) for static serving")
  .option("--include-devtools", "Include dev-only Structural DevTools panels in the production framework bundle")
  .option("--skip-clean", "Skip cleaning dist before build")
  .option("--json", "Print machine-readable JSON build report, findings, and next steps");

// EXPORT COMMAND - STATIC HOST PACKAGE (experimental)
sliceClient
  .command("export")
  .description("Package the production build for a static host (experimental)")
  .option("-o, --out <dir>", "Output directory", "dist-static")
  .option("--from-dist", "Reuse dist/ instead of running a build")
  .option("--host <name>", "Host rules: cloudflare, netlify, vercel, nginx, github, s3, none (default: cloudflare)")
  .option("--seo <file>", "SEO manifest (auto-detected: seo.json / public/seo.json)")
  .option("--origin <url>", "Canonical origin override for prerendered pages")
  .option("--images <file>", "Social card manifest (auto-detected: public/og/manifest.json)")
  .option("--no-prerender", "Only the SPA shell and host rules")
  .option("--spa", "Serve unknown routes with index.html (SPA fallback)")
  .option("--keep-components", "Keep /Components in the export (component source is fetchable)")
  .option("--check", "Validate an existing export without writing")
  .option("--dry-run", "Report what would be written without writing")
  .option("--sourcemap", "Emit source maps (not recommended for a public export)")
  .option("--hash-filenames", "Add a content hash to bundle filenames for immutable CDN caching (default)")
  .option("--no-hash-filenames", "Keep stable bundle filenames without content hashes")
  .option("--compress", "Precompress dist assets (delegated to build)")
  .option("--no-minify", "Disable minification (enabled by default)")
  .option("--no-obfuscate", "Disable obfuscation (enabled by default)")
  .option("--json", "Print machine-readable JSON (for export, --check, and --dry-run)")
  .action(async (options) => {
    await withNodeEnv('production', () => runWithVersionCheck(async () => {
      const { default: exportStatic } = await import('./commands/export/export.js');
      const ok = await exportStatic(options);
      if (ok === false) process.exitCode = 1;
      return ok;
    }));
  });

// DEV COMMAND (DEVELOPMENT)
sliceClient
  .command("dev")
  .description("Start the development server")
  .option("-p, --port <port>", "Port for development server")
  .option("--no-hmr", "Disable hot module reload (enabled by default)")
  .action(async (options) => {
    await withNodeEnv('development', () => runWithVersionCheck(async () => {
      const { default: startServer } = await import("./commands/startServer/startServer.js");
      return await startServer({
        mode: 'development',
        port: parsePort(options.port),
        watch: options.hmr
      });
    }));
  });

// START COMMAND - PRODUCTION MODE
sliceClient
  .command("start")
  .description("Serve the production build")
  .option("-p, --port <port>", "Port for server")
  .action(async (options) => {
    process.env.NODE_ENV = 'production';
    await runWithVersionCheck(async () => {
      const { default: startServer } = await import("./commands/startServer/startServer.js");
      return await startServer({
        mode: 'production',
        port: parsePort(options.port)
      });
    });
  });

// COMPONENT COMMAND GROUP - For local component management
const componentCommand = sliceClient.command("component").alias("comp").description("Manage project components");

// CREATE LOCAL COMPONENT
componentCommand
  .command("create [name]")
  .alias("new")
  .description("Create a component")
  .option("-c, --category <category>", "Component category (e.g. Visual, Service, AppComponents). Skips the prompt when provided.")
  .option("--json", "Print machine-readable JSON")
  .action(async (name, options) => {
    const asJson = Boolean(options?.json);
    await runWithVersionCheck(async () => {
      const categories = getCategories();
      if (categories.length === 0) {
        return reportAgenticError({
          command: 'slice component create',
          code: 'config.no-categories',
          file: 'src/sliceConfig.json',
          message: 'No component categories found in your project configuration.',
          fix: 'Run "slice init -y" or declare paths.components in src/sliceConfig.json.',
          json: asJson
        });
      }

      let componentName = name;
      let category = options.category;

      const prompts = [];
      if (!componentName) {
        prompts.push({
          type: "input",
          name: "componentName",
          message: "Enter the component name:",
          validate: (input) => {
            if (!input) return "Component name cannot be empty";
            if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(input)) {
              return "Component name must start with a letter and contain only alphanumeric characters";
            }
            return true;
          },
        });
      }
      if (!category) {
        prompts.push({
          type: "list",
          name: "category",
          message: "Select the component category:",
          choices: categories,
        });
      }

      if (prompts.length > 0) {
        if (!isInteractive() || asJson) {
          return failNonInteractive({
            command: 'slice component create',
            reason: 'Missing required component name or --category in non-interactive mode.',
            fixCommand: `slice component create ${componentName || '<ComponentName>'} -c ${category || categories[0]}${asJson ? ' --json' : ''}`,
            json: asJson
          });
        }
        const inquirer = await loadInquirer();
        const answers = await inquirer.prompt(prompts);
        componentName = componentName ?? answers.componentName;
        category = category ?? answers.category;
      }

      const [{ default: createComponent }, { default: listComponents }] = await Promise.all([
        import("./commands/createComponent/createComponent.js"),
        import("./commands/listComponents/listComponents.js")
      ]);
      const result = createComponent(componentName, category, { json: asJson });
      if (result) {
        if (!asJson) {
          Print.success(`Component '${componentName}' created successfully in category '${category}'`);
          listComponents({ category });
        } else {
          // Keep components.js synced without printing a table over JSON stdout
          listComponents({ category, quiet: true });
        }
        await syncAgentDocs({ quiet: asJson });
        return true;
      }
      return false;
    });
  });

// LIST LOCAL COMPONENTS
componentCommand
  .command("list")
  .alias("ls")
  .description("List local components")
  .option("-a, --all", "List every component, not just a category summary")
  .option("-c, --category <category>", "Only one category")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: listComponents } = await import("./commands/listComponents/listComponents.js");
      return listComponents(options);
    });
  });

// DELETE LOCAL COMPONENT
componentCommand
  .command("delete [name]")
  .alias("remove")
  .description("Delete a component")
  .option("-c, --category <category>", "Component category. Skips the category prompt when provided.")
  .option("-y, --yes", "Skip the confirmation prompt (for non-interactive use)")
  .option("--json", "Print machine-readable JSON")
  .action(async (name, options) => {
    const asJson = Boolean(options?.json);
    await runWithVersionCheck(async () => {
      const categories = getCategories();
      if (categories.length === 0) {
        return reportAgenticError({
          command: 'slice component delete',
          code: 'config.no-categories',
          file: 'src/sliceConfig.json',
          message: 'No component categories available in configuration.',
          fix: 'Run "slice init -y" or declare paths.components in src/sliceConfig.json.',
          json: asJson
        });
      }

      try {
        let category = options.category;
        let componentName = name;

        if (!category) {
          if (!isInteractive() || asJson) {
            return failNonInteractive({
              command: 'slice component delete',
              reason: 'Missing --category in non-interactive mode.',
              fixCommand: `slice component delete ${componentName || '<ComponentName>'} -c ${categories[0]} -y${asJson ? ' --json' : ''}`,
              json: asJson
            });
          }
          const inquirer = await loadInquirer();
          const categoryAnswer = await inquirer.prompt([
            {
              type: "list",
              name: "category",
              message: "Select the component category:",
              choices: categories,
            }
          ]);
          category = categoryAnswer.category;
        }

        const config = sharedLoadConfigSync(import.meta.url);
        if (!config) {
          return reportAgenticError({
            command: 'slice component delete',
            code: 'config.load-failed',
            file: 'src/sliceConfig.json',
            message: 'Could not load configuration.',
            fix: 'Ensure src/sliceConfig.json exists and contains valid JSON.',
            json: asJson
          });
        }

        if (!config.paths.components[category]) {
          return reportAgenticError({
            command: 'slice component delete',
            code: 'component.invalid-category',
            file: 'src/sliceConfig.json',
            message: `Invalid category: '${category}'. Available categories: ${categories.join(", ")}.`,
            fix: `Re-run with -c set to one of: ${categories.join(", ")}.`,
            json: asJson
          });
        }

        const categoryPath = config.paths.components[category].path;
        const fullPath = getSrcPath(import.meta.url, categoryPath);

        if (!fs.existsSync(fullPath)) {
          return reportAgenticError({
            command: 'slice component delete',
            code: 'component.category-path-missing',
            file: categoryPath,
            message: `Category path does not exist: ${categoryPath}.`,
            fix: `Check paths.components.${category}.path in src/sliceConfig.json.`,
            json: asJson
          });
        }

        if (!componentName) {
          const components = fs.readdirSync(fullPath).filter(item => {
            const itemPath = path.join(fullPath, item);
            return fs.statSync(itemPath).isDirectory();
          });

          if (components.length === 0) {
            if (!asJson) Print.info(`No components found in category '${category}'`);
            return true;
          }

          if (!isInteractive() || asJson) {
            return failNonInteractive({
              command: 'slice component delete',
              reason: 'Missing component name in non-interactive mode.',
              fixCommand: `slice component delete <ComponentName> -c ${category} -y${asJson ? ' --json' : ''}`,
              json: asJson
            });
          }

          const inquirer = await loadInquirer();
          const componentAnswer = await inquirer.prompt([
            {
              type: "list",
              name: "componentName",
              message: "Select the component to delete:",
              choices: components,
            }
          ]);
          componentName = componentAnswer.componentName;
        }

        if (!options.yes) {
          if (!isInteractive() || asJson) {
            return failNonInteractive({
              command: 'slice component delete',
              reason: `Deleting '${componentName}' requires confirmation in non-interactive mode.`,
              fixCommand: `slice component delete ${componentName} -c ${category} -y${asJson ? ' --json' : ''}`,
              json: asJson
            });
          }
          const inquirer = await loadInquirer();
          const { confirm } = await inquirer.prompt([
            {
              type: "confirm",
              name: "confirm",
              message: `Are you sure you want to delete '${componentName}' from '${category}'?`,
              default: false,
            }
          ]);
          if (!confirm) {
            Print.info("Delete operation cancelled");
            return false;
          }
        }

        const [{ default: deleteComponent }, { default: listComponents }] = await Promise.all([
          import("./commands/deleteComponent/deleteComponent.js"),
          import("./commands/listComponents/listComponents.js")
        ]);
        if (deleteComponent(componentName, category, { json: asJson })) {
          if (!asJson) {
            Print.success(`Component ${componentName} deleted successfully`);
            listComponents({ category });
          } else {
            listComponents({ category, quiet: true });
          }
          await syncAgentDocs({ quiet: asJson });
          return true;
        }
        return false;
      } catch (error) {
        return reportAgenticError({
          command: 'slice component delete',
          code: 'component.delete-failed',
          message: `Deleting component failed: ${error.message}`,
          fix: 'Verify the component name and category, then re-run "slice component delete <Name> -c <Category> -y".',
          json: asJson
        });
      }
    });
  });

// REGISTRY COMMAND GROUP - For component registry operations
const registryCommand = sliceClient.command("registry").alias("reg").description("Manage registry components");

// SKILL COMMAND GROUP - Claude Code skill fetched from the docs repo
const skillCommand = sliceClient.command("skill").description("Manage the developer skill");

skillCommand
  .command("add")
  .alias("install")
  .description("Install the slice-js-developer skill into .claude/skills/")
  .option("-f, --force", "Overwrite an already-installed skill without prompting")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { addSkill } = await import("./commands/skill/skill.js");
      return await addSkill({ force: options.force, json: Boolean(options.json) });
    });
  });

// DOCUMENTATION COMMAND GROUP - Framework and Slice.js Components docs
const docsCommand = sliceClient.command("docs").description("Search docs and generate project documentation");

docsCommand
  .command("list")
  .description("List documentation from the framework, Components catalog, or both")
  .option("-s, --source <source>", "Documentation source: framework, components, or all", "all")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { runDocsList } = await import('./commands/docs/docs.js');
      return await runDocsList(options);
    });
  });

docsCommand
  .command("search <query>")
  .description("Search framework and Slice.js Components documentation")
  .option("-s, --source <source>", "Documentation source: framework, components, or all", "all")
  .option("-m, --max-results <number>", "Maximum number of results", "5")
  .option("--snippets-per-doc <number>", "Maximum snippets per result", "3")
  .option("--json", "Print machine-readable JSON")
  .action(async (query, options) => {
    await runWithVersionCheck(async () => {
      const { runDocsSearch } = await import('./commands/docs/docs.js');
      return await runDocsSearch(query, options);
    });
  });

docsCommand
  .command("get <ids...>")
  .description("Retrieve the authored Markdown for one or more documents")
  .option("-s, --source <source>", "Documentation source: framework, components, or all", "all")
  .option("--stdout", "Print only the authored Markdown")
  .option("--json", "Print machine-readable JSON")
  .action(async (ids, options) => {
    await runWithVersionCheck(async () => {
      const { runDocsGet } = await import('./commands/docs/docs.js');
      return await runDocsGet(ids, options);
    });
  });

docsCommand
  .command("generate [target]")
  .description("Generate project documentation: all, agents, types, events, or components")
  .option("-o, --output <path>", "Custom types output path", "src/slice-build.generated.d.ts")
  .option("--preset <name>", "Diagram theme preset: slice-engineering, slice-minimal, blueprint-cad, sketch-board, monochrome-print")
  .option("--style <preset>", "Alias for --preset (engineering or minimal)")
  .option("--json", "Print machine-readable JSON")
  .action(async (target, options) => {
    await runWithVersionCheck(async () => {
      const { generateDocs } = await import('./commands/docs/index.js');
      const res = await generateDocs({
        projectRoot: getProjectRoot(import.meta.url),
        target: target || 'all',
        outputPath: options.output,
        preset: options.preset,
        style: options.style,
        json: Boolean(options?.json)
      });
      return res?.ok !== false;
    });
  });

docsCommand
  .command("check [target]")
  .description("Check generated project documentation for drift: all, agents, types, events, or components")
  .option("--json", "Print machine-readable JSON findings and next steps")
  .action(async (target, options) => {
    await runWithVersionCheck(async () => {
      const { checkDocs } = await import('./commands/docs/index.js');
      const result = await checkDocs({
        projectRoot: getProjectRoot(import.meta.url),
        target: target || 'all',
        json: Boolean(options?.json)
      });
      return result.ok;
    });
  });

// DIAGRAM COMMAND - Interactive component & event hierarchy diagrams + multi-format export
sliceClient
  .command("diagram")
  .description("Generate or export component & event diagrams (HTML, SVG, Draw.io, Excalidraw, D2, Mermaid, ASCII, JSON)")
  .option("--view <route>", "Scope hierarchy to a specific route path or route component (e.g. /dashboard)")
  .option("--component <name>", "Scope to a component's upstream/downstream neighborhood")
  .option("--events", "Generate or export the project event flow graph instead of component hierarchy")
  .option("--namespace <ns>", "Filter event graph to a single namespace (used with --events)")
  .option("--depth <n>", "Maximum traversal depth (non-negative integer)")
  .option("--direction <dir>", "Neighborhood direction for --component: both, downstream, or upstream", "both")
  .option("--layout <orientation>", "Layout orientation: TD (top-down) or LR (left-right)")
  .option("--preset <name>", "Visual/export preset: slice-engineering, slice-minimal, drawio-classic, sketch-board, blueprint-cad, monochrome-print")
  .option("--style <preset>", "Alias for --preset (engineering, minimal, drawio, sketch, blueprint, monochrome)")
  .option("--format <fmt>", "Output format: ascii, mmd, html, svg, drawio, excalidraw, d2, or json")
  .option("-o, --out <path>", "Write output to a custom file path (auto-infers format from extension)")
  .option("--open", "Generate interactive HTML and open it in the default browser")
  .option("--hide-services", "Exclude Service singletons from the diagram")
  .option("--hide-visual", "Exclude Visual UI primitives from the diagram")
  .option("--no-lazy", "Exclude lazy MultiRoute sub-views")
  .option("--include-tests", "Include internal test harness routes/components (excluded by default)")
  .option("--exclude <items>", "Comma-separated routes or component names to hide (e.g. /404,NotFound)")
  .option("--group-by <mode>", "Group nodes visually: shell (MultiRoute lazy views), category (C4 domain boxes), or none", "shell")
  .option("--heatmap", "Color component cards by source weight (KB) for bundle audits")
  .option("--json", "Print machine-readable JSON graph")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { runDiagramCommand } = await import('./commands/diagram/diagram.js');
      return await runDiagramCommand(options, getProjectRoot(import.meta.url));
    });
  });

skillCommand
  .command("update")
  .description("Update the installed skill to the latest compatible version")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { updateSkill } = await import("./commands/skill/skill.js");
      return await updateSkill({ json: Boolean(options?.json) });
    });
  });

skillCommand
  .command("status")
  .description("Show installed vs latest skill version")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { statusSkill } = await import("./commands/skill/skill.js");
      return await statusSkill(options);
    });
  });

// TYPES COMMAND GROUP - TypeScript declarations from static props
const typesCommand = sliceClient.command("types").description("Generate TypeScript declarations");

typesCommand
  .command("generate")
  .description("Generate src/slice-build.generated.d.ts for slice.build autocomplete")
  .option("-o, --output <path>", "Custom output path", "src/slice-build.generated.d.ts")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { runGenerateTypes } = await import('./commands/types/types.js');
      const projectRoot = getProjectRoot(import.meta.url);
      const outputPath = path.isAbsolute(options.output)
        ? options.output
        : path.join(projectRoot, options.output);

      return await runGenerateTypes({
        projectRoot,
        outputPath,
        json: Boolean(options?.json)
      });
    });
  });

// GET COMPONENTS FROM REGISTRY
registryCommand
  .command("get [components...]")
  .description("Install components from the registry")
  .option("-f, --force", "Force overwrite existing components")
  .option("-s, --service", "Install Service components instead of Visual")
  .option("--no-deps", "Do not resolve and install component dependencies")
  .option("--json", "Print machine-readable JSON")
  .action(async (components, options) => {
    const asJson = Boolean(options?.json);
    await runWithVersionCheck(async () => {
      const { default: getComponent } = await import("./commands/getComponent/getComponent.js");
      const ok = await getComponent(components, {
        force: options.force,
        service: options.service,
        deps: options.deps,
        json: asJson
      });
      if (ok) await syncAgentDocs({ quiet: asJson });
      return ok;
    });
  });

// LIST REGISTRY COMPONENTS
registryCommand
  .command("list")
  .alias("ls")
  .description("List registry components")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { listComponents: listRemoteComponents } = await import("./commands/getComponent/getComponent.js");
      return await listRemoteComponents(options);
    });
  });

// SYNC COMPONENTS FROM REGISTRY
registryCommand
  .command("sync")
  .description("Check, diff, or update installed official components")
  .option("--check", "Read-only check for upstream updates, local modifications, and conflicts")
  .option("--diff [component]", "Show file-level diff and recent upstream changes (optionally for one component)")
  .option("-y, --yes", "Skip confirmation and apply safe updates while preserving local modifications")
  .option("-f, --force", "Force overwrite even locally modified or diverged components without confirmation")
  .option("--include-service", "Also update Service components during sync")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    const asJson = Boolean(options?.json);
    await runWithVersionCheck(async () => {
      const { syncComponents } = await import("./commands/getComponent/getComponent.js");
      const ok = await syncComponents({
        check: options.check,
        diff: options.diff,
        yes: options.yes,
        force: options.force,
        includeService: options.includeService,
        json: asJson
      });
      if (ok && !options.check && !options.diff) await syncAgentDocs({ quiet: asJson });
      return ok;
    });
  });

// SHORTCUTS - Top-level convenient commands
sliceClient
  .command("get [components...]")
  .description("Install components from the registry")
  .option("-f, --force", "Force overwrite existing components")
  .option("-s, --service", "Install Service components instead of Visual")
  .option("--no-deps", "Do not resolve and install component dependencies")
  .option("--json", "Print machine-readable JSON")
  .action(async (components, options) => {
    const asJson = Boolean(options?.json);
    await runWithVersionCheck(async () => {
      if (!components || components.length === 0) {
        return reportAgenticError({
          command: 'slice get',
          code: 'cli.missing-argument',
          message: 'No component names were provided to "slice get".',
          fix: 'Pass one or more component names (e.g. "slice get Button Card" or "slice get FetchManager --service"), or run "slice browse --json".',
          json: asJson
        });
      }

      const { default: getComponent } = await import("./commands/getComponent/getComponent.js");
      const ok = await getComponent(components, {
        force: options.force,
        service: options.service,
        deps: options.deps,
        json: asJson
      });
      if (ok) await syncAgentDocs({ quiet: asJson });
      return ok;
    });
  });

sliceClient
  .command("browse")
  .description("Browse registry components")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { listComponents: listRemoteComponents } = await import("./commands/getComponent/getComponent.js");
      return await listRemoteComponents(options);
    });
  });

sliceClient
  .command("sync")
  .description("Check, diff, or update installed official components")
  .option("--check", "Read-only check for upstream updates, local modifications, and conflicts")
  .option("--diff [component]", "Show file-level diff and recent upstream changes (optionally for one component)")
  .option("-y, --yes", "Skip confirmation and apply safe updates while preserving local modifications")
  .option("-f, --force", "Force overwrite even locally modified or diverged components without confirmation")
  .option("--include-service", "Also update Service components during sync")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    const asJson = Boolean(options?.json);
    await runWithVersionCheck(async () => {
      const { syncComponents } = await import("./commands/getComponent/getComponent.js");
      const ok = await syncComponents({
        check: options.check,
        diff: options.diff,
        yes: options.yes,
        force: options.force,
        includeService: options.includeService,
        json: asJson
      });
      if (ok && !options.check && !options.diff) await syncAgentDocs({ quiet: asJson });
      return ok;
    });
  });

// LIST COMMAND - Quick shortcut for listing local components
sliceClient
  .command("list")
  .description("List local components")
  .option("-a, --all", "List every component, not just a category summary")
  .option("-c, --category <category>", "Only one category")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: listComponents } = await import("./commands/listComponents/listComponents.js");
      return listComponents(options);
    });
  });

// DOCTOR COMMAND - Diagnose project issues
const doctorCommand = sliceClient
  .command("doctor")
  .alias("diagnose")
  .description("Check project health and apply deterministic fixes")
  .enablePositionalOptions()
  .option("--format <format>", "Output format: text, json, toon, sarif, md")
  .option("--json", "Alias for --format json")
  .option("--fix", "Apply deterministic artifact and AST fixes")
  .option("--dry-run", "Preview fixes without modifying files (use with --fix)")
  .option("--only <codes>", "Comma-separated rule codes to fix with --fix")
  .option("--strict", "Exit with code 1 when advisory warnings are present")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: runDiagnostics } = await import("./commands/doctor/doctor.js");
      await runDiagnostics({
        format: options.format,
        json: options.json,
        fix: options.fix,
        dryRun: options.dryRun,
        only: options.only,
        strict: options.strict
      });
    });
  });

doctorCommand
  .command("rules")
  .description("List all Slice doctor diagnostic rules")
  .option("-c, --category <category>", "Filter rules by category")
  .option("-s, --severity <severity>", "Filter rules by severity: error or warning")
  .option("--fixable", "Show only rules with automated --fix support")
  .option("--format <format>", "Output format: text, json, toon, md")
  .option("--json", "Alias for --format json")
  .action(async (options, command) => {
    const parentOpts = command?.parent?.opts?.() || {};
    await runWithVersionCheck(async () => {
      const { runDoctorRules } = await import("./commands/doctor/rulesCmd.js");
      await runDoctorRules({
        category: options.category,
        severity: options.severity,
        fixable: options.fixable,
        format: options.format ?? parentOpts.format,
        json: options.json ?? parentOpts.json
      });
    });
  });

doctorCommand
  .command("explain <code>")
  .description("Explain a specific Slice doctor rule code with before/after guidance")
  .option("--format <format>", "Output format: text, json, toon, md")
  .option("--json", "Alias for --format json")
  .action(async (code, options, command) => {
    const parentOpts = command?.parent?.opts?.() || {};
    await runWithVersionCheck(async () => {
      const { runDoctorExplain } = await import("./commands/doctor/rulesCmd.js");
      await runDoctorExplain(code, {
        format: options.format ?? parentOpts.format,
        json: options.json ?? parentOpts.json
      });
    });
  });

// LINT COMMAND
sliceClient
  .command("lint [paths...]")
  .description("Run ESLint in this project")
  .option("--fix", "Apply automatic fixes")
  .option("--no-types", "Do not refresh the generated declarations")
  .option("--json", "Print machine-readable JSON findings")
  .action(async (paths, options) => {
    await runWithVersionCheck(async () => {
      const { default: lintCommand } = await import('./commands/lint/lint.js');
      return await lintCommand({ paths, fix: options.fix, types: options.types, json: options.json }, getProjectRoot(import.meta.url));
    });
  });

const setupCommand = sliceClient
  .command("setup")
  .description("Add optional tooling to an existing project");

setupCommand
  .command("lint")
  .description("Install ESLint and add the shared Slice config")
  .option("--dry-run", "Show what would change, write nothing")
  .option("--with-types", "Also install TypeScript and add a typecheck script")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: setupLintCommand } = await import('./commands/setup/lint.js');
      return await setupLintCommand(options, getProjectRoot(import.meta.url));
    });
  });

// TYPECHECK COMMAND
sliceClient
  .command("typecheck")
  .description("Type-check the project with its own TypeScript (jsconfig.json)")
  .option("-p, --project <path>", "Config file (default: jsconfig.json, then tsconfig.json)")
  .option("--no-types", "Do not refresh the generated declarations")
  .option("--json", "Print machine-readable JSON diagnostics")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: typecheckCommand } = await import('./commands/typecheck/typecheck.js');
      return await typecheckCommand(options, getProjectRoot(import.meta.url));
    });
  });

// SEO COMMANDS
const seoCommand = sliceClient
  .command("seo")
  .description("SEO helpers");

seoCommand
  .command("sitemap")
  .description("Write public/sitemap.xml (and robots.txt) from seo.json")
  .option("--yes", "overwrite existing files without asking")
  .option("--dry-run", "show what would change, write nothing")
  .option("--json", "Print machine-readable JSON findings")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: seoSitemap } = await import("./commands/seo/sitemap.js");
      return await seoSitemap(options, getProjectRoot(import.meta.url));
    });
  });

seoCommand
  .command("check")
  .description("Validate seo.json and the committed sitemap (exit 1 on drift)")
  .option("--json", "Print machine-readable JSON findings")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: seoCheck } = await import("./commands/seo/check.js");
      return await seoCheck(options, getProjectRoot(import.meta.url));
    });
  });

seoCommand
  .command("images")
  .alias("og")
  .description("Generate the 1200x630 social card each route advertises")
  .option("--only <routes>", "comma-separated routes to render")
  .option("--base-url <url>", "use a running server instead of booting one")
  .option("--check", "verify the committed cards, no browser")
  .option("--dry-run", "capture and compose, write nothing")
  .option("--selector <css>", "element to capture instead of the viewport")
  .option("--out <dir>", "write the cards somewhere else (default: from seo.json)")
  .option("--runner <file>", "module exporting prepare(page, route) / capture")
  .option("--storage-state <file>", "Playwright storage state for a logged-in capture")
  .option("--json", "Print machine-readable JSON findings")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: seoImages } = await import("./commands/seo/images.js");
      return await seoImages(options, getProjectRoot(import.meta.url));
    });
  });

// TRANSLATOR COMMANDS
const translatorCommand = sliceClient
  .command("translator")
  .alias("i18n")
  .description("Translator helpers");

translatorCommand
  .command("init")
  .description("Add the translator block to sliceConfig.json and create src/locales/<locale>.json")
  .option("--locales <list>", "comma-separated locales", "en")
  .option("--default <locale>", "default locale (default: the first of --locales)")
  .option("--path <path>", "dictionary folder served by the app", "/locales")
  .option("--dry-run", "show what would change, write nothing")
  .option("--json", "Print machine-readable JSON")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: translatorInit } = await import("./commands/translator/init.js");
      return await translatorInit(options, getProjectRoot(import.meta.url));
    });
  });

translatorCommand
  .command("check")
  .description("Verify every data-t / slice.t() key exists in every locale")
  .option("--unused", "also report dictionary keys no template or call uses")
  .option("--json", "Print machine-readable JSON findings")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const { default: translatorCheck } = await import("./commands/translator/check.js");
      return await translatorCheck(options, getProjectRoot(import.meta.url));
    });
  });

// POSTINSTALL COMMAND - Configure npm scripts in existing project
sliceClient
  .command("postinstall")
  .description("Add Slice scripts to package.json")
  .action(() => {
    const pnpmHome = process.env.PNPM_HOME;
    const cliEntryPath = fileURLToPath(import.meta.url);
    const isGlobal = process.env.npm_config_global === 'true'
      || (pnpmHome && cliEntryPath.startsWith(pnpmHome));
    if (isGlobal) {
      console.log('Global installation of slicejs-cli detected.');
      console.log('   We strongly recommend using a local installation to avoid version mismatches.');
      console.log(`   Uninstall global: ${pnpmHome ? 'pnpm remove -g slicejs-cli' : 'npm uninstall -g slicejs-cli'}`);
      return;
    }

    const projectRoot = getProjectRoot(import.meta.url);
    const pkgPath = path.join(projectRoot, 'package.json');
    const packageManager = resolvePackageManager(projectRoot).name;

    const sliceScripts = SLICE_SCRIPTS;

    try {
      let pkg = {};
      if (fs.existsSync(pkgPath)) {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      } else {
        pkg = {
          name: path.basename(projectRoot),
          version: '1.0.0',
          description: 'Slice.js project',
          scripts: {}
        };
      }

      pkg.scripts = pkg.scripts || {};
      let addedCount = 0;
      for (const [script, command] of Object.entries(sliceScripts)) {
        if (!pkg.scripts[script]) {
          pkg.scripts[script] = command;
          addedCount++;
        }
      }

      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf-8');
      console.log(`slicejs-cli installed successfully. Added ${addedCount} package scripts to package.json.`);
      console.log(`   Run: ${runScriptCommand(packageManager, 'slice:dev')}`);
    } catch (err) {
      console.log('slicejs-cli installed successfully.');
      console.log('   Could not auto-configure scripts:', err.message);
      console.log(`   Configure scripts manually and run: ${runScriptCommand(packageManager, 'slice:dev')}`);
    }
  });

// Enhanced help
sliceClient
  .option("--no-version-check", "Skip version check for this command")
  .showSuggestionAfterError(true)
  .configureHelp({
    sortSubcommands: true,
    subcommandTerm: (cmd) => cmd.name() + ' ' + cmd.usage()
  });

sliceClient.addHelpText('after', `
Common Usage Examples (non-interactive / agent-ready):
  slice init my-app -y --pm pnpm          - Initialize a new Slice.js project
  slice dev                               - Start development server (src/ + HMR)
  slice build --json                      - Validate, optimize, and bundle to dist/ (JSON report)
  slice build info --json                 - Inspect generated bundle stats as JSON
  slice export --check --json             - Validate a static export folder
  slice start                             - Serve production build from dist/
  slice get Button Card Input --json      - Install Visual components from registry
  slice get FetchManager -s --force       - Install/overwrite a Service component
  slice browse --json                     - List all registry components as JSON
  slice sync --force --json               - Update installed Visual components
  slice component create MyCard -c AppComponents --json - Scaffold a local component
  slice component delete MyCard -c AppComponents -y --json - Delete a local component
  slice list --json                       - List local components as JSON
  slice doctor --json                     - Run project diagnostics with structured findings
  slice docs check --json                 - Verify AGENTS.md, types, and event docs
  slice docs generate --json              - Regenerate AGENTS.md, types, and event docs
  slice diagram --view / --open           - Open interactive component hierarchy diagram for a route
  slice seo check --json                  - Validate seo.json and sitemap.xml
  slice translator check --json           - Verify translation keys across all locales
  slice lint --json                       - Run ESLint with structured findings
  slice typecheck --json                  - Run TypeScript check with structured diagnostics
  slice types generate --json             - Generate TypeScript typings for slice.build
  slice skill status --json               - Check installed vs latest developer skill
  slice version --json --offline          - Print CLI & framework versions as JSON

More info: https://slicejs.com/
`);

// Default action with better messaging
if (!process.argv.slice(2).length) {
  Print.newLine();
  Print.info("Start with: slice init <name> -y");
  Print.commandExample("Development", "slice dev");
  Print.commandExample("Project diagnostics (agentic)", "slice doctor --json");
  Print.info("Use 'slice --help' for full help");
}

// Error handling for unknown commands
program.on('command:*', (operands) => {
  const unknown = Array.isArray(operands) && operands.length ? operands.join(' ') : process.argv.slice(2).join(' ');
  reportAgenticError({
    command: 'slice',
    code: 'cli.unknown-command',
    message: `Unknown command "${unknown}".`,
    fix: 'Run "slice --help" to list valid commands.',
    json: process.argv.includes('--json')
  });
  process.exit(1);
});

// HELP Command
const helpCommand = sliceClient.command("help").description("Display CLI help").action(() => {
  sliceClient.outputHelp();
});

program.parse();
