/**
 * Modular CSS and HTML rules for Slice.js Visual components.
 *
 * Keeps cross-file checks (.js + .css, .js + .html) cleanly isolated so new
 * CSS/HTML rules can be added without bloating `types.js` or `cssScope.js`.
 */

import {
  parseJs,
  traverseAst,
  isLineIgnored,
  lineOfIndex,
  stripHtmlCommentsPreserveLines
} from './astUtils.js';

const CSS_IGNORE_FILE_RE = /\/\*[\s\S]*?slice-(?:audit|doctor):ignore-file[\s\S]*?\*\//i;
const CSS_IGNORE_HIDDEN_RE = /\/\*[\s\S]*?slice-(?:audit|doctor):ignore(?:\s+[^\n*]*hidden-overridden-by-display)?[\s\S]*?\*\//i;

function extractCssRules(cssSource) {
  const clean = String(cssSource).replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '));
  const rules = [];

  const findClosing = (text, openIdx) => {
    let depth = 0;
    for (let i = openIdx; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return text.length;
  };

  const walk = (text, baseOffset) => {
    let i = 0;
    let selStart = 0;
    while (i < text.length) {
      if (text[i] === '{') {
        const selector = text.slice(selStart, i).trim();
        const close = findClosing(text, i);
        const body = text.slice(i + 1, close);

        if (selector.startsWith('@')) {
          if (/^@(media|supports|layer|container|document)\b/i.test(selector)) {
            walk(body, baseOffset + i + 1);
          }
        } else if (selector) {
          rules.push({
            selector: selector.replace(/\s+/g, ' '),
            body,
            line: lineOfIndex(clean, baseOffset + selStart)
          });
        }
        i = close + 1;
        selStart = i;
        continue;
      }
      if (text[i] === '}') {
        i += 1;
        selStart = i;
        continue;
      }
      i += 1;
    }
  };

  walk(clean, 0);
  return rules;
}

function hasNonNoneDisplay(body) {
  const matches = [...String(body).matchAll(/(?:^|[;\s])display\s*:\s*([^;!}]+)/gi)];
  return matches.some((m) => {
    const val = m[1].trim().toLowerCase();
    return val.length > 0 && val !== 'none';
  });
}

function hasDisplayNone(body) {
  return /(?:^|[;\s])display\s*:\s*none\b/i.test(String(body));
}

/**
 * Extracts elements whose `.hidden` property is toggled in JS along with any
 * CSS class selector they were queried from (`this.$x = this.querySelector('.foo')`).
 */
function analyzeHiddenTargetsInJs(jsSource) {
  const result = {
    togglesHostHidden: false,
    toggledSelectors: new Set()
  };

  let ast;
  try {
    ast = parseJs(jsSource);
  } catch {
    return result;
  }

  const fieldSelectors = new Map(); // `this.$x` -> selector string
  const toggledFields = new Set();

  traverseAst(ast, {
    AssignmentExpression(pathRef) {
      if (pathRef.node.operator !== '=') return;
      const left = pathRef.node.left;
      const right = pathRef.node.right;

      // Track `this.$panel = this.querySelector('.panel')`
      if (
        left?.type === 'MemberExpression' &&
        !left.computed &&
        left.object?.type === 'ThisExpression' &&
        right?.type === 'CallExpression' &&
        right.callee?.type === 'MemberExpression' &&
        !right.callee.computed &&
        right.callee.property?.name === 'querySelector' &&
        right.arguments?.[0]?.type === 'StringLiteral'
      ) {
        fieldSelectors.set(left.property.name, right.arguments[0].value.trim());
        return;
      }

      // Track `<target>.hidden = ...`
      if (left?.type === 'MemberExpression' && !left.computed && left.property?.name === 'hidden') {
        if (left.object?.type === 'ThisExpression') {
          result.togglesHostHidden = true;
        } else if (
          left.object?.type === 'MemberExpression' &&
          !left.object.computed &&
          left.object.object?.type === 'ThisExpression'
        ) {
          toggledFields.add(left.object.property.name);
        }
      }
    },
    CallExpression(pathRef) {
      const callee = pathRef.node.callee;
      if (
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property?.name === 'setAttribute' &&
        pathRef.node.arguments?.[0]?.type === 'StringLiteral' &&
        pathRef.node.arguments[0].value === 'hidden'
      ) {
        if (callee.object?.type === 'ThisExpression') {
          result.togglesHostHidden = true;
        } else if (
          callee.object?.type === 'MemberExpression' &&
          !callee.object.computed &&
          callee.object.object?.type === 'ThisExpression'
        ) {
          toggledFields.add(callee.object.property.name);
        }
      }
    }
  });

  for (const field of toggledFields) {
    const sel = fieldSelectors.get(field);
    if (sel) result.toggledSelectors.add(sel);
  }

  return result;
}

function selectorMatchesTarget(selectorPart, targetToken) {
  const trimmed = selectorPart.trim();
  if (!trimmed || trimmed.includes('[hidden]') || trimmed.includes(':not([open])')) return false;
  const escaped = targetToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s>+~])${escaped}$`).test(trimmed);
}

/**
 * Rule: `css.hidden-overridden-by-display`
 * Detects author CSS `display: <non-none>` that silently overrides browser UA
 * `[hidden] { display: none }` or `dialog:not([open]) { display: none }`.
 */
export function checkHiddenOverriddenByDisplay({
  jsSource,
  cssSource,
  htmlSource = '',
  componentTag,
  cssFile,
  isRegistryComponent = false
}) {
  if (!cssSource || isRegistryComponent) return [];
  if (CSS_IGNORE_FILE_RE.test(cssSource) || CSS_IGNORE_HIDDEN_RE.test(cssSource)) return [];

  const rules = extractCssRules(cssSource);
  if (rules.length === 0) return [];

  const hiddenCompanion = (token) => rules.some(
    (r) =>
      hasDisplayNone(r.body) &&
      r.selector.includes('[hidden]') &&
      (!token || r.selector.includes(token) || r.selector.trim() === '[hidden]')
  );

  const dialogClosedCompanion = () => rules.some(
    (r) => hasDisplayNone(r.body) && r.selector.includes(':not([open])')
  );

  const findings = [];
  const reportedTokens = new Set();
  const hiddenTargets = analyzeHiddenTargetsInJs(jsSource);

  // 1. Host custom element toggles `this.hidden`
  if (hiddenTargets.togglesHostHidden && componentTag) {
    const offending = rules.find((r) =>
      hasNonNoneDisplay(r.body) &&
      r.selector.split(',').some((part) => selectorMatchesTarget(part, componentTag))
    );
    if (offending && !hiddenCompanion(componentTag)) {
      reportedTokens.add(componentTag);
      findings.push({
        code: 'css.hidden-overridden-by-display',
        file: cssFile,
        line: offending.line,
        message: `\`${componentTag}\` sets an unconditional \`display\` while JS toggles \`this.hidden\`, overriding the browser \`[hidden] { display: none }\` UA rule.`,
        fix: `Add \`${componentTag}[hidden] { display: none; }\` in ${cssFile}:${offending.line}.`
      });
    }
  }

  // 2. Queried child selectors toggled via `this.$el.hidden`
  for (const sel of hiddenTargets.toggledSelectors) {
    if (reportedTokens.has(sel)) continue;
    const offending = rules.find((r) =>
      hasNonNoneDisplay(r.body) &&
      r.selector.split(',').some((part) => selectorMatchesTarget(part, sel))
    );
    if (offending && !hiddenCompanion(sel)) {
      reportedTokens.add(sel);
      findings.push({
        code: 'css.hidden-overridden-by-display',
        file: cssFile,
        line: offending.line,
        message: `\`${sel}\` sets an unconditional \`display\` while JS toggles \`.hidden\`, overriding the browser \`[hidden] { display: none }\` UA rule.`,
        fix: `Add \`${sel}[hidden] { display: none; }\` in ${cssFile}:${offending.line}.`
      });
    }
  }

  // 3. Native `<dialog>` inside component HTML with unconditional `display` in CSS
  if (/<dialog(?:\s|>)/i.test(String(htmlSource))) {
    const offending = rules.find((r) =>
      hasNonNoneDisplay(r.body) &&
      r.selector.split(',').some((part) => selectorMatchesTarget(part, 'dialog'))
    );
    if (offending && !dialogClosedCompanion()) {
      findings.push({
        code: 'css.hidden-overridden-by-display',
        file: cssFile,
        line: offending.line,
        message: '`<dialog>` rule sets an unconditional `display`, overriding the browser `dialog:not([open]) { display: none }` UA rule so closed dialogs stay visible.',
        fix: `Add a \`:not([open]) { display: none; }\` companion rule for \`dialog\` in ${cssFile}:${offending.line}.`
      });
    }
  }

  return findings;
}

/**
 * Rule: `route.native-internal-link` (promoted from skill, active only when
 * `src/routes.js` exists in the project).
 */
export function checkNativeInternalLinks({
  htmlSource,
  jsSource = '',
  htmlFile,
  hasRoutesFile = false,
  isRegistryComponent = false
}) {
  if (!hasRoutesFile || !htmlSource || isRegistryComponent) return [];

  // Skip if the paired JS component intercepts anchor clicks via slice.router.navigate()
  const hasJsRouterIntercept =
    /\bslice\.router\.navigate\s*\(/.test(jsSource) &&
    /\bpreventDefault\s*\(/.test(jsSource);
  if (hasJsRouterIntercept) return [];

  const raw = String(htmlSource);
  const lines = raw.split(/\r?\n/);
  const cleaned = stripHtmlCommentsPreserveLines(raw);
  const anchorRe = /<a(?=[\s>])([^>]*)>/gi;
  const findings = [];
  let match;

  while ((match = anchorRe.exec(cleaned)) !== null) {
    const attrs = match[1] || '';
    if (/\btarget\s*=\s*["']?_blank["']?/i.test(attrs)) continue;
    if (/\bdownload\b/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1].trim();
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) continue;

    const line = lineOfIndex(cleaned, match.index);
    if (isLineIgnored(lines, line, 'route.native-internal-link')) continue;

    findings.push({
      code: 'route.native-internal-link',
      file: htmlFile,
      line,
      message: `internal \`<a href="${href}">\` triggers a full browser reload and wipes in-memory Slice state.`,
      fix: `Replace with \`Visual/Link\` (via \`slice.build('Link', { path: '${href}', ... })\`) or intercept click with \`e.preventDefault(); slice.router.navigate('${href}')\` at ${htmlFile}:${line}.`
    });
  }

  return findings;
}
