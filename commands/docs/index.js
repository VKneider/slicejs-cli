import fs from 'fs-extra';
import os from 'os';
import path from 'path';

import Print from '../Print.js';
import { generateTypesFile, runGenerateTypes } from '../types/types.js';
import { scanComponentCatalog, loadProjectConfig } from '../utils/componentCatalog.js';
import { checkAgents, generateAgents } from './agents.js';
import { checkEventDocs, generateEventDocs } from './events.js';
import { checkComponentDocs, generateComponentDocs } from '../diagram/diagram.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';

const TARGETS = new Set(['all', 'agents', 'types', 'events', 'components']);

function normalizeTarget(target) {
   const value = String(target || 'all').toLowerCase();
   if (!TARGETS.has(value)) {
      throw new Error(`Unknown docs target "${target}". Use all, agents, types, events, or components.`);
   }
   return value;
}

async function loadCatalog(projectRoot) {
   const config = await loadProjectConfig(projectRoot);
   return scanComponentCatalog({ projectRoot, config });
}

// Automatic generation (dev/component commands) must not take over a project
// that keeps a hand-written AGENTS.md and has not opted into the scaffold.
export async function hasDocumentationScaffold(projectRoot) {
   const rootAgents = path.join(projectRoot, 'AGENTS.md');
   if (await fs.pathExists(rootAgents)) {
      const content = await fs.readFile(rootAgents, 'utf8');
      if (content.includes('<!-- slice:generated:categories:start -->')) return true;
   }
   return fs.pathExists(path.join(projectRoot, 'docs', 'events', 'index.md'));
}

export async function generateDocs({ projectRoot, target = 'all', outputPath, style, preset, json = false, silent = false }) {
   const asJson = Boolean(json);
   const quiet = asJson || Boolean(silent);
   let only;
   try {
      only = normalizeTarget(target);
   } catch (error) {
      if (asJson) {
         reportAgenticError({
            command: 'slice docs generate',
            code: 'docs.unknown-target',
            message: error.message,
            fix: 'Re-run with one of: slice docs generate [all|agents|types|events|components].',
            json: true
         });
         return { ok: false, written: [] };
      }
      throw error;
   }

   const catalog = await loadCatalog(projectRoot);
   const written = [];

   if (only === 'all' || only === 'agents') {
      const result = await generateAgents({ projectRoot, catalog });
      written.push(...result.files);
   }

   if (only === 'all' || only === 'types') {
      const resolvedOutput = outputPath
         ? (path.isAbsolute(outputPath) ? outputPath : path.join(projectRoot, outputPath))
         : path.join(projectRoot, 'src', 'slice-build.generated.d.ts');
      await runGenerateTypes({ projectRoot, outputPath: resolvedOutput, silent: quiet });
      written.push(resolvedOutput);
   }

   if (only === 'all' || only === 'events') {
      const result = await generateEventDocs({ projectRoot, style, preset });
      written.push(...result.files);
   }

   // Component diagrams are strictly on-demand (opt-in via `slice docs generate components`
   // or `slice diagram`), never forced on every `slice docs generate` / CI `docs check` run.
   if (only === 'components') {
      const result = await generateComponentDocs({ projectRoot, style, preset });
      written.push(...result.files);
   }

   const uniqueRel = [...new Set(written)]
      .map((file) => path.relative(projectRoot, file).replace(/\\/g, '/'))
      .sort();

   if (asJson) {
      reportCommandGate({
         ok: true,
         command: `slice docs generate${only === 'all' ? '' : ` ${only}`}`,
         findings: [],
         data: { target: only, written: uniqueRel },
         json: true
      });
      return { ok: true, written };
   }

   if (!quiet) {
      Print.success(`Documentation generated (${only}).`);
      for (const file of uniqueRel) {
         Print.info(file);
      }
   }
   return { ok: true, written };
}

const normalizeEol = (text) => String(text ?? '').replace(/\r\n/g, '\n');

async function checkTypes({ projectRoot }) {
   const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-docs-check-'));
   const issues = [];
   try {
      const outputPath = path.join(tempRoot, 'slice-build.generated.d.ts');
      const result = await generateTypesFile({ projectRoot, outputPath, silent: true });
      const pairs = [
         [outputPath, path.join(projectRoot, 'src', 'slice-build.generated.d.ts')],
         [path.join(tempRoot, 'slice-runtime.generated.d.ts'), path.join(projectRoot, 'src', 'slice-runtime.generated.d.ts')],
         [result.manifestPath, path.join(projectRoot, 'src', 'slice-events.generated.js')],
      ];
      for (const [expectedPath, actualPath] of pairs) {
         if (!(await fs.pathExists(actualPath))) {
            issues.push(`missing ${path.relative(projectRoot, actualPath).replace(/\\/g, '/')}`);
            continue;
         }
         const expected = normalizeEol(await fs.readFile(expectedPath, 'utf8'));
         const actual = normalizeEol(await fs.readFile(actualPath, 'utf8'));
         if (expected !== actual) {
            issues.push(`outdated ${path.relative(projectRoot, actualPath).replace(/\\/g, '/')}`);
         }
      }
   } finally {
      await fs.remove(tempRoot);
   }
   return issues;
}

export async function checkDocs({ projectRoot, target = 'all', json = false, silent = false }) {
   const only = normalizeTarget(target);
   const catalog = await loadCatalog(projectRoot);
   const issues = [];

   if (only === 'all' || only === 'agents') {
      const result = await checkAgents({ projectRoot, catalog });
      issues.push(...result.issues);
   }

   if (only === 'all' || only === 'types') {
      issues.push(...await checkTypes({ projectRoot }));
   }

   if (only === 'all' || only === 'events') {
      const result = await checkEventDocs({ projectRoot });
      issues.push(...result.issues);
   }

   if (only === 'components') {
      const result = await checkComponentDocs({ projectRoot });
      issues.push(...result.issues);
   }

   const fixCmd = `slice docs generate${only === 'all' ? '' : ` ${only}`}`;
   const findings = issues.map((issue) => {
      const placeholderMatch = issue.match(/^placeholder purpose in\s+(.+)$/);
      if (placeholderMatch) {
         const file = placeholderMatch[1].trim();
         return {
            severity: 'error',
            code: 'docs.placeholder-purpose',
            file,
            line: null,
            component: 'Documentation',
            prop: null,
            message: issue,
            fix: `Replace the placeholder purpose in ${file} with a concise category description.`
         };
      }
      const fileMatch = issue.match(/^(?:missing|outdated|orphan)\s+(.+)$/);
      return {
         severity: 'error',
         code: 'docs.drift',
         file: fileMatch ? fileMatch[1].trim() : null,
         line: null,
         component: 'Documentation',
         prop: null,
         message: issue,
         fix: `Run "${fixCmd}" to regenerate stale or missing documentation artifacts.`
      };
   });

   const ok = issues.length === 0;
   if (!silent) {
      reportCommandGate({
         ok,
         command: `slice docs check${only === 'all' ? '' : ` ${only}`}`,
         findings,
         data: { target: only, issues },
         nextSteps: ok ? [] : [
            `Run "${fixCmd}" to regenerate stale AGENTS.md inventories, types, and event docs.`,
            `Re-run "slice docs check${only === 'all' ? '' : ` ${only}`}" to confirm zero drift.`
         ],
         successMessage: `Documentation is current (${only}).`,
         json: Boolean(json),
         setExitCode: false
      });
   }

   return silent ? { ok, issues, findings } : { ok, issues };
}
