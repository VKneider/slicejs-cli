---
id: "0008"
title: "slice doctor: deterministic --fix, consultable rules catalog, multi-format output (TOON/SARIF/MD), and promoted AST diagnostics"
repo: "slicejs-cli"
status: done
area: cli
priority: high
created: 2026-12-26
updated: 2026-12-26
target: "TBD"
owners: []
related: []
depends_on: []
blocks:
  - "slice.js_docs:0001"
---

# slice doctor: deterministic --fix, consultable rules catalog, multi-format output (TOON/SARIF/MD), and promoted AST diagnostics

## Summary

Upgrade `slice doctor` into a complete, coding-agent-first diagnostic and remediation tool by adding: (1) a read-only-by-default `--fix` flag (with `--dry-run`) that applies both generated-artifact repairs and deterministic AST source fixes, (2) a single source-of-truth rule catalog exposed via `slice doctor rules` and `slice doctor explain <code>`, (3) shared multi-format output (`--format text|json|toon|sarif|md`, keeping `--json` as an alias) in `DiagnosticReporter.js`, and (4) universal Slice.js invariant checks promoted from the `slice-js-developer` skill scripts into real Babel AST / CSS checks.

## Problem / motivation

1. **Fragmented diagnostics between CLI and skill:** High-signal framework correctness checks (`detached-update-isconnected`, `unsafe-innerhtml-xss`, `router-history-bypass`) and deterministic codemods (`route-params`, `swap-children`, `router-navigate`) currently live as regex-based scripts inside the `slice-js-developer` skill. Projects and CI pipelines without the skill never benefit from them, and regex matching is more fragile than Babel AST analysis already present in `slicejs-cli`.
2. **Manual remediation loops:** `slice doctor` reports fixable drift (stale `AGENTS.md`/events docs, missing/stale `sitemap.xml`, missing generated types, `components.js` drift, `:param` route syntax, unsafe `innerHTML = ''` clears), but developers and coding agents must manually chain multiple follow-up commands or hand-edit mechanical patterns.
3. **Opaque rule set:** `slice doctor` already emits 20+ structured finding codes, yet there is no CLI way to list available rules, inspect whether a rule blocks `slice build`, or query an authoritative explanation + before/after snippet without reading CLI source or maintaining duplicated tables in `SKILL.md`.
4. **Token cost & CI integration:** `--json` is great for scripts, but repetitive JSON keys waste LLM context tokens when coding agents iterate on large findings arrays. Meanwhile, GitHub Code Scanning / PR annotations require SARIF, and human/agent handoffs benefit from Markdown.

## Proposed direction

All CLI outputs — diagnostics, `--fix` plans/results, rule listings, and explanations — must remain **coding-agent-first**: deterministic rule codes (`[code]`), exact `file:line` anchors, concrete cause, minimal unambiguous remediation (`→ Fix:`), and ordered `nextSteps` ending with a verification command.

### 1. Central rule catalog + consultable CLI (`rules` / `explain`)

Create `commands/doctor/ruleCatalog.js` as the single registry for all diagnostic codes emitted by `slice doctor` / `ProjectValidation`:
- Fields per rule: `code`, `category` (`config`, `lifecycle`, `routes`, `css`, `registry`, `security`, `events`, `server`, `seo`, `translator`, `docs`, `tooling`), `severity`, `blocksBuild`, `fixable` (`false | 'artifact' | 'ast'`), `summary`, `why`, `bad`, `good`, `docsId`.
- Commands:
  - `slice doctor rules [--category <cat>] [--severity error|warning] [--fixable] [--format text|json|toon|md]`
  - `slice doctor explain <code> [--format text|json|toon|md]`

### 2. Deterministic `--fix` (with `--dry-run`)

`slice doctor` stays strictly read-only by default. `slice doctor --fix` applies only idempotent, deterministic fixes, then re-runs verification and reports `{ applied, skipped, remaining, ok }`:
- **Artifact / CLI-owned fixes (`fixable: 'artifact'`):**
  - `docs.drift` → run `slice docs generate`
  - `seo.sitemap-missing` / `seo.sitemap-stale` → run `slice seo sitemap`
  - `registry.drift` → rescan and rewrite `src/Components/components.js`
  - `types.missing` / stale generated types → run `slice types generate`
- **Deterministic AST source fixes (`fixable: 'ast'`):**
  - `route.colon-param` → rewrite `:param` to `${param}` in `src/routes.js` (absorbs skill codemod `route-params`).
  - `component.unsafe-innerhtml-clear` → rewrite `el.innerHTML = ''` to `slice.controller.destroyByContainer(el); el.replaceChildren();` when AST confirms the component calls `slice.build()` and has no prior `destroyByContainer`/`swapChildren` on `el` (absorbs skill codemod `swap-children`).
  - `route.history-bypass` → rewrite simple `history.replaceState({}, '', url)` / `history.pushState({}, '', url)` (excluding same-`location.pathname` hash/search cleanup) to `slice.router.navigate(url, { replace: true })` / `slice.router.navigate(url)` (absorbs skill codemod `router-navigate`).
- `--fix --dry-run` emits the exact fix plan (files, rule codes, actions) without touching disk.
- Every skipped/non-fixable finding keeps an agent-actionable `fix` string and `nextSteps`.

### 3. Shared multi-format output (`--format text|json|toon|sarif|md`)

Extend `commands/utils/DiagnosticReporter.js` with a shared `--format` option (keeping `--json` as a backward-compatible alias for `--format json`):
- `text`: current TTY table / non-TTY compact agentic lines.
- `json`: existing machine-readable JSON envelope (unchanged schema; additive optional fields only).
- `toon`: zero-dependency **Token-Oriented Object Notation** encoder (~70 lines) following the TOON spec (`checks[N]{...}:`, `findings[N]{...}:`) to cut LLM token overhead by ~40–60% on tabular findings.
- `sarif`: SARIF 2.1.0 mapping `RULE_CATALOG` to `tool.driver.rules` and findings to `results` with `artifactLocation` + `region.startLine`.
- `md`: concise Markdown report with summary, check table, and grouped actionable findings.

### 4. Promoted & new AST/CSS invariant rules

Promote universal, near-zero-false-positive rules from skill regex scripts to Babel AST / CSS checks, and add high-signal Slice invariant rules:
- **Promoted from skill scripts (AST-backed):**
  - `component.detached-update-isconnected`: `.isConnected` read inside `update()` (fails on detached cached `MultiRoute` revisits).
  - `component.unsafe-innerhtml-xss`: interpolated template literal assigned to `.innerHTML` without `esc`/`escapeHtml`/`HtmlService.sanitize`/`sanitizeRichText`/`svg`.
  - `route.history-bypass`: `history.pushState`/`replaceState` bypassing `slice.router.navigate()` (skips same-pathname hash/query cleanup).
  - `route.native-internal-link` *(advisory)*: `<a href="/...">` in component HTML without `target="_blank"`, `download`, or paired JS click interception.
- **New Slice invariants (AST / CSS / project-level):**
  - `component.query-before-attach`: `this.querySelector*` called before `slice.attachTemplate(this)` in a Visual constructor, or Visual with `.html` missing `attachTemplate`.
  - `component.set-props-not-last`: `slice.controller.setComponentProps(this, props)` followed by `this.* = ...` field initializations in the constructor.
  - `component.unawaited-build`: `slice.build(...)` used without `await`, `.then()`, `Promise.all`, or `return`.
  - `component.update-in-init`: direct `this.update()` call inside `init()`.
  - `css.hidden-overridden-by-display`: `.js` sets `.hidden` (or uses `<dialog>`) while component `.css` sets `display:` without a `[hidden]` or `:not([open])` companion rule.
  - `registry.orphan-folder`: folder under `src/Components/` whose category is not configured in `sliceConfig.json`.
  - `events.undeclared-event`: when the app calls `slice.events.register(...)`, flag string-literal `emit()`/`subscribe()` calls not declared (excluding `router:change`, `router:beforeChange`, and `context:*`).
  - `server.express5-sendfile-abs`: with Express `>=5` in `package.json`, warn on `res.sendFile(path.join(...))` without `{ root }` in `api/`.
  - `skill.version-drift`: if `.claude/skills/slice-js-developer` or `.opencode/skills/slice-js-developer` is present, warn when its `VERSION` `targets` major mismatches installed `slicejs-web-framework`.

All rules respect existing inline pragmas (`// slice-doctor:ignore [code]`, `/* slice-doctor:ignore-file */`, `/* slice:unscoped */`).

## Alternatives considered

- **Declarative `"doctor"` rule config block in `sliceConfig.json`:** Explicitly rejected to keep `sliceConfig.json` focused on runtime/build configuration and avoid rule-config sprawl. Local pragmas remain the sole opt-out mechanism.
- **Keep regex checks and codemods in the skill only:** Rejected because non-skill users and CI pipelines miss real bug/XSS protections, and regex checks are brittle compared to Babel AST in `slicejs-cli`.
- **Add an external dependency (`@toon-format/toon`) for TOON encoding:** Rejected for now; `DiagnosticReporter` emits a small, fixed set of scalar/object/tabular-array structures, so a zero-dependency spec-compliant serializer avoids supply-chain weight and keeps the CLI lean.
- **Move opinionated architecture rules (`no-view-js`, 450/800 line limits, native HTML UI controls) into `slice doctor`:** Rejected; those depend on app design/team taste and remain in `slice-js-developer` (see `slice.js_docs:0001`).

## Scope

### In scope

- Central `RULE_CATALOG` + `slice doctor rules` and `slice doctor explain <code>`.
- `slice doctor --fix` and `slice doctor --fix --dry-run` covering generated-artifact repairs and deterministic AST transforms (`route.colon-param`, `component.unsafe-innerhtml-clear`, `route.history-bypass`).
- Shared `--format text|json|toon|sarif|md` in `DiagnosticReporter.js` (wired into `slice doctor` and `slice doctor rules/explain`, keeping `--json` alias).
- Promoted + new AST/CSS/project checks listed in Proposed direction, preserving build/doctor parity via `ProjectValidation.js`.
- Agent-focused phrasing, exit codes, and `nextSteps` across all modes (`text`, `json`, `toon`, `md`, `sarif`).
- Unit and integration tests under `repos/slicejs-cli/tests/`.

### Out of scope

- Any `"doctor"` configuration section in `sliceConfig.json`.
- Opinionated app modularization rules (`no-view-js`, `pure-sibling-file`, `impure-lib`, component line-count thresholds) and UI component preference checks (`audit-native-elements.mjs` for `<button>`, `<table>`, `<input>`, etc.).
- Non-deterministic or destructive code rewrites in `--fix`.
- Health score (0–100) and `--changed`/`--baseline` diff modes (can be proposed separately if needed later).
- Wiring `--format toon|sarif|md` into other CLI commands (`lint`, `typecheck`, `docs check`) — kept architecturally easy in `DiagnosticReporter.js`, deferred to a follow-up.

## Compatibility and risk

- **Public API impact:** Additive CLI flags (`--fix`, `--dry-run`, `--format`) and subcommands (`doctor rules`, `doctor explain`). Existing `slice doctor` and `slice doctor --json` contracts remain backward compatible.
- **Existing apps affected:** New checks should ship as **advisory (`warning`)** unless they already block `slice build`, so existing green CI pipelines are not unexpectedly broken on upgrade.
- **Migration / breaking change:** None.
- **Security / performance:** AST checks reuse the existing single parse pass in `componentAudit.js` / `types.js` so scan latency stays sub-second. `--fix` must be idempotent (running `--fix` twice yields zero changes on the second pass) and preserve original line endings/formatting where possible.

## Validation plan

- **Unit tests (`pnpm test:cli`):**
  - Catalog completeness test: every finding code emitted by `doctor.js`, `ProjectValidation.js`, `componentAudit.js`, `types.js` exists in `RULE_CATALOG`.
  - AST fixture tests (positive, negative, and `slice-doctor:ignore` pragma cases) for every promoted and new rule.
  - `--fix` and `--fix --dry-run` idempotency tests on temp projects (`withTestProject`) verifying both artifact repairs and AST rewrites.
  - Serializer tests for `json`, `toon` (escaping, quoting, tabular header counts, null/nested values), `sarif` (schema-valid SARIF 2.1.0 structure), and `md`.
  - Contract tests in `client.js` for new flags and subcommands.
- **Browser/e2e tests:** Not required for pure CLI static analysis, except verifying modified fixtures still parse and build cleanly.
- **Product check (Conclave):** Run `slice doctor` (and `--format toon`, `--format md`, `--fix --dry-run`) against `repos/conclave` and `repos/slicejs-components` to verify zero false positives and confirm `pnpm lint:conclave && pnpm build:conclave` stay green.
- **Artifact/release check:** `pnpm doctor`, `pnpm test:cli`, and verify `slice.js_docs:0001` skill sync when shipped.

## Documentation impact

- **Framework docs pages:** Update `repos/slice.js_docs/markdown/cli-commands.md` and `getting-started/development-workflow.md`, then run `pnpm docs:generate` and `pnpm docs:llm`.
- **Component docs:** No component docs impact.
- **Skill / agent guidance:** Tracked in companion feature `slice.js_docs:0001` (retire duplicated regex rules/codemods from `slice-js-developer`, point agents to `slice doctor rules/explain --format toon` and `slice doctor --fix`, bump `VERSION` and run `pnpm sync:skill`).
- **Workspace docs:** No workspace docs impact unless workspace scripts adopt `--format toon`.

## Open questions

All open questions resolved during the `vk-grill` design interview.

## Decision log

- 2026-12-26 - Created as `proposed` after benchmarking `react-doctor`, `svelte-doctor`, `angular-doctor`, `vue-doctor`, `expo-doctor`, `flutter doctor`, `laravel doctor`, and `storybook doctor` against `slice doctor` and `slice-js-developer` v1.52.0.
- 2026-12-26 - Confirmed scope with user: include both artifact fixes and deterministic AST fixes in `--fix`, promote universal rules from skill scripts to `slice doctor`, include `TOON` among output formats, enforce agent-first CLI messaging, and explicitly exclude `sliceConfig.json` doctor configuration.
- 2026-12-26 - Completed `vk-grill` design review and moved to `in-progress`: default output stays compact agent-first `text` (`--format` opt-in); shared formatters live in `DiagnosticReporter.js` and expose `--format` on `slice doctor` (`rules`/`explain`) initially; `--fix` runs both artifact and AST offset-based fixes with `--dry-run` and `--only <codes>`; all new/promoted rules start as `warning` with `--strict` flag on `slice doctor`; `route.native-internal-link` promoted only when `src/routes.js` exists; modular Approach A selected for scalable rule/fixer/formatter authoring.
- 2026-12-26 - Implemented and verified (`node --test` in `repos/slicejs-cli`: 670 pass / 0 fail; live TOON diagnostics verified on Conclave & Slice.js Components). Marked `done`.
- 2026-12-26 - Added 5 additional universal Slice AST rules discovered while auditing VK-URU & Portfolio (`component.duplicate-static-sliceid-in-loop`, `component.double-init-call`, `component.shadow-dom-attach`, `component.timer-leak`, `component.missing-custom-element-define`), verified against `repos/slice.js` runtime and tested across Conclave, Slice.js Components, VK-URU, and Portfolio.
