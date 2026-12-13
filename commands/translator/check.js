// `slice translator check` — the strict gate: every key a template or a `slice.t()` call
// needs must exist in every locale (a missing key ships as the key on screen).
//
// The scan reuses the framework's template rules and the dictionaries the app ships, so
// this command and the browser cannot disagree about what a `data-t` element needs.

import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';
import { checkProject } from './scan.js';

function toTranslatorFinding(severity, message, entries = [], rawHrefs = [], contentCalls = []) {
  const locMatch = message.match(/\(([^()]+\.(?:html|js))(?::(\d+))?\)\s*$/);
  let file = locMatch ? locMatch[1].replace(/\\/g, '/') : null;
  let line = locMatch?.[2] ? Number(locMatch[2]) : null;

  const keyMatch = message.match(/"([^"]+)"/);
  const key = keyMatch ? keyMatch[1] : null;
  if (key && !line) {
    const hit = entries.find((e) => e.key === key && (!file || e.where.replace(/\\/g, '/') === file));
    if (hit) {
      file = file || (hit.where ? hit.where.replace(/\\/g, '/') : null);
      line = hit.line ?? null;
    }
  }
  if (!line && message.startsWith('raw href=')) {
    const hrefMatch = message.match(/raw href="([^"]+)" in (\S+)/);
    if (hrefMatch) {
      const hit = rawHrefs.find((h) => h.href === hrefMatch[1] && h.where === hrefMatch[2]);
      file = hrefMatch[2].replace(/\\/g, '/');
      line = hit?.line ?? null;
    }
  }
  if (!line && message.startsWith('missing content document')) {
    const hit = contentCalls.find((c) => c.name === key);
    if (hit) {
      file = hit.where ? hit.where.replace(/\\/g, '/') : file;
      line = hit.line ?? null;
    }
  }

  let code = severity === 'error' ? 'translator.error' : 'translator.warning';
  let fix = 'Update your locale dictionaries or templates and re-run "slice translator check".';
  if (message.includes('missing key') || message.includes('not in ')) {
    code = 'translator.missing-key';
    fix = key ? `Add key "${key}" to every configured locale dictionary under src/locales/.` : fix;
  } else if (message.startsWith('raw href=')) {
    code = 'translator.raw-href';
    fix = 'Replace the raw <a href="/..."> with Visual/Link or slice.router.href("/...") so the active locale prefix is preserved.';
  } else if (message.startsWith('unused key')) {
    code = 'translator.unused-key';
    fix = key ? `Remove unused key "${key}" from locale dictionaries or verify dynamic lookup usage.` : fix;
  } else if (message.includes('uses {')) {
    code = 'translator.param-mismatch';
    fix = 'Align interpolation placeholders ({param}) across all locale dictionaries for this key.';
  } else if (message.startsWith('missing content document')) {
    code = 'translator.missing-content';
    fix = key ? `Create src/locales/content/${key}.json or fix the slice.t.content() call.` : fix;
  }

  return {
    severity,
    code,
    file,
    line,
    component: 'Translator',
    prop: null,
    message,
    fix
  };
}

export default async function checkCommand(options = {}, projectRoot) {
  const asJson = Boolean(options?.json);
  try {
    const result = await checkProject(projectRoot, options);

    const findings = [
      ...result.errors.map((msg) => toTranslatorFinding('error', msg, result.entries, result.rawHrefs || [], result.contentCalls || [])),
      ...result.warnings.map((msg) => toTranslatorFinding('warning', msg, result.entries, result.rawHrefs || [], result.contentCalls || []))
    ];

    const ok = result.errors.length === 0;
    reportCommandGate({
      ok,
      command: 'slice translator check',
      findings,
      data: {
        entries: result.entries.length,
        locales: result.locales,
        dictionaryCount: result.dictionaryCount,
        contentCount: result.contentCount
      },
      successMessage:
        `Translator OK: ${result.entries.length} key reference(s) across ${result.locales.length} locale(s)` +
        ` (${result.dictionaryCount} dictionaries` +
        `${result.contentCount ? `, ${result.contentCount} content document(s)` : ''}).`,
      json: asJson
    });
    return ok;
  } catch (error) {
    return reportAgenticError({
      command: 'slice translator check',
      code: 'translator.check-failed',
      message: `slice translator check failed: ${error.message}`,
      fix: 'Check src/sliceConfig.json (translator block) and locale JSON files, then re-run "slice translator check".',
      json: asJson
    });
  }
}
