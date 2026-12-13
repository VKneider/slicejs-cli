#!/usr/bin/env node
import { program } from "commander";
import inquirer from "inquirer";
import initializeProject from "./commands/init/init.js";
import createComponent from "./commands/createComponent/createComponent.js";
import listComponents from "./commands/listComponents/listComponents.js";
import deleteComponent from "./commands/deleteComponent/deleteComponent.js";
import getComponent, { listComponents as listRemoteComponents, syncComponents } from "./commands/getComponent/getComponent.js";
import { addSkill, statusSkill, updateSkill } from "./commands/skill/skill.js";
import startServer from "./commands/startServer/startServer.js";
import runDiagnostics from "./commands/doctor/doctor.js";
import seoCheck from "./commands/seo/check.js";
import seoSitemap from "./commands/seo/sitemap.js";
import seoImages from "./commands/seo/images.js";
import translatorCheck from "./commands/translator/check.js";
import translatorInit from "./commands/translator/init.js";
import versionChecker from "./commands/utils/VersionChecker.js";
import updateManager from "./commands/utils/updateManager.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getProjectRoot, getSrcPath, getPath } from "./commands/utils/PathHelper.js";
import { loadConfigSync as sharedLoadConfigSync } from "./commands/utils/loadConfig.js";
import { spawnSync } from "node:child_process";
import validations from "./commands/Validations.js";
import Print from "./commands/Print.js";
import build from './commands/build/build.js';
import exportStatic from './commands/export/export.js';
import lintCommand from './commands/lint/lint.js';
import typecheckCommand from './commands/typecheck/typecheck.js';
import setupLintCommand from './commands/setup/lint.js';
import { runGenerateTypes } from './commands/types/types.js';
import { runDocsGet, runDocsList, runDocsSearch } from './commands/docs/docs.js';
import { checkDocs, generateDocs, hasDocumentationScaffold } from './commands/docs/index.js';

async function syncAgentDocs() {
  const projectRoot = getProjectRoot(import.meta.url);
  if (!(await hasDocumentationScaffold(projectRoot))) return;
  try {
    await generateDocs({
      projectRoot,
      target: 'agents',
    });
  } catch (error) {
    Print.warning(`Could not update AGENTS.md: ${error.message}`);
  }
}
import { cleanBundles, bundleInfo } from './commands/bundle/bundle.js';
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
    Print.error(`Invalid port: "${value}". Must be a number between 1 and 65535.`);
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
  try {
    const globalOpts = program.opts();
    // Commander stores a negated `--no-version-check` option as `versionCheck`.
    // Keep the old property check for compatibility with callers that construct
    // program options directly.
    const skipVersionCheck = globalOpts.versionCheck === false || globalOpts.noVersionCheck === false;

    if (!skipVersionCheck) {
      updateManager.notifyAvailableUpdates().catch(() => {});
    }

    const result = await commandFunction(...args);

    if (!skipVersionCheck) {
      setTimeout(() => {
        versionChecker.checkForUpdates(false);
      }, 100);
    }

    return result;
  } catch (error) {
    Print.error(`Command execution: ${error.message}`);
    Print.stack(error);
    // A command that threw must not report success. This used to swallow the
    // error and return normally, so `slice build` printed a red failure and
    // still exited 0 — CI read that as a passing build and shipped it.
    // process.exitCode (not process.exit) lets buffered output flush first.
    process.exitCode = 1;
    return false;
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
  .action(async (name, options) => {
    let projectName = name ? name.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '') : 'my-slice-app';
    if (!options.yes) {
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
    // Detection here has no project root yet (the folder is new), so it relies on
    // npm_config_user_agent (npx / pnpm dlx / PM scripts) or a single available binary.
    let packageManager = options.pm;
    if (packageManager && !SUPPORTED_PACKAGE_MANAGERS.includes(packageManager)) {
      Print.error(`Unsupported package manager "${packageManager}". Use one of: ${SUPPORTED_PACKAGE_MANAGERS.join(', ')}`);
      return;
    }
    if (packageManager && !isPackageManagerAvailable(packageManager)) {
      Print.error(`Package manager "${packageManager}" is not available on this system`);
      return;
    }
    if (!packageManager) {
      const detected = detectPackageManager(null);
      if (detected) {
        packageManager = detected.name;
      } else if (!options.yes) {
        const available = getAvailablePackageManagers();
        if (available.length === 0) {
          Print.error('No package manager found (pnpm or npm). Install one and retry.');
          return;
        }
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
          Print.error('No package manager found (pnpm or npm). Install one and retry.');
          return;
        }
      }
    }

    const projectDir = path.resolve(projectName);

    if (fs.existsSync(projectDir)) {
      const contents = fs.readdirSync(projectDir);
      if (contents.length > 0) {
        if (options.yes) {
          Print.error(`Directory "${projectName}" already exists and is not empty. Aborting.`);
          return;
        }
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
      await initializeProject({ packageManager });
    });
  });

// VERSION COMMAND
sliceClient
  .command("version")
  .alias("v")
  .description("Show version information and check for updates")
  .action(async () => {
    await versionChecker.showVersionInfo();
  });

// BUILD COMMAND
const buildCommand = sliceClient.command("build")
  .description("Build for production")
  .action(async (options) => {
    await withNodeEnv('production', () => runWithVersionCheck(async () => {
      // build() reports failure by returning false (degraded files, missing
      // build dependencies) rather than throwing, so it needs its own exit code.
      const ok = await build(options);
      if (ok === false) process.exitCode = 1;
      return ok;
    }));
  });

buildCommand
  .command("clean")
  .description("Remove all generated bundles")
  .action(async () => {
    await cleanBundles();
  });

buildCommand
  .command("info")
  .description("Show information about generated bundles")
  .action(async () => {
    await bundleInfo();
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
  .option("--hash-filenames", "Add a content hash to bundle filenames for immutable CDN caching")
  .option("--compress", "Precompress dist assets to .gz and .br (brotli) for static serving")
  .option("--skip-clean", "Skip cleaning dist before build");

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
  .option("--hash-filenames", "Add a content hash to bundle filenames")
  .option("--compress", "Precompress dist assets (delegated to build)")
  .option("--no-minify", "Disable minification (enabled by default)")
  .option("--no-obfuscate", "Disable obfuscation (enabled by default)")
  .action(async (options) => {
    await withNodeEnv('production', () => runWithVersionCheck(async () => {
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
      await startServer({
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
    await withNodeEnv('production', () => runWithVersionCheck(async () => {
      await startServer({
        mode: 'production',
        port: parsePort(options.port)
      });
    }));
  });

// COMPONENT COMMAND GROUP - For local component management
const componentCommand = sliceClient.command("component").alias("comp").description("Manage project components");

// CREATE LOCAL COMPONENT
componentCommand
  .command("create [name]")
  .alias("new")
  .description("Create a component")
  .option("-c, --category <category>", "Component category (e.g. Visual, Service, AppComponents). Skips the prompt when provided.")
  .action(async (name, options) => {
    await runWithVersionCheck(async () => {
      const categories = getCategories();
      if (categories.length === 0) {
        Print.error("No categories found in your project configuration");
        Print.info("Run 'slice init' to initialize your project first");
        Print.commandExample("Initialize project", "slice init");
        return;
      }

      let componentName = name;
      let category = options.category;

      // Prompt only for the values not supplied on the command line. Passing both
      // a name and --category runs fully non-interactively (handy for scripts/agents).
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
        const answers = await inquirer.prompt(prompts);
        componentName = componentName ?? answers.componentName;
        category = category ?? answers.category;
      }

      // createComponent validates the name and the category (and reports a clear
      // error listing valid categories if --category is wrong).
      const result = createComponent(componentName, category);
      if (result) {
        Print.success(`Component '${componentName}' created successfully in category '${category}'`);
        listComponents({ category });
        await syncAgentDocs();
      }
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
    await runWithVersionCheck(() => {
      listComponents(options);
      return Promise.resolve();
    });
  });

// DELETE LOCAL COMPONENT
componentCommand
  .command("delete [name]")
  .alias("remove")
  .description("Delete a component")
  .option("-c, --category <category>", "Component category. Skips the category prompt when provided.")
  .option("-y, --yes", "Skip the confirmation prompt (for non-interactive use)")
  .action(async (name, options) => {
    await runWithVersionCheck(async () => {
      const categories = getCategories();
      if (categories.length === 0) {
        Print.error("No categories available. Check your configuration");
        Print.info("Run 'slice init' to initialize your project");
        return;
      }

      try {
        let category = options.category;
        let componentName = name;

        // Resolve category (prompt only if not provided)
        if (!category) {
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
          Print.error("Could not load configuration");
          return;
        }

        if (!config.paths.components[category]) {
          Print.error(`Invalid category: '${category}'`);
          Print.info(`Available categories: ${categories.join(", ")}`);
          return;
        }

        const categoryPath = config.paths.components[category].path;
        const fullPath = getSrcPath(import.meta.url, categoryPath);

        if (!fs.existsSync(fullPath)) {
          Print.error(`Category path does not exist: ${categoryPath}`);
          return;
        }

        // Resolve component name (prompt with a list only if not provided)
        if (!componentName) {
          const components = fs.readdirSync(fullPath).filter(item => {
            const itemPath = path.join(fullPath, item);
            return fs.statSync(itemPath).isDirectory();
          });

          if (components.length === 0) {
            Print.info(`No components found in category '${category}'`);
            return;
          }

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

        // Confirm unless --yes was passed (passing name + --category + --yes is fully non-interactive)
        if (!options.yes) {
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
            return;
          }
        }

        // deleteComponent validates the name/category and that the component exists.
        if (deleteComponent(componentName, category)) {
          Print.success(`Component ${componentName} deleted successfully`);
          listComponents({ category });
          await syncAgentDocs();
        }
      } catch (error) {
        Print.error(`Deleting component: ${error.message}`);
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
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await addSkill({ force: options.force });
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
      await runDocsList(options);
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
      await runDocsSearch(query, options);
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
      await runDocsGet(ids, options);
    });
  });

docsCommand
  .command("generate [target]")
  .description("Generate project documentation: all, agents, types, or events")
  .option("-o, --output <path>", "Custom types output path", "src/slice-build.generated.d.ts")
  .action(async (target, options) => {
    await runWithVersionCheck(async () => {
      await generateDocs({
        projectRoot: getProjectRoot(import.meta.url),
        target: target || 'all',
        outputPath: options.output,
      });
    });
  });

docsCommand
  .command("check [target]")
  .description("Check generated project documentation for drift: all, agents, types, or events")
  .action(async (target) => {
    await runWithVersionCheck(async () => {
      const result = await checkDocs({
        projectRoot: getProjectRoot(import.meta.url),
        target: target || 'all',
      });
      if (!result.ok) process.exitCode = 1;
    });
  });

skillCommand
  .command("update")
  .description("Update the installed skill to the latest compatible version")
  .action(async () => {
    await runWithVersionCheck(async () => {
      await updateSkill();
    });
  });

skillCommand
  .command("status")
  .description("Show installed vs latest skill version")
  .action(async () => {
    await runWithVersionCheck(async () => {
      await statusSkill();
    });
  });

// TYPES COMMAND GROUP - TypeScript declarations from static props
const typesCommand = sliceClient.command("types").description("Generate TypeScript declarations");

typesCommand
  .command("generate")
  .description("Generate src/slice-build.generated.d.ts for slice.build autocomplete")
  .option("-o, --output <path>", "Custom output path", "src/slice-build.generated.d.ts")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      const projectRoot = getProjectRoot(import.meta.url);
      const outputPath = path.isAbsolute(options.output)
        ? options.output
        : path.join(projectRoot, options.output);

      await runGenerateTypes({
        projectRoot,
        outputPath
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
  .action(async (components, options) => {
    await runWithVersionCheck(async () => {
      await getComponent(components, {
        force: options.force,
        service: options.service,
        deps: options.deps
      });
      await syncAgentDocs();
    });
  });

// LIST REGISTRY COMPONENTS
registryCommand
  .command("list")
  .alias("ls")
  .description("List registry components")
  .action(async () => {
    await runWithVersionCheck(async () => {
      await listRemoteComponents();
    });
  });

// SYNC COMPONENTS FROM REGISTRY
registryCommand
  .command("sync")
  .description("Update installed components")
  .option("-f, --force", "Force update without confirmation")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await syncComponents({
        force: options.force
      });
      await syncAgentDocs();
    });
  });

// SHORTCUTS - Top-level convenient commands
sliceClient
  .command("get [components...]")
  .description("Install components from the registry")
  .option("-f, --force", "Force overwrite existing components")
  .option("-s, --service", "Install Service components instead of Visual")
  .option("--no-deps", "Do not resolve and install component dependencies")
  .action(async (components, options) => {
    await runWithVersionCheck(async () => {
      if (!components || components.length === 0) {
        Print.info("Use 'slice registry list' to see available components");
        Print.commandExample("Get multiple components", "slice get Button Card Input");
        Print.commandExample("Get service component", "slice get FetchManager --service");
        Print.commandExample("Browse components", "slice browse");
        return;
      }

      await getComponent(components, {
        force: options.force,
        service: options.service,
        deps: options.deps
      });
      await syncAgentDocs();
    });
  });

sliceClient
  .command("browse")
  .description("Browse registry components")
  .action(async () => {
    await runWithVersionCheck(async () => {
      await listRemoteComponents();
    });
  });

sliceClient
  .command("sync")
  .description("Update installed components")
  .option("-f, --force", "Force update without confirmation")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await syncComponents({
        force: options.force
      });
      await syncAgentDocs();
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
    await runWithVersionCheck(() => {
      listComponents(options);
      return Promise.resolve();
    });
  });

// DOCTOR COMMAND - Diagnose project issues
sliceClient
  .command("doctor")
  .alias("diagnose")
  .description("Check project health")
  .option("--json", "Print machine-readable JSON findings and next steps")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await runDiagnostics({ json: options.json });
    });
  });

// LINT COMMAND - runs the project's ESLint, with the shared config available
// as `slicejs-cli/eslint-config.js`. The CLI does not bundle ESLint itself.
sliceClient
  .command("lint [paths...]")
  .description("Run ESLint in this project")
  .option("--fix", "Apply automatic fixes")
  .option("--no-types", "Do not refresh the generated declarations")
  .action(async (paths, options) => {
    await runWithVersionCheck(async () => {
      await lintCommand({ paths, fix: options.fix, types: options.types }, getProjectRoot(import.meta.url));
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
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await setupLintCommand(options, getProjectRoot(import.meta.url));
    });
  });

// TYPECHECK COMMAND - the compiler step. ESLint does not type-check; this runs
// the project tsc over the jsconfig that `slice types generate` maintains.
sliceClient
  .command("typecheck")
  .description("Type-check the project with its own TypeScript (jsconfig.json)")
  .option("-p, --project <path>", "Config file (default: jsconfig.json, then tsconfig.json)")
  .option("--no-types", "Do not refresh the generated declarations")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await typecheckCommand(options, getProjectRoot(import.meta.url));
    });
  });

// SEO COMMANDS — the artifacts are committed, so they are written on demand and
// guarded in CI rather than generated at request time.
const seoCommand = sliceClient
  .command("seo")
  .description("SEO helpers");

seoCommand
  .command("sitemap")
  .description("Write public/sitemap.xml (and robots.txt) from seo.json")
  .option("--yes", "overwrite existing files without asking")
  .option("--dry-run", "show what would change, write nothing")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await seoSitemap(options, getProjectRoot(import.meta.url));
    });
  });

seoCommand
  .command("check")
  .description("Validate seo.json and the committed sitemap (exit 1 on drift)")
  .action(async () => {
    await runWithVersionCheck(async () => {
      await seoCheck({}, getProjectRoot(import.meta.url));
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
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await seoImages(options, getProjectRoot(import.meta.url));
    });
  });

// TRANSLATOR COMMANDS - dictionaries, data-t templates and key() props.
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
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await translatorInit(options, getProjectRoot(import.meta.url));
    });
  });

translatorCommand
  .command("check")
  .description("Verify every data-t / slice.t() key exists in every locale")
  .option("--unused", "also report dictionary keys no template or call uses")
  .action(async (options) => {
    await runWithVersionCheck(async () => {
      await translatorCheck(options, getProjectRoot(import.meta.url));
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
  .configureHelp({
    sortSubcommands: true,
    subcommandTerm: (cmd) => cmd.name() + ' ' + cmd.usage()
  });


// Custom help - SIMPLIFIED for development only
sliceClient.addHelpText('after', `
Common Usage Examples:
  slice init                     - Initialize new Slice.js project
  slice dev                      - Start development server
  slice build                    - Build production output (bundles + dist)
  slice start                    - Start production server
  slice get Button Card Input    - Install Visual components from registry
  slice get FetchManager -s      - Install Service component from registry
  slice browse                   - Browse all available components
  slice sync                     - Update local components to latest versions
  slice component create         - Create new local component
  slice list                     - List all local components
  slice doctor                   - Run project diagnostics
  slice lint                     - Run ESLint with the shared Slice config
  slice typecheck                - Type-check with the project's TypeScript
  slice setup lint               - Add ESLint (and --with-types for typecheck)
  slice types generate           - Generate TypeScript typings for slice.build
  slice skill add                - Install the Slice.js Claude Code skill
  slice postinstall              - Configure npm scripts in package.json

Command Categories:
  • init, dev, start             - Project lifecycle (development only)
  • get, browse, sync, list      - Quick shortcuts
  • component <cmd>              - Local component management
  • registry <cmd>               - Official repository operations
  • types generate               - Type declarations from static props
  • skill <cmd>                  - Claude Code skill (add / update / status)
  • version, doctor, setup - Maintenance commands

Development Workflow:
  • slice init          - Initialize project
  • slice dev           - Start development server (serves from /src)
  • slice build         - Build production output to /dist (includes bundles)
  • slice start         - Serve production build from /dist

More info: https://slice-js-docs.vercel.app/
`);

// Default action with better messaging
if (!process.argv.slice(2).length) {
  Print.newLine();
  Print.info("Start with: slice init");
  Print.commandExample("Development", "slice dev");
  Print.commandExample("View available components", "slice browse");
  Print.info("Use 'slice --help' for full help");
}

// Error handling for unknown commands
program.on('command:*', () => {
  Print.error('Invalid command. See available commands above');
  Print.info("Use 'slice --help' for help");
  process.exit(1);
});

// HELP Command
const helpCommand = sliceClient.command("help").description("Display CLI help").action(() => {
  sliceClient.outputHelp();
});

program.parse();
