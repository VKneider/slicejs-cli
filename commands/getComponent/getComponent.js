// commands/getComponent/getComponent.js

import fs from "fs-extra";
import path from "path";
import inquirer from "inquirer";
import validations from "../Validations.js";
import Print from "../Print.js";
import { getComponentsJsPath, getPath, getProjectRoot } from "../utils/PathHelper.js";
import { loadConfig as sharedLoadConfig } from "../utils/loadConfig.js";
import { analyzeSource } from "../utils/analyzeSource.js";
import { resolvePackageManager, installCommand } from "../utils/PackageManager.js";
import { isInteractive } from "../utils/tty.js";
import { emitJsonResult, failNonInteractive, formatAgenticIssue, reportAgenticError, reportCommandGate } from "../utils/DiagnosticReporter.js";
import {
  buildCompactDiffPreview,
  classifyComponentSyncState,
  hashLocalComponent,
  readLockfile,
  recordInstalledComponent
} from "../utils/componentLockfile.js";
import ora from "ora";

function createSpinner(text, quiet = false) {
  if (quiet || !isInteractive()) {
    return { text, start() { return this; }, stop() {} };
  }
  return ora(text).start();
}

// Base URLs of the official Slice.js Components repository (overridable via env for testing/local dev)
const DEFAULT_DOCS_REPO_BASE_URL = 'https://raw.githubusercontent.com/VKneider/slicejs-components/master/src/Components';
const DEFAULT_REGISTRY_MANIFEST_URL = 'https://raw.githubusercontent.com/VKneider/slicejs-components/master/agent/registry-manifest.json';

function getRepoBaseUrl() {
  return (process.env.SLICE_COMPONENTS_REPO_BASE_URL || DEFAULT_DOCS_REPO_BASE_URL).replace(/\/+$/, '');
}

function getComponentsRegistryUrl() {
  return process.env.SLICE_COMPONENTS_REGISTRY_URL || `${getRepoBaseUrl()}/components.js`;
}

function getRegistryManifestUrl() {
  return process.env.SLICE_COMPONENTS_REGISTRY_MANIFEST_URL || DEFAULT_REGISTRY_MANIFEST_URL;
}

function wrapNames(names, indent = '  ') {
  const width = Math.max(40, (process.stdout.columns || 80) - indent.length);
  const lines = [];
  let current = '';
  for (const name of names) {
    const next = current ? `${current}, ${name}` : name;
    if (next.length > width && current) {
      lines.push(current);
      current = name;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.map((line) => `${indent}${line}`);
}

/**
 * Loads configuration from sliceConfig.json
 * @returns {object} - Configuration object
 */
const loadConfig = () => sharedLoadConfig(import.meta.url);

const fetchWithRetry = async (url, retries = 3, baseDelay = 500, binary = false) => {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      return binary ? await response.arrayBuffer() : await response.text();
    } catch (e) {
      if (attempt === retries) throw e;
      const delay = baseDelay * Math.pow(2, attempt);
      await new Promise(r => setTimeout(r, delay));
    }
  }
};

const runConcurrent = async (items, worker, concurrency = 3) => {
  let index = 0;
  const runners = Array(Math.min(concurrency, items.length)).fill(0).map(async () => {
    while (true) {
      const i = index++;
      if (i >= items.length) break;
      await worker(items[i]);
    }
  });
  await Promise.all(runners);
};

class ComponentRegistry {
  constructor(options = {}) {
    this.componentsRegistry = null;
    this.registryManifest = null;
    this.config = null;
    this._configPromise = null;
    this._quiet = Boolean(options?.quiet);
    this._findings = [];
    // Serializes read-modify-write cycles on components.js and slice-components.lock.json.
    this._registryLock = Promise.resolve();
    this._lockfileLock = Promise.resolve();
  }

  async _ensureConfig() {
    if (!this.config && !this._configPromise) {
      this._configPromise = loadConfig();
    }
    if (this._configPromise) {
      this.config = await this._configPromise;
    }
  }

  async loadRegistry(options = {}) {
    const quiet = Boolean(options?.quiet);
    await this._ensureConfig();
    if (!quiet) Print.info('Loading component registry from official repository...');

    try {
      const response = await fetch(getComponentsRegistryUrl());

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const content = await response.text();

      // Parse the components.js file content
      const match = content.match(/const components = ({[\s\S]*?});/);
      if (!match) {
        throw new Error('Invalid components.js format from repository');
      }

      const allComponents = JSON.parse(match[1]);

      // Filter only Visual and Service components
      this.componentsRegistry = this.filterOfficialComponents(allComponents, { quiet });

      if (!quiet) Print.success('Component registry loaded successfully');
    } catch (error) {
      throw new Error(`Could not load the component registry: ${error.message}`, { cause: error });
    }
  }

  async loadRegistryManifest(options = {}) {
    const quiet = Boolean(options?.quiet || this._quiet);
    try {
      const response = await fetch(getRegistryManifestUrl());
      if (!response.ok) {
        this.registryManifest = null;
        return null;
      }
      const parsed = await response.json();
      if (!parsed || typeof parsed !== 'object' || typeof parsed.components !== 'object') {
        this.registryManifest = null;
        return null;
      }
      this.registryManifest = parsed;
      return parsed;
    } catch (error) {
      if (!quiet && process.env.SLICE_DEBUG === '1') {
        Print.warning(`Could not load registry manifest: ${error.message}`);
      }
      this.registryManifest = null;
      return null;
    }
  }

  getManifestEntry(componentName, category) {
    return this.registryManifest?.components?.[`${category}/${componentName}`] || null;
  }

  async recordComponentLockSafe(componentName, category) {
    const run = this._lockfileLock.then(() => this._recordComponentLock(componentName, category));
    this._lockfileLock = run.catch(() => {});
    return run;
  }

  async _recordComponentLock(componentName, category) {
    const projectRoot = getProjectRoot(import.meta.url);
    const isProduction = this.config?.production?.enabled === true;
    const folderSuffix = isProduction ? 'dist' : 'src';
    const componentsRoot = getPath(import.meta.url, folderSuffix, 'Components');
    const manifestEntry = this.getManifestEntry(componentName, category);
    const localHash = await hashLocalComponent({
      componentsRoot,
      category,
      name: componentName,
      manifestEntry
    });
    return recordInstalledComponent(projectRoot, {
      name: componentName,
      category,
      registryVersion: this.registryManifest?.version || null,
      upstreamCommit: manifestEntry?.lastChanged?.commit || this.registryManifest?.commit || null,
      contentHash: localHash.contentHash,
      fileHashes: localHash.fileHashes
    });
  }

/**
 * Filters the registry to include ONLY Visual and Service category components
 * Excludes AppComponents and any other category
 * @param {object} allComponents - Object with all registry components
 * @returns {object} - Filtered object with only Visual and Service
 */
filterOfficialComponents(allComponents, options = {}) {
  const quiet = Boolean(options?.quiet);
  const filtered = {};
  let excludedCount = 0;
  
  Object.entries(allComponents).forEach(([name, category]) => {
    // Only include Visual or Service category components
    if (category === 'Visual' || category === 'Service') {
      filtered[name] = category;
    } else {
      excludedCount++;
    }
  });
  
  if (excludedCount > 0 && !quiet) {
    Print.info(`Filtered out ${excludedCount} non-Visual/Service components from registry`);
  }
  
  return filtered;
}

  async getLocalComponents() {
    // Declared outside the try: the catch reports this path, and it used to
    // throw a ReferenceError exactly when the registry was unreadable.
    const componentsPath = getComponentsJsPath(import.meta.url);

    try {
      if (!await fs.pathExists(componentsPath)) {
        return {};
      }

      const content = await fs.readFile(componentsPath, 'utf8');
      const match = content.match(/const components = ({[\s\S]*?});/);
      
      if (!match) {
        return {};
      }

      return JSON.parse(match[1]);
    } catch (error) {
      Print.warning(`Could not read the local component registry at ${componentsPath}`);
      return {};
    }
  }

  async findUpdatableComponents() {
    await this._ensureConfig();
    const localComponents = await this.getLocalComponents();
    const updatableComponents = [];

    Object.entries(localComponents).forEach(([name, category]) => {
      // Check if component exists in remote registry
      if (this.componentsRegistry[name] && this.componentsRegistry[name] === category) {
        // Check if local component directory exists using dynamic paths
        const categoryPath = validations.getCategoryPath(category);
        
        // Use 4 levels for node_modules compatibility
        const isProduction = this.config?.production?.enabled === true;
        const folderSuffix = isProduction ? 'dist' : 'src';
        const componentPath = getPath(import.meta.url, folderSuffix, categoryPath, name);
        
        if (fs.pathExistsSync(componentPath)) {
          updatableComponents.push({
            name,
            category,
            path: componentPath
          });
        }
      }
    });

    return updatableComponents;
  }

  getAvailableComponents(category = null) {
    if (!this.componentsRegistry) return {};
    
    const components = {};
    Object.entries(this.componentsRegistry).forEach(([name, componentCategory]) => {
      if (!category || componentCategory === category) {
        // Special components that don't need all files
        const manifestEntry = this.getManifestEntry(name, componentCategory);
        let files;
        if (manifestEntry?.files?.length) {
          files = manifestEntry.files;
        } else if (componentCategory === 'Visual') {
          // Logical routing components only need JS
          if (['Route', 'MultiRoute', 'Link'].includes(name)) {
            files = [`${name}.js`];
          } else {
            // Normal visual components need JS, HTML, CSS (Icon draws inline SVG; its
            // icons.generated.js arrives as a relative import, like any helper).
            files = [`${name}.js`, `${name}.html`, `${name}.css`];
          }
        } else {
          // Service components only need JS
          files = [`${name}.js`];
        }

        components[name] = {
          name,
          category: componentCategory,
          files: files
        };
      }
    });
    
    return components;
  }


  async downloadComponentFiles(componentName, category, targetPath) {
    const component = this.getAvailableComponents(category)[componentName];
    
    if (!component) {
      throw new Error(`Component ${componentName} not found in ${category} category`);
    }

    const downloadedFiles = [];
    const failedFiles = [];
    const total = component.files.length;
    let done = 0;
    const spinner = createSpinner(`Downloading ${componentName} 0/${total}`, this._quiet);
    const BINARY_EXTENSIONS = ['.eot', '.woff2', '.woff', '.ttf'];
    const worker = async (fileName) => {
      const url = `${getRepoBaseUrl()}/${category}/${componentName}/${fileName}`;
      const localPath = path.join(targetPath, fileName);
      const isBinary = BINARY_EXTENSIONS.some(ext => fileName.endsWith(ext));
      try {
        const content = await fetchWithRetry(url, 3, 500, isBinary);
        await fs.ensureDir(path.dirname(localPath));
        if (isBinary) {
          await fs.writeFile(localPath, Buffer.from(content));
        } else {
          await fs.writeFile(localPath, content, 'utf8');
        }
        downloadedFiles.push(fileName);
      } catch (error) {
        Print.downloadError(fileName);
        failedFiles.push(fileName);
      } finally {
        done += 1;
        spinner.text = `Downloading ${componentName} ${done}/${total}`;
      }
    };
    await runConcurrent(component.files, worker, 3);
    spinner.stop();

    // Only throw error if main file (.js) was not downloaded
    const mainFileDownloaded = downloadedFiles.some(file => file.endsWith('.js'));
    
    if (!mainFileDownloaded) {
      throw new Error(`Failed to download main component file (${componentName}.js)`);
    }

    // Report files that failed (but don't stop the process)
    if (failedFiles.length > 0) {
      Print.warning(`Some files couldn't be downloaded: ${failedFiles.join(', ')}`);
      Print.info('Component installed with available files');
    }

    return downloadedFiles;
  }

  async updateLocalRegistrySafe(componentName, category) {
    const run = this._registryLock.then(() => this._updateLocalRegistry(componentName, category));
    this._registryLock = run.catch(() => { /* non-critical: registry update failure is handled by caller */ });
    return run;
  }

  async _updateLocalRegistry(componentName, category) {
    const componentsPath = getComponentsJsPath(import.meta.url);
    if (!await fs.pathExists(componentsPath)) {
      const dir = path.dirname(componentsPath);
      await fs.ensureDir(dir);
      const initial = `const components = {};\n\nexport default components;\n`;
      await fs.writeFile(componentsPath, initial, 'utf8');
    }
    const content = await fs.readFile(componentsPath, 'utf8');
    const match = content.match(/const components = ({[\s\S]*?});/);
    if (!match) throw new Error('Invalid components.js format in local project');
    const componentsObj = JSON.parse(match[1]);
    if (!componentsObj[componentName]) {
      componentsObj[componentName] = category;
      const sorted = Object.keys(componentsObj)
        .sort()
        .reduce((obj, key) => { obj[key] = componentsObj[key]; return obj; }, {});
      const newContent = `const components = ${JSON.stringify(sorted, null, 2)};\n\nexport default components;\n`;
      await fs.writeFile(componentsPath, newContent, 'utf8');
      if (!this._quiet) Print.registryUpdate(`Registered ${componentName} in local components.js`);
    } else {
      if (!this._quiet) Print.info(`${componentName} already exists in local registry`);
    }
  }

  async installComponent(componentName, category, force = false, opts = {}) {
    const seen = opts.seen || new Set();
    const withDeps = opts.withDeps !== false;
    const isDep = opts.isDep === true;

    // Dedupe within a single run: a component reached through several paths
    // (explicitly requested + pulled in as a shared dependency) installs once.
    // Check-and-add is synchronous (no await between), so concurrent installs
    // from installMultipleComponents can't both pass this guard.
    const seenKey = `comp:${componentName}`;
    if (seen.has(seenKey)) return true;
    seen.add(seenKey);

    await this._ensureConfig();
     const availableComponents = this.getAvailableComponents(category);

  if (!availableComponents[componentName]) {
    // A dependency that isn't in the official registry (e.g. a project-local or
    // framework-structural component) can't be fetched — skip it, don't abort.
    if (isDep) {
      Print.warning(`Dependency '${componentName}' not found in registry category '${category}' — skipping`);
      return false;
    }
    throw new Error(`Component '${componentName}' not found in category '${category}' in the official repository`);
  }

    // Detect if validations has access to configuration
  let categoryPath;
  const hasValidConfig = validations.config && 
                         validations.config.paths && 
                         validations.config.paths.components &&
                         validations.config.paths.components[category];
  
  if (hasValidConfig) {
    categoryPath = validations.getCategoryPath(category);
  } else {
    if (category === 'Visual') {
      categoryPath = 'Components/Visual';
    } else if (category === 'Service') {
      categoryPath = 'Components/Service';
    } else {
      throw new Error(`Unknown category: ${category}`);
    }
  }
  
  const isProduction = this.config?.production?.enabled === true;
  const folderSuffix = isProduction ? 'dist' : 'src';
  
  const cleanCategoryPath = categoryPath ? categoryPath.replace(/^[/\\]+/, '') : '';
  const targetPath = getPath(import.meta.url, folderSuffix, cleanCategoryPath, componentName);



    // Check if component already exists
    if (await fs.pathExists(targetPath) && !force) {
      // Dependencies pulled in transitively are never re-downloaded or prompted
      // for: an existing local copy is assumed complete (with its own deps).
      if (isDep) {
        Print.info(`${componentName} already installed — skipping dependency`);
        return true;
      }

      if (!isInteractive()) {
        const flag = category === 'Service' ? ' --service' : '';
        return failNonInteractive({
          command: 'slice get',
          reason: `Component '${componentName}' already exists locally and overwriting it requires confirmation.`,
          fixCommand: `slice get ${componentName}${flag} --force`
        });
      }

      const { overwrite } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'overwrite',
          message: `The component '${componentName}' already exists locally. Overwrite with the repository version?`,
          default: false
        }
      ]);

      if (!overwrite) {
        Print.info('Installation cancelled by user');
        return false;
      }
    }

    try {
      // Create component directory
      await fs.ensureDir(targetPath);

      // Download component files
      const downloadedFiles = await this.downloadComponentFiles(componentName, category, targetPath);

      await this.updateLocalRegistrySafe(componentName, category);

      if (!this._quiet) {
        Print.success(`${componentName} installed successfully from official repository!`);
        console.log(`Location: ${[folderSuffix, categoryPath, componentName].join('/').replace(/\/+/g, '/')}/`);
        console.log(`Files: ${downloadedFiles.join(', ')}`);
      }

      // Resolve and install what this component pulls in: other components via
      // slice.build('X') or relative imports, and helper .js modules it imports.
      if (withDeps) {
        const mainJsPath = path.join(targetPath, `${componentName}.js`);
        if (await fs.pathExists(mainJsPath)) {
          const jsText = await fs.readFile(mainJsPath, 'utf8');
          // Path of this file relative to the repo's Components root — the anchor
          // for resolving relative imports. category ('Visual'|'Service') matches
          // the repo folder layout used by the download URLs.
          const repoRelPath = `${category}/${componentName}/${componentName}.js`;
          await this.resolveDependencies(jsText, repoRelPath, seen, force);
        }
      }

      // Record installed baseline hash in slice-components.lock.json for safe future syncs.
      try {
        await this.recordComponentLockSafe(componentName, category);
      } catch (lockErr) {
        if (!this._quiet && process.env.SLICE_DEBUG === '1') {
          Print.warning(`Could not update slice-components.lock.json for ${componentName}: ${lockErr.message}`);
        }
      }

      return true;

    } catch (error) {
      // Only clean up if main file (.js) does not exist
      const mainFilePath = path.join(targetPath, `${componentName}.js`);
      const mainFileExists = await fs.pathExists(mainFilePath);
      
      if (!mainFileExists && await fs.pathExists(targetPath)) {
        // Only clean up if main file was not installed
        await fs.remove(targetPath);
      } else if (mainFileExists) {
        Print.warning('Component partially installed - main file exists');
      }
      
      throw error;
    }
  }

  // Given the source of a just-installed module, install everything it needs.
  // `repoRelPath` anchors relative-import resolution to the repo's Components root.
  async resolveDependencies(jsText, repoRelPath, seen, force = false) {
    const { builds, imports, bareImports } = analyzeSource(jsText);

    // Bare (node_modules) imports can't be fetched from the registry — they are
    // npm packages the user must install. Surface each one once.
    for (const spec of bareImports || []) {
      const root = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      this._reportedExternal ??= new Set();
      if (this._reportedExternal.has(root)) continue;
      this._reportedExternal.add(root);
      const pm = resolvePackageManager(getProjectRoot(import.meta.url)).name;
      const installCmd = installCommand(pm, root);
      if (Array.isArray(this._findings)) {
        this._findings.push({
          severity: 'warning',
          code: 'registry.external-package-required',
          file: 'package.json',
          line: null,
          component: null,
          prop: null,
          message: `npm package required: "${root}".`,
          fix: `Install it in your project: ${installCmd}`
        });
      }
      if (!this._quiet) {
        Print.warning(`↳ npm package required: "${root}" — install it in your project (e.g. "${installCmd}")`);
      }
    }

    // 1) Component dependencies via slice.build('X').
    for (const name of builds) {
      const info = this.findComponentInRegistry(name);
      if (!info) continue; // structural/framework/unknown — nothing to fetch
      if (!seen.has(`comp:${info.name}`)) {
        Print.info(`↳ dependency: ${info.name} (${info.category})`);
      }
      await this.installComponent(info.name, info.category, force, { seen, withDeps: true, isDep: true });
    }

    // 2) Relative imports: either another component's entrypoint, or a plain
    //    helper .js module living inside a component folder.
    for (const spec of imports) {
      const resolved = this.resolveRepoImportPath(repoRelPath, spec);
      if (!resolved) continue;

      const parts = resolved.split('/');
      const fileBase = parts[parts.length - 1].replace(/\.js$/, '');
      const folder = parts.length >= 2 ? parts[parts.length - 2] : '';
      const info = this.findComponentInRegistry(fileBase);

      // <Category>/<Name>/<Name>.js → a registered component (e.g. Pagination
      // importing ../../Service/DataGridEngine/DataGridEngine.js).
      if (info && folder === info.name) {
        if (!seen.has(`comp:${info.name}`)) {
          Print.info(`↳ dependency: ${info.name} (${info.category})`);
        }
        await this.installComponent(info.name, info.category, force, { seen, withDeps: true, isDep: true });
      } else {
        await this.installHelperFile(resolved, seen, force);
      }
    }
  }

  // Resolves an import specifier to a path relative to the repo Components root,
  // or null if it isn't a fetchable in-repo JS module.
  resolveRepoImportPath(fromRepoRelPath, spec) {
    const dir = path.posix.dirname(fromRepoRelPath);
    let resolved = path.posix.normalize(path.posix.join(dir, spec));

    // Escapes the Components root (e.g. test fixtures) → not fetchable here.
    if (resolved.startsWith('..') || path.posix.isAbsolute(resolved)) return null;

    const ext = path.posix.extname(resolved);
    if (!ext) {
      resolved += '.js';
    } else if (ext !== '.js') {
      return null; // only JS modules are followed
    }
    return resolved;
  }

  // Downloads a single helper module (a non-component .js imported by a
  // component) into its mirrored location, then follows its own dependencies.
  async installHelperFile(repoRelPath, seen, force = false) {
    const seenKey = `file:${repoRelPath}`;
    if (seen.has(seenKey)) return;
    seen.add(seenKey);

    await this._ensureConfig();
    const folderSuffix = this.config?.production?.enabled === true ? 'dist' : 'src';
    const segments = repoRelPath.split('/');
    const localPath = getPath(import.meta.url, folderSuffix, 'Components', ...segments);

    if (await fs.pathExists(localPath) && !force) {
      if (!this._quiet) Print.info(`↳ helper module ${repoRelPath} already present — skipping`);
      return;
    }

    const url = `${getRepoBaseUrl()}/${repoRelPath}`;
    let content;
    try {
      content = await fetchWithRetry(url, 3, 500, false);
    } catch (error) {
      // A component whose helper is missing installs as a broken import. Fail the install
      // instead of printing "installed successfully".
      throw new Error(`Could not download helper module '${repoRelPath}': ${error.message}`, { cause: error });
    }

    await fs.ensureDir(path.dirname(localPath));
    await fs.writeFile(localPath, content, 'utf8');
    if (!this._quiet) Print.registryUpdate(`↳ helper module ${repoRelPath}`);

    // A helper can import further helpers or build components.
    await this.resolveDependencies(content, repoRelPath, seen, force);
  }

  async installMultipleComponents(componentNames, category = 'Visual', force = false, withDeps = true) {
    const results = [];
    // One shared visited-set so a dependency shared by several requested
    // components (e.g. DataGridEngine under both Table and Pagination) installs once.
    const seen = new Set();
    if (!this._quiet) Print.info(`Getting ${componentNames.length} ${category} components from official repository...`);
    const total = componentNames.length;
    let done = 0;
    const spinner = createSpinner(`Installing 0/${total}`, this._quiet);
    const worker = async (componentName) => {
      try {
        const result = await this.installComponent(componentName, category, force, { seen, withDeps });
        results.push({ name: componentName, success: result });
      } catch (error) {
        if (!this._quiet) Print.componentError(componentName, 'getting', error.message);
        results.push({ name: componentName, success: false, error: error.message });
      } finally {
        done += 1;
        spinner.text = `Installing ${done}/${total}`;
      }
    };
    await runConcurrent(componentNames, worker, 3);
    spinner.stop();

    // Summary
    const successful = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;

    if (!this._quiet) {
      Print.newLine();
      Print.summary(successful, failed, componentNames.length);
    }

    return results;
  }

  async inspectComponentsSync({ includeService = true, filterNames = null } = {}) {
    await this._ensureConfig();
    const projectRoot = getProjectRoot(import.meta.url);
    const isProduction = this.config?.production?.enabled === true;
    const folderSuffix = isProduction ? 'dist' : 'src';
    const componentsRoot = getPath(import.meta.url, folderSuffix, 'Components');
    const lock = await readLockfile(projectRoot);
    const allLocal = await this.findUpdatableComponents();

    const normalizedFilter = Array.isArray(filterNames) && filterNames.length > 0
      ? new Set(filterNames.map((n) => String(n).trim().toLowerCase()))
      : null;

    const candidates = allLocal.filter((comp) => {
      if (!includeService && comp.category !== 'Visual') return false;
      if (normalizedFilter && !normalizedFilter.has(comp.name.toLowerCase())) return false;
      return true;
    });

    const entries = [];
    for (const comp of candidates) {
      const key = `${comp.category}/${comp.name}`;
      const upstream = this.getManifestEntry(comp.name, comp.category);
      if (!upstream) continue;
      const local = await hashLocalComponent({
        componentsRoot,
        category: comp.category,
        name: comp.name,
        manifestEntry: upstream
      });
      const lockEntry = lock?.components?.[key] || null;
      const classification = classifyComponentSyncState({ local, lockEntry, upstream });
      entries.push({
        key,
        name: comp.name,
        category: comp.category,
        path: comp.path,
        status: classification.status,
        hasLocalMarker: classification.hasLocalMarker,
        localHash: local.contentHash,
        installedHash: lockEntry?.contentHash || null,
        upstreamHash: upstream.contentHash,
        installedCommit: lockEntry?.upstreamCommit || null,
        upstreamCommit: upstream.lastChanged?.commit || this.registryManifest?.commit || null,
        changedFiles: classification.changedFiles,
        localModifiedFiles: classification.localModifiedFiles,
        upstreamChangedFiles: classification.upstreamChangedFiles,
        lastChanged: upstream.lastChanged || null,
        recentChanges: upstream.recentChanges || []
      });
    }

    const counts = {
      total: entries.length,
      upToDate: entries.filter((e) => e.status === 'up-to-date').length,
      updatesAvailable: entries.filter((e) => e.status === 'update-available').length,
      localModified: entries.filter((e) => e.status === 'local-modified').length,
      conflicts: entries.filter((e) => e.status === 'conflict').length,
      diverged: entries.filter((e) => e.status === 'diverged').length
    };

    return {
      registryVersion: this.registryManifest?.version || null,
      upstreamCommit: this.registryManifest?.commit || null,
      lockfilePresent: Boolean(lock),
      componentsRoot,
      counts,
      components: entries
    };
  }

  async computeComponentDiffs(inspection) {
    const differing = inspection.components.filter((c) => c.status !== 'up-to-date');
    const results = [];

    for (const comp of differing) {
      const diffs = [];
      for (const change of comp.changedFiles) {
        const localPath = path.join(inspection.componentsRoot, change.file);
        const localExists = await fs.pathExists(localPath);
        const localText = localExists ? await fs.readFile(localPath, 'utf8') : '';
        let upstreamText = '';
        let fetchError = null;
        if (change.state !== 'removed-upstream') {
          try {
            upstreamText = await fetchWithRetry(`${getRepoBaseUrl()}/${change.file}`, 2, 300, false);
          } catch (err) {
            fetchError = err.message;
          }
        }
        const preview = fetchError
          ? { lines: [], omitted: 0 }
          : buildCompactDiffPreview(localText, upstreamText);
        diffs.push({
          file: change.file,
          state: change.state,
          fetchError,
          preview: preview.lines,
          omittedLines: preview.omitted
        });
      }
      results.push({
        name: comp.name,
        category: comp.category,
        status: comp.status,
        hasLocalMarker: comp.hasLocalMarker,
        installedCommit: comp.installedCommit,
        upstreamCommit: comp.upstreamCommit,
        changedFiles: comp.changedFiles,
        lastChanged: comp.lastChanged,
        recentChanges: comp.recentChanges,
        diffs
      });
    }

    return results;
  }

  async updateAllComponents(force = false, options = {}) {
    const yes = Boolean(options?.yes);
    const includeService = Boolean(options?.includeService);
    const asJson = Boolean(options?.json || this._quiet);

    // Smart manifest-aware sync when registry-manifest.json is available.
    if (this.registryManifest) {
      const inspection = await this.inspectComponentsSync({ includeService });
      if (inspection.components.length === 0) {
        if (!asJson) {
          Print.info('No local Visual components found that match the official repository');
          Print.info('Use "slice browse" to see available components');
        }
        return {
          ok: true,
          updated: [],
          upToDate: [],
          preserved: [],
          failed: [],
          inspection
        };
      }

      const upToDate = inspection.components.filter((c) => c.status === 'up-to-date');
      const safeUpdates = inspection.components.filter((c) => c.status === 'update-available');
      const protectedComps = inspection.components.filter(
        (c) => c.status === 'local-modified' || c.status === 'conflict' || c.status === 'diverged'
      );

      const toUpdate = force ? [...safeUpdates, ...protectedComps] : [...safeUpdates];
      const preserved = force ? [] : protectedComps;

      for (const comp of preserved) {
        const reason = comp.status === 'conflict'
          ? `Both local copy and upstream changed (${comp.changedFiles.map((f) => f.file).join(', ')})`
          : comp.status === 'local-modified'
            ? `Local modifications detected${comp.hasLocalMarker ? ' (// slice-local:)' : ''}; upstream unchanged`
            : `Differs from upstream without a slice-components.lock.json baseline${comp.hasLocalMarker ? ' (// slice-local:)' : ''}`;
        this._findings.push({
          severity: 'warning',
          code: 'sync.local-modifications-preserved',
          file: `src/Components/${comp.category}/${comp.name}`,
          line: null,
          component: comp.name,
          prop: null,
          message: `${comp.name} skipped to preserve local changes: ${reason}.`,
          fix: `Inspect with "slice sync --diff ${comp.name}", or overwrite explicitly with "slice get ${comp.name}${comp.category === 'Service' ? ' --service' : ''} --force".`
        });
      }

      if (toUpdate.length === 0) {
        if (!asJson) {
          if (upToDate.length > 0) {
            Print.success(`${upToDate.length} component(s) already up to date.`);
          }
          if (preserved.length > 0) {
            for (const f of this._findings) console.error(formatAgenticIssue(f));
          }
        }
        return {
          ok: true,
          updated: [],
          upToDate: upToDate.map((c) => c.name),
          preserved: preserved.map((c) => ({ name: c.name, category: c.category, status: c.status })),
          failed: [],
          inspection
        };
      }

      if (!force && !yes) {
        if (!isInteractive() || asJson) {
          failNonInteractive({
            command: 'slice sync',
            reason: `Updating ${toUpdate.length} component(s) requires confirmation.`,
            fixCommand: `slice sync -y${asJson ? ' --json' : ''}`,
            json: asJson
          });
          return {
            ok: false,
            updated: [],
            upToDate: upToDate.map((c) => c.name),
            preserved: preserved.map((c) => ({ name: c.name, category: c.category, status: c.status })),
            failed: [],
            inspection,
            alreadyReported: true
          };
        }
        Print.newLine();
        Print.subtitle(`Found ${toUpdate.length} component(s) ready to update`);
        for (const comp of toUpdate) {
          const summary = comp.lastChanged?.subject ? ` — ${comp.lastChanged.date}: ${comp.lastChanged.subject}` : '';
          console.log(`  ${comp.name} (${comp.category})${summary}`);
        }
        const { confirmUpdate } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'confirmUpdate',
            message: `Update these ${toUpdate.length} component(s) from the official registry?`,
            default: true
          }
        ]);
        if (!confirmUpdate) {
          Print.info('Update cancelled by user');
          return {
            ok: false,
            updated: [],
            upToDate: upToDate.map((c) => c.name),
            preserved: preserved.map((c) => ({ name: c.name, category: c.category, status: c.status })),
            failed: [],
            inspection
          };
        }
      }

      const byCategory = new Map();
      for (const comp of toUpdate) {
        const list = byCategory.get(comp.category) || [];
        list.push(comp.name);
        byCategory.set(comp.category, list);
      }

      const allResults = [];
      for (const [cat, names] of byCategory.entries()) {
        const res = await this.installMultipleComponents(names, cat, true);
        allResults.push(...res.map((r) => ({ ...r, category: cat })));
      }

      const updated = allResults.filter((r) => r.success).map((r) => r.name);
      const failed = allResults.filter((r) => !r.success);

      if (!asJson) {
        Print.newLine();
        Print.title('Sync summary');
        if (updated.length > 0) Print.success(`Updated: ${updated.join(', ')}`);
        if (upToDate.length > 0) Print.info(`Already up to date: ${upToDate.length}`);
        if (preserved.length > 0) {
          for (const f of this._findings) console.error(formatAgenticIssue(f));
        }
        if (failed.length > 0) {
          Print.error(`Failed: ${failed.map((f) => f.name).join(', ')}`);
        }
      }

      return {
        ok: failed.length === 0,
        updated,
        upToDate: upToDate.map((c) => c.name),
        preserved: preserved.map((c) => ({ name: c.name, category: c.category, status: c.status })),
        failed: failed.map((f) => ({ name: f.name, error: f.error || 'update failed' })),
        inspection
      };
    }

    // Legacy fallback when registry-manifest.json is unavailable (e.g. older remote).
    if (!asJson) Print.info('Looking for updatable Visual components...');
    const allUpdatableComponents = await this.findUpdatableComponents();
    const updatableComponents = allUpdatableComponents.filter((comp) => includeService || comp.category === 'Visual');
    if (updatableComponents.length === 0) {
      if (!asJson) {
        Print.info('No local Visual components found that match the official repository');
        Print.info('Use "slice browse" to see available components');
      }
      return { ok: true, updated: [], upToDate: [], preserved: [], failed: [] };
    }

    const serviceComponents = allUpdatableComponents.filter((comp) => comp.category === 'Service');
    if (!includeService && serviceComponents.length > 0 && !asJson) {
      Print.info(`Found ${serviceComponents.length} Service components (skipped - sync only affects Visual components)`);
    }

    if (!force && !yes) {
      if (!isInteractive() || asJson) {
        failNonInteractive({
          command: 'slice sync',
          reason: `Updating ${updatableComponents.length} Visual component(s) requires confirmation.`,
          fixCommand: `slice sync --force${asJson ? ' --json' : ''}`,
          json: asJson
        });
        return { ok: false, updated: [], upToDate: [], preserved: [], failed: [], alreadyReported: true };
      }
      Print.newLine();
      Print.subtitle(`Found ${updatableComponents.length} updatable Visual components`);
      Print.newLine();
      updatableComponents.forEach((comp) => console.log(`  ${comp.name} (${comp.category})`));
      const { confirmUpdate } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'confirmUpdate',
          message: 'Do you want to update these Visual components to the repository versions?',
          default: true
        }
      ]);
      if (!confirmUpdate) {
        Print.info('Update cancelled by user');
        return { ok: false, updated: [], upToDate: [], preserved: [], failed: [] };
      }
    }

    const visualNames = updatableComponents.filter((c) => c.category === 'Visual').map((c) => c.name);
    const serviceNames = includeService ? updatableComponents.filter((c) => c.category === 'Service').map((c) => c.name) : [];
    const results = [
      ...(visualNames.length ? await this.installMultipleComponents(visualNames, 'Visual', true) : []),
      ...(serviceNames.length ? await this.installMultipleComponents(serviceNames, 'Service', true) : [])
    ];
    const updated = results.filter((r) => r.success).map((r) => r.name);
    const failed = results.filter((r) => !r.success);

    if (!asJson) {
      Print.newLine();
      Print.title('Sync summary');
      Print.success(`Components updated: ${updated.length}`);
      if (failed.length > 0) Print.error(`Components failed: ${failed.length}`);
      else Print.success('All your Visual components are now updated to the latest official versions!');
    }

    return {
      ok: failed.length === 0,
      updated,
      upToDate: [],
      preserved: [],
      failed: failed.map((f) => ({ name: f.name, error: f.error || 'update failed' }))
    };
  }

  displayAvailableComponents() {
    if (!this.componentsRegistry) {
      Print.error('Could not load component registry');
      return;
    }

    const visualComponents = this.getAvailableComponents('Visual');
    const serviceComponents = this.getAvailableComponents('Service');
    const visualNames = Object.keys(visualComponents).sort((a, b) => a.localeCompare(b));
    const serviceNames = Object.keys(serviceComponents).sort((a, b) => a.localeCompare(b));

    Print.title('Available components');
    Print.subtitle(`Visual (${visualNames.length})`);
    for (const line of wrapNames(visualNames)) console.log(line);
    Print.newLine();
    Print.subtitle(`Service (${serviceNames.length})`);
    for (const line of wrapNames(serviceNames)) console.log(line);

    Print.newLine();
    Print.info(`Total: ${visualNames.length} Visual + ${serviceNames.length} Service components`);
    Print.subtitle('Usage examples');
    Print.commandExample('Install Visual components', 'slice get Button Card Input');
    Print.commandExample('Install a Service component', 'slice get FetchManager --service');
    Print.commandExample('Sync Visual components', 'slice sync');
  }

  async interactiveInstall() {
    const { componentType } = await inquirer.prompt([
      {
        type: 'list',
        name: 'componentType',
        message: 'Select the type of component to install from the repository:',
        choices: [
          { name: 'Visual components (UI)', value: 'Visual' },
          { name: 'Service components (logic)', value: 'Service' }
        ]
      }
    ]);

    const availableComponents = this.getAvailableComponents(componentType);
    const componentChoices = Object.keys(availableComponents).map(name => ({
      name: name,
      value: name
    }));

    if (componentType === 'Visual') {
      const { installMode } = await inquirer.prompt([
        {
          type: 'list',
          name: 'installMode',
          message: 'How do you want to install Visual components?',
          choices: [
            { name: 'Get one', value: 'single' },
            { name: 'Get multiple', value: 'multiple' }
          ]
        }
      ]);

      if (installMode === 'multiple') {
        const { selectedComponents } = await inquirer.prompt([
          {
            type: 'checkbox',
            name: 'selectedComponents',
            message: 'Select Visual components to install from the repository:',
            choices: componentChoices,
            validate: (input) => {
              if (input.length === 0) {
                return 'You must select at least one component';
              }
              return true;
            }
          }
        ]);

        await this.installMultipleComponents(selectedComponents, componentType);
      } else {
        const { selectedComponent } = await inquirer.prompt([
          {
            type: 'list',
            name: 'selectedComponent',
            message: 'Select a Visual component:',
            choices: componentChoices
          }
        ]);

        await this.installComponent(selectedComponent, componentType);
      }
    } else {
      const { selectedComponent } = await inquirer.prompt([
        {
          type: 'list',
          name: 'selectedComponent',
          message: 'Select a Service component:',
          choices: componentChoices
        }
      ]);

      await this.installComponent(selectedComponent, componentType);
    }
  }

  findComponentInRegistry(componentName) {
    if (!this.componentsRegistry) return null;
    
    const normalizedName = componentName.charAt(0).toUpperCase() + componentName.slice(1);
    
    if (this.componentsRegistry[normalizedName]) {
      return {
        name: normalizedName,
        category: this.componentsRegistry[normalizedName]
      };
    }
    
    return null;
  }
}

const sharedRegistry = new ComponentRegistry();

// Main get function
async function getComponents(componentNames = [], options = {}) {
  const asJson = Boolean(options?.json);
  sharedRegistry._quiet = asJson;
  sharedRegistry._findings = [];

  try {
    await Promise.all([
      sharedRegistry.loadRegistry({ quiet: asJson }),
      sharedRegistry.loadRegistryManifest({ quiet: asJson })
    ]);
  } catch (error) {
    return reportAgenticError({
      command: 'slice get',
      code: 'registry.fetch-failed',
      message: `Could not load component registry from official repository: ${error.message}`,
      fix: 'Check your internet connection and re-run "slice get".',
      json: asJson
    });
  }

  // Interactive mode if no components specified
  if (!componentNames || componentNames.length === 0) {
    if (!isInteractive() || asJson) {
      return failNonInteractive({
        command: 'slice registry get',
        reason: 'No component names were provided and interactive selection requires a TTY.',
        fixCommand: 'slice get <ComponentName>   (run "slice browse --json" to list available components)',
        json: asJson
      });
    }
    await sharedRegistry.interactiveInstall();
    return true;
  }

  // Determine category
  const category = options.service ? 'Service' : 'Visual';

  // Dependency resolution is on by default; `slice get X --no-deps` opts out.
  const withDeps = options.deps !== false;

  if (componentNames.length === 1) {
    // Single component install
    const componentInfo = sharedRegistry.findComponentInRegistry(componentNames[0]);

    if (!componentInfo) {
      return reportAgenticError({
        command: 'slice get',
        code: 'registry.component-not-found',
        component: componentNames[0],
        message: `Component "${componentNames[0]}" not found in official repository.`,
        fix: 'Run "slice browse --json" to list valid component names.',
        json: asJson
      });
    }

    // Use the category from registry unless Service is explicitly requested
    const actualCategory = options.service ? 'Service' : componentInfo.category;

    try {
      const ok = await sharedRegistry.installComponent(componentInfo.name, actualCategory, options.force, { seen: new Set(), withDeps });
      if (asJson) {
        reportCommandGate({
          ok: Boolean(ok),
          command: 'slice get',
          findings: sharedRegistry._findings,
          data: {
            requested: [componentInfo.name],
            category: actualCategory,
            installed: ok ? [componentInfo.name] : [],
            failed: ok ? [] : [componentInfo.name]
          },
          json: true
        });
      }
      return Boolean(ok);
    } catch (error) {
      return reportAgenticError({
        command: 'slice get',
        code: 'registry.install-failed',
        component: componentInfo.name,
        message: `Error installing component "${componentInfo.name}": ${error.message}`,
        fix: `Re-run "slice get ${componentInfo.name} --force" or inspect network/filesystem permissions.`,
        json: asJson
      });
    }
  } else {
    // Multiple components install
    const normalizedComponents = componentNames.map(name =>
      name.charAt(0).toUpperCase() + name.slice(1)
    );

    try {
      const results = await sharedRegistry.installMultipleComponents(normalizedComponents, category, options.force, withDeps);
      const ok = !Array.isArray(results) || results.every((r) => r.success);
      if (asJson) {
        const installed = (results || []).filter((r) => r.success).map((r) => r.name);
        const failed = (results || []).filter((r) => !r.success);
        const findings = [
          ...sharedRegistry._findings,
          ...failed.map((f) => ({
            severity: 'error',
            code: 'registry.install-failed',
            file: null,
            line: null,
            component: f.name,
            prop: null,
            message: f.error || `Failed to install "${f.name}".`,
            fix: `Re-run "slice get ${f.name} --force".`
          }))
        ];
        reportCommandGate({
          ok,
          command: 'slice get',
          findings,
          data: {
            requested: normalizedComponents,
            category,
            installed,
            failed: failed.map((f) => f.name)
          },
          json: true
        });
      }
      return ok;
    } catch (error) {
      return reportAgenticError({
        command: 'slice get',
        code: 'registry.install-failed',
        message: `Error installing components: ${error.message}`,
        fix: 'Re-run "slice get <ComponentName> --force" or check network connectivity.',
        json: asJson
      });
    }
  }
}

// List components function
async function listComponents(options = {}) {
  const asJson = Boolean(options?.json);
  try {
    await sharedRegistry.loadRegistry({ quiet: asJson });
    if (asJson) {
      const visual = Object.keys(sharedRegistry.getAvailableComponents('Visual')).sort((a, b) => a.localeCompare(b));
      const service = Object.keys(sharedRegistry.getAvailableComponents('Service')).sort((a, b) => a.localeCompare(b));
      emitJsonResult({
        ok: true,
        command: 'slice browse',
        summary: { errors: 0, warnings: 0 },
        findings: [],
        nextSteps: [],
        data: {
          total: visual.length + service.length,
          visual,
          service
        }
      });
      return true;
    }
    sharedRegistry.displayAvailableComponents();
    return true;
  } catch (error) {
    return reportAgenticError({
      command: 'slice browse',
      code: 'registry.fetch-failed',
      message: `Could not load component registry from official repository: ${error.message}`,
      fix: 'Check your internet connection and re-run "slice browse".',
      json: asJson
    });
  }
}

// Sync components function
async function syncComponents(options = {}) {
  const asJson = Boolean(options?.json);
  const checkOnly = Boolean(options?.check);
  const diffTarget = options?.diff;
  const wantDiff = Boolean(diffTarget);
  const includeService = Boolean(options?.includeService);
  sharedRegistry._quiet = asJson;
  sharedRegistry._findings = [];

  try {
    await Promise.all([
      sharedRegistry.loadRegistry({ quiet: asJson }),
      sharedRegistry.loadRegistryManifest({ quiet: asJson })
    ]);

    if (checkOnly || wantDiff) {
      if (!sharedRegistry.registryManifest) {
        return reportAgenticError({
          command: wantDiff ? 'slice sync --diff' : 'slice sync --check',
          code: 'registry.manifest-unavailable',
          message: 'Upstream registry-manifest.json is unavailable; cannot compare component hashes.',
          fix: 'Verify network connectivity or publish agent/registry-manifest.json in slicejs-components.',
          json: asJson
        });
      }

      const filterNames = typeof diffTarget === 'string' && diffTarget.trim()
        ? [diffTarget.trim()]
        : null;
      const inspection = await sharedRegistry.inspectComponentsSync({
        includeService: true,
        filterNames
      });

      if (filterNames && inspection.components.length === 0) {
        return reportAgenticError({
          command: 'slice sync --diff',
          code: 'registry.component-not-installed',
          component: filterNames[0],
          message: `Installed official component "${filterNames[0]}" not found in this project.`,
          fix: 'Run "slice sync --check --json" to list installed official registry components.',
          json: asJson
        });
      }

      if (wantDiff) {
        const diffs = await sharedRegistry.computeComponentDiffs(inspection);
        const findings = diffs.map((item) => ({
          severity: 'warning',
          code: `sync.${item.status}`,
          file: `src/Components/${item.category}/${item.name}`,
          line: null,
          component: item.name,
          prop: null,
          message: `${item.name} (${item.status}): ${item.changedFiles.length} file(s) differ from upstream.`,
          fix: item.status === 'update-available'
            ? 'Run "slice sync -y" to apply clean updates.'
            : `Review the diff above; overwrite explicitly with "slice get ${item.name}${item.category === 'Service' ? ' --service' : ''} --force".`
        }));
        const nextSteps = diffs.length > 0
          ? ['Run "slice sync -y" to apply safe updates while preserving local customizations, or "slice get <Name> --force" to overwrite a specific component.']
          : [];

        if (asJson) {
          reportCommandGate({
            ok: true,
            command: 'slice sync --diff',
            findings,
            data: {
              registryVersion: inspection.registryVersion,
              upstreamCommit: inspection.upstreamCommit,
              lockfilePresent: inspection.lockfilePresent,
              counts: inspection.counts,
              components: diffs
            },
            nextSteps,
            json: true
          });
          return true;
        }

        if (diffs.length === 0) {
          Print.success('All inspected registry components match upstream.');
          return true;
        }

        Print.title(`Component sync diff (registry v${inspection.registryVersion || 'unknown'})`);
        for (const item of diffs) {
          Print.newLine();
          Print.subtitle(`${item.name} (${item.category}) — ${item.status}${item.hasLocalMarker ? ' [slice-local]' : ''}`);
          if (item.recentChanges.length > 0) {
            Print.info('Recent upstream changes:');
            for (const c of item.recentChanges.slice(0, 3)) {
              console.log(`  - ${c.date} (${c.commit}): ${c.subject}`);
            }
          }
          for (const d of item.diffs) {
            Print.info(`File: ${d.file} (${d.state})`);
            if (d.fetchError) {
              Print.warning(`Could not fetch upstream file: ${d.fetchError}`);
            } else {
              for (const line of d.preview) console.log(`  ${line}`);
              if (d.omittedLines > 0) console.log(`  ... (${d.omittedLines} more differing line(s))`);
            }
          }
        }
        return true;
      }

      // --check mode
      const findings = [];
      for (const comp of inspection.components) {
        if (comp.status === 'up-to-date') continue;
        const changeHint = comp.lastChanged?.subject
          ? ` Latest upstream: ${comp.lastChanged.date} (${comp.lastChanged.commit}) ${comp.lastChanged.subject}.`
          : '';
        findings.push({
          severity: 'warning',
          code: `sync.${comp.status}`,
          file: `src/Components/${comp.category}/${comp.name}`,
          line: null,
          component: comp.name,
          prop: null,
          message: `${comp.name} (${comp.category}) is ${comp.status}${comp.hasLocalMarker ? ' [slice-local]' : ''} (${comp.changedFiles.length} differing file(s)).${changeHint}`,
          fix: comp.status === 'update-available'
            ? 'Run "slice sync -y" to update untouched components safely.'
            : `Run "slice sync --diff ${comp.name}" to inspect differences before overwriting.`
        });
      }

      const nextSteps = [];
      if (inspection.counts.updatesAvailable > 0) {
        nextSteps.push('Run "slice sync -y" to update untouched components safely while preserving local modifications.');
      }
      if (inspection.counts.conflicts > 0 || inspection.counts.diverged > 0 || inspection.counts.localModified > 0) {
        nextSteps.push('Run "slice sync --diff <ComponentName>" to inspect local customizations vs upstream changes.');
      }

      if (asJson) {
        reportCommandGate({
          ok: true,
          command: 'slice sync --check',
          findings,
          data: {
            registryVersion: inspection.registryVersion,
            upstreamCommit: inspection.upstreamCommit,
            lockfilePresent: inspection.lockfilePresent,
            counts: inspection.counts,
            components: inspection.components.map(({ path: _p, ...rest }) => rest)
          },
          nextSteps,
          json: true
        });
        return true;
      }

      Print.title(`Component sync check (registry v${inspection.registryVersion || 'unknown'})`);
      Print.info(
        `Total: ${inspection.counts.total} | up-to-date: ${inspection.counts.upToDate} | updates: ${inspection.counts.updatesAvailable} | local-modified: ${inspection.counts.localModified} | conflicts: ${inspection.counts.conflicts} | diverged: ${inspection.counts.diverged}`
      );
      if (findings.length === 0) {
        Print.success('All installed official components match the latest registry.');
      } else {
        Print.newLine();
        for (const f of findings) console.error(formatAgenticIssue(f));
        if (nextSteps.length > 0) {
          console.error('\nHow to proceed');
          nextSteps.forEach((step, idx) => console.error(`  ${idx + 1}. ${step}`));
        }
      }
      return true;
    }

    // Write sync mode
    const outcome = await sharedRegistry.updateAllComponents(Boolean(options.force), {
      yes: Boolean(options.yes),
      includeService,
      json: asJson
    });

    if (asJson && !outcome.alreadyReported) {
      const failedFindings = (outcome.failed || []).map((f) => ({
        severity: 'error',
        code: 'registry.sync-component-failed',
        file: null,
        line: null,
        component: f.name,
        prop: null,
        message: f.error || `Failed to update "${f.name}".`,
        fix: `Re-run "slice get ${f.name} --force".`
      }));
      reportCommandGate({
        ok: Boolean(outcome.ok),
        command: 'slice sync',
        findings: [...sharedRegistry._findings, ...failedFindings],
        data: {
          force: Boolean(options.force),
          yes: Boolean(options.yes),
          includeService,
          updated: outcome.updated || [],
          upToDate: outcome.upToDate || [],
          preserved: outcome.preserved || [],
          failed: (outcome.failed || []).map((f) => f.name)
        },
        json: true
      });
    }
    return Boolean(outcome.ok);
  } catch (error) {
    return reportAgenticError({
      command: 'slice sync',
      code: 'registry.sync-failed',
      message: `Could not sync components from official repository: ${error.message}`,
      fix: 'Check your internet connection and re-run "slice sync --check" or "slice sync -y".',
      json: asJson
    });
  }
}

export default getComponents;
export { listComponents, syncComponents, ComponentRegistry, loadConfig, runConcurrent, fetchWithRetry };
