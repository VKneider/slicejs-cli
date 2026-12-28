# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Duplicate component name detection across categories (`component.duplicate-name`):**
  - `slice doctor` and `slice build` now emit a blocking error when the same component folder name exists in two or more categories configured under `paths.components` in `src/sliceConfig.json` (instead of letting the later category silently overwrite the earlier one in `components.js`).
  - `slice component list` refuses to overwrite `src/Components/components.js` when duplicates are detected and prints actionable remediation (rename with a domain prefix or delete the duplicate to reuse the host app component).
  - Registered `component.duplicate-name` in `commands/doctor/ruleCatalog.js` (`slice doctor rules` & `slice doctor explain component.duplicate-name`).

## [4.10.0] - 2026-12-26

### Added

- **Consultable `slice doctor` rule catalog (`rules` & `explain`):**
  - Central single-source-of-truth catalog (`commands/doctor/ruleCatalog.js`, 60 rules) with `slice doctor rules [--category <cat>] [--severity error|warning] [--fixable] [--format ...]` and `slice doctor explain <code>`.
- **Deterministic `slice doctor --fix` (with `--dry-run`, `--only <codes>`, `--strict`):**
  - Read-only by default; `--fix` applies idempotent generated-artifact repairs (`docs.drift`, `seo.sitemap-stale`, `registry.parse-error`, `component.missing-file`, `types.missing`) and surgical AST source fixes (`route.colon-param`, `component.unsafe-innerhtml-clear`, `route.history-bypass`) with re-parse validation before write.
- **Zero-dependency multi-format output (`--format text|json|toon|sarif|md`):**
  - Shared formatters in `DiagnosticReporter.js` including Token-Oriented Object Notation (`toon`) for compact coding-agent consumption, SARIF 2.1.0 for CI code scanning, and Markdown (`md`), while preserving `--json` as an alias.
- **18 new & promoted AST/CSS/project diagnostics:**
  - Promoted universal rules from skill regex scripts to Babel AST / HTML analysis (`component.detached-update-isconnected`, `component.unsafe-innerhtml-xss`, `route.history-bypass`, `route.native-internal-link`).
  - Added universal Slice invariants: `component.query-before-attach`, `component.set-props-not-last`, `component.unawaited-build`, `component.update-in-init`, `component.duplicate-static-sliceid-in-loop`, `component.double-init-call`, `component.shadow-dom-attach`, `component.timer-leak`, `component.missing-custom-element-define`, `css.hidden-overridden-by-display`, `registry.orphan-folder`, `events.undeclared-event`, `server.express5-sendfile-abs`, and `skill.version-drift`.
- **Generated `AGENTS.md` responsibility contract:** `slice docs generate` now documents the `slice doctor` vs `slice-js-developer` skill boundary in project `AGENTS.md`.

### Changed

- **Faster CLI startup & lower memory footprint (`perf(cli)`):**
  - Lazy-loaded CLI command modules in `client.js` (including `doctor` subcommands).
  - Production `slice start` now runs in-process in a single Node process (spawning short-lived build subprocesses only when `dist/` is missing).
  - `slice dev` isolates documentation generation in a short-lived child process so AST memory is reclaimed immediately.
- `checkDirectoryStructure` now accepts static/external-backend projects with `src/` and no `api/` directory.

## [4.9.3] - 2026-12-26

### Changed

- Updated CLI brand assets (`assets/Slice.js-logo.svg`, `assets/Slice.js-logo.png`) and replaced legacy `slice-js-docs.vercel.app` links in `client.js` and `README.md` with `https://slicejs.com/`.
- Updated the default `slice seo images` social card palette (`commands/seo/images.js`) to Deep Ocean & Petrol (dark and light).

## [4.9.2] - 2026-12-25

### Added

- **Category / Domain grouping (`--group-by category`):** C4-style container hulls that cluster and box components by category (`Domain`, `Providers`, `Core`, `AppComponents`, `Visual`) alongside `shell` (MultiRoute lazy views) and `none`.
- **Bundle-weight heatmap mode (`--heatmap`):** colors component cards by source weight (`<5 KB`, `5–15 KB`, `15–40 KB`, `>=40 KB`) with KB badges and a weight legend across live HTML and exported SVG/PNG.
- **Double-click drill-down + breadcrumb navigation:** double-clicking any route or component isolates its subtree with a floating `All / ...` breadcrumb pill to step back cleanly.
- **1-click `Copy PNG to clipboard`:** copies the active WYSIWYG 2× PNG directly to the system clipboard from both component and event explorers (with automatic file download fallback).

### Fixed

- **Collision-free top-layer edge labels:** edge labels now render above node cards and choose unobstructed channel segments so route labels never clip behind components.
- **Auto-pruned dangling routes:** when filters like `--hide-visual` remove all targets of a route (such as `/404 → NotFound`), the orphaned route pill is automatically pruned.
- **Single-row toolbar at 1280–1440px:** consolidated layer toggles, grouping, depth, and heatmap into a compact **`Filters`** popover with an active-filter counter badge.

## [4.9.1] - 2026-12-25

### Added

- **Draw.io Classic visual preset (`drawio-classic`):** clean diagrams.net-style paper grid, soft card shadows, and classic pastel semantic fills across live HTML, SVG, PNG, and declarative exports.
- **Excalidraw-inspired hand-drawn SVG strokes for `sketch-board`:** deterministic zero-dependency double-pass sketchy borders and organic connectors rendered identically in the live HTML viewer and exported SVG/PNG images.
- **Test-harness & custom node/route exclusion:** internal test-harness routes and components (e.g. `/__test`, `TestHarness`) are automatically excluded by default (`--include-tests` CLI flag and conditional `Tests` toolbar toggle to opt in). Added `--exclude <items>` CLI flag plus interactive **Hide from diagram** (inspector button or `Shift+Click`) with a **Hidden (N)** restore drawer.
- **Export header & legend:** standalone SVG and PNG exports now include a header with the active filter summary and a compact category legend covering only visible node kinds.

### Fixed

- **Readable aspect ratios on large apps (`layoutEngine.js`):** added weakly-connected component 2D shelf packing and dense-layer aligned-column sub-row folding with collision-free orthogonal alleys so full-app diagrams no longer sprawl into ultra-wide unreadable strips.
- **Strict WYSIWYG browser exports:** SVG, PNG, Draw.io, Excalidraw, D2, Mermaid, and JSON exports now always reflect every active filter, hidden route/node, collapsed subtree, preset, and Dark/Light theme toggle currently shown on screen (with opaque HiDPI PNG scaling).

## [4.9.0] - 2026-12-24

### Added

- **Interactive Component & Event Diagrams with Shared Slice.js Brand System (`slice diagram`, `slice docs generate components|events`):**
  - Zero-dependency pure-ESM Sugiyama layered DAG layout engine with cycle breaking, barycenter
    crossing minimization, median-aligned compaction, distributed ports, non-overlapping orthogonal
    channel routing, and compound group hulls (`commands/diagram/layoutEngine.js`) — powering both
    component hierarchy diagrams and event flow diagrams (`docs/events/diagram.html`).
  - Shared official Slice.js Deep Ocean & Petrol visual system (`commands/diagram/theme.js`) with
    the Slice.js mark, Dark/Light themes, and **5 curated visual & export presets**:
    `slice-engineering`, `slice-minimal`, `blueprint-cad`, `sketch-board`, and `monochrome-print`.
  - Zero-dependency multi-format exporters (`commands/diagram/exporters.js`) available both via CLI
    (`--format drawio|excalidraw|svg|d2|mmd|html|ascii|json`, auto-inferred from `--out`) and 1-click
    in both HTML explorers: native editable **Draw.io XML (`.drawio`)**, **Excalidraw v2 JSON
    (`.excalidraw`)**, standalone publication **SVG**, **D2**, **Mermaid**, **PNG 2×**, and **JSON**.
  - `slice diagram`: supports `--view <route>` (isolates both nested and flat `MultiRoute` views
    without leaking sibling routes), `--component <name>` (`--direction both|downstream|upstream`,
    `--depth <n>`), `--events` (with optional `--namespace <ns>`), `--preset <name>` (alias `--style`),
    `--format <fmt>`, `--layout TD|LR`, `--hide-services`, `--hide-visual`, `--no-lazy`, `--out <path>`,
    `--open`, and `--json`.
  - Standalone, zero-CDN, offline HTML explorers with live scope/namespace switching, search (`/`),
    pan/zoom, minimap, lineage highlighting (upstream/downstream), subtree collapse/expand, slide-over
    inspector (`static props`, event payload schemas & `file:line` sites, routes, code size, `usedBy`,
    dynamic `slice.build()` / drift audit), URL hash deep-linking, and 1-click export to Draw.io,
    Excalidraw, SVG, PNG 2×, D2, Mermaid, and JSON.
  - `slice docs generate components` and `slice docs check components` (opt-in / on-demand, excluded
    from `all` so diagrams never block CI drift gates) write `docs/components/{index.md, graph.json, diagram.mmd, diagram-<route>.mmd, diagram.html}`.

## [4.8.0] - 2026-12-23

### Added

- **Native ESM `esbuild` production bundler (default):**
  - Emits true native ES modules (`format: 'esm'`, `splitting: true`, `target: 'es2022'`) with
    automatic cross-route shared chunks (`slice-chunk.<hash>.js`), strict CSP compatibility
    (zero `new Function` / `eval`), and esbuild-bundled `slice-bundle.framework.<hash>.js`.
- **Dev server live reload & CSS hot-swap (`slice dev`):**
  - Watches `src/` and `api/` for CSS/theme hot-swap, live reload, automatic component registry
    sync, and Shadow-DOM Error Overlay notifications.
- `slice build --include-devtools`: opt-in flag to include dev-only Structural DevTools panels
  (including `Debugger/DevDock`) in the production `slice-bundle.framework.js` bundle (excluded by
  default).
- `DependencyAnalyzer`: statically detects `DomService.reconcile(container, items, { component })`
  component literals/constants and composes `fullPath` for nested `children` routes (including
  index `path: ''`) for `MultiRoute` (`parentPath`) shells in `src/routes.js`.
- `slice build --analyze` / `slice bundle --verbose`: size attribution report (`BundleReport`)
  showing raw/gzipped totals, JS vs embedded CSS/HTML breakdown, heaviest bundles, external npm
  packages, and exact transitive First-Load JS per route.

### Changed

- `slice build` and `slice export` now emit content-hashed bundle filenames
  (`slice-bundle.<key>.<8-hex>.js`, `slice-chunk.<hash>.js`) by default for immutable CDN/browser
  caching (pass `--no-hash-filenames` to opt out); `vercel` and `nginx` export host presets emit
  `Cache-Control: public, max-age=31536000, immutable` for hashed bundles while keeping
  `bundle.config.json` `no-store`.
- Paired `slicejs-web-framework` dependency range updated to `^4.5.0`.
- **Production bundle size optimization (`slicejs-cli:0006`):**
  - Dev-only Structural DevTools panels (`Debugger`, `DevDock`, `EventManagerDebugger`,
    `ContextManagerDebugger`, `TranslatorDebugger`, `LeakInspector`, `LogViewer`) are excluded from
    production `slice-bundle.framework.js` by default (~39%–53% smaller framework bundles).
  - Embedded component `.css` and `.html` assets inside production bundles are minified when
    `minify` is enabled (CSS via `esbuild.transform`, HTML preserving `<pre>`/`<code>`/`<textarea>`).
  - App Shell `MultiRoute` views with static paths are bundled per route path instead of hoisting
    every sibling view into `shared-core`.
  - Heavy external packages used by a subset of routes stay isolated in split ESM chunks so
    unrelated routes never download them on first load.

### Removed

- Removed the obsolete legacy V2 regex/IIFE bundler implementation (`BundleEmitter`,
  `ArtifactWriter`, `SharedDepsPlanner`, `transform/*`, and `--legacy-bundler`) now that the
  Native ESM `esbuild` bundler handles both app routes and the framework runtime bundle.

### Fixed

- Prevented route bundle key collisions when distinct paths normalize to the same slug (e.g., `/`
  and `/home`).
- Omitted phantom `critical` bundle file and dependency entry when the critical bucket has 0
  components.
- Eliminated Windows directory symlink `EPERM` failures in CLI test helpers.

## [4.7.0] - 2026-12-14

### Added

- `slice doctor` and `slice build` AST validation (`componentAudit` + `ProjectValidation`) now report:
  - `component.unsafe-innerhtml-clear`: clearing a container with `.innerHTML = ""` inside an app-owned
    component that calls `slice.build()` without calling `destroyByContainer()` / `swapChildren()` for
    that target.
  - `route.missing-update`: app-owned dynamic leaf route views in `src/routes.js` that do not define
    `update()` (skipping persistent `MultiRoute` shells and registry components).
- `slice doctor --json`: emits machine-readable `{ ok, summary, checks, findings, nextSteps }` output.
- Unified agentic diagnostic layer (`commands/utils/DiagnosticReporter.js` + `commands/utils/tty.js`):
  - `--json` support across `init`, `docs check`, `docs generate`, `types generate`, `component create/delete`, `build`, `build info`, `seo check`, `seo images`, `translator init`, `translator check`, `export --check/--dry-run`, `lint`, `typecheck`, `browse`, `skill status`, `sync`, and `version` (`--offline`), with subcommand `--json` inheritance.
  - Automatic non-TTY fail-fast (`[cli.non-interactive]` + exact copy-pasteable flag command) on interactive prompts (`init`, `component create`, `component delete`, `get`, `sync`, `skill add`).
  - Accurate non-zero exit codes whenever a command returns `false` or fails (`runWithVersionCheck`), and update notices routed to `stderr` + suppressed during `--json`/`--stdout`/non-TTY/CI runs.
  - 1-based line numbers captured in `slice translator check` (`scanHtml`, `scanJs`, `scanRawHrefEntries`, `scanContentCalls`).
- Smart component sync & lockfile (`slice-components.lock.json`):
  - `slice get` and `slice sync` automatically write/update `slice-components.lock.json` with LF-normalized SHA-256 file and content hashes.
  - 5-state sync classification (`up-to-date`, `update-available`, `local-modified`, `conflict`, `diverged`) with `// slice-local:` marker detection and graceful fallback when `registry-manifest.json` returns 404.
  - New `slice sync` / `slice registry sync` modes: `--check [--json]` (read-only status + `recentChanges`), `--diff [component] [--json]` (compact upstream diff preview), `-y / --yes` (updates untouched `update-available` components while preserving local modifications), `--force` (overwrites local modifications), and `--include-service`.

### Fixed

- `cssScope` no longer splits commas inside CSS functional pseudo-classes (`:is()`, `:where()`, `:not()`), eliminating false `[css.unscoped-selector]` warnings.
- Hardened dev server (`slice dev`) child-process shutdown on Windows signals and exit so orphaned processes do not linger.

- `slice docs check` (and the `slice build` docs drift gate) now normalizes CRLF vs LF line endings when comparing generated `AGENTS.md`, `components.js`, `.d.ts`, and `docs/events/*` files, preventing false `[docs.drift]` build failures on Windows checkouts (`core.autocrlf=true`).
- `slice types generate`, `slice doctor`, and `slice build` now statically resolve `static props` metadata from top-level `const` bindings, `Object.freeze(...)`, spreads, shorthands, computed keys, member access, `Object.keys`/`Object.values`, pure array transforms (`concat`/`map`/`flatMap` with template literals), union `type` arrays (e.g. `type: ['string', 'object']` → `string | Record<string, unknown>`), and relative `export const` / `export default` / `export *` re-export chains instead of degrading them to `any` and emitting false `[prop.computed-metadata]` warnings. Genuinely dynamic expressions and mutable `let`/`var` bindings still report `[prop.computed-metadata]`.
- `slice list` no longer overwrites `src/Components/components.js` with `{}` when `src/sliceConfig.json` is missing or invalid; exits `1` with `[config.missing]`/`[config.invalid-json]`.
- `slice seo images` no longer crashes with `TypeError` in `path.basename(undefined)` when a route fails to capture.
- `slice doctor` now surfaces missing external dependencies (`[deps.missing-external]`) as actionable findings instead of dropping `details`, and prints compact scan lines in non-TTY shells.
- `slice start` error messages now report `${mode}` instead of hardcoding `development`, and readiness timeout no longer prints `READY` for an already-exited server.
- `slice version` reports `offline`/`unknown` instead of `new` when the npm registry is unreachable.

### Changed

- `slice init` starter service set now installs `StorageService` instead of the removed `LocalStorageManager`.
- **Agentic diagnostics by default** across `slice doctor`, `slice build`, and `slice docs check`:
  blocking errors and advisory warnings now print exact `file:line` locations, stable rule codes
  (`[code]`), concrete `→ Fix:` remediation hints, and a prioritized numbered `How to proceed` section
  instead of truncating findings behind `… N more`.

## [4.6.2] - 2026-11-18

### Fixed

- The Mermaid graph lost every edge (the node id was written on the namespaced copy of each event, so
  the edge loop found nothing and the diagram rendered as loose boxes). It is a real graph again,
  with a colour per role (blue emits, green listens, grey both) and dashed arrows for subscriptions.
- `docs/events/` also writes one smaller Mermaid diagram per namespace (`diagram-toast.mmd`, …): the
  full map answers "what talks to what", and the per-family one is the one a reader follows.
- Both read horizontally: a real fan is drawn top to bottom (emitters in a row, the events under
  them, the listeners at the bottom) and a one-to-one event is a horizontal chain, so the sheet is
  wider than tall in every case. The emitters are ordered by the event they feed, so each fan stays
  in one block.

## [4.6.1] - 2026-11-18

### Fixed

- `slice docs generate events` writes `docs/events/diagram.mmd` with a `%%` comment instead of an
  HTML one. GitHub and the Mermaid live editor rejected the diagram with "No diagram type detected"
  because the first line was `<!-- ... -->`.
- `docs/events/diagram.html` no longer clips its graph: a row grows with its emitters and listeners
  (a `toast:show` with sixteen emitters used to overflow the fixed-height SVG), and every node stays
  inside the viewBox.

## [4.6.0] - 2026-11-16

### Added

- `slice export` (experimental): package `dist/` for a static host. Flattens `dist/public` to the
  root, copies the build-time `slice-env.json` + `slice-env.generated.js`, prerenders literal SEO
  routes (and `sitemap.paths`), writes a real `404.html` and locale redirects, and generates
  Cloudflare/Netlify, Vercel, nginx or GitHub rules. GitHub/S3/`none` get portable HTML redirect
  pages. Supports `--from-dist`, `--spa`, `--no-prerender`, `--check` and `--dry-run`. `Components/`
  is pruned by default so component source is not fetchable; `--keep-components` is debug-only. The
  export is root-only: the public route equals the app route, so subpath hosting is not supported.

### Security

- `slice export` now copies an explicit allowlist instead of `dist/` minus a denylist. `utils/`,
  `AppConfig.js`, `.map`, `.map.br`, `.map.gz`, `.d.ts`, `.env*`, `package.json`, lockfiles and
  `node_modules` never reach the export.
- `slice export --out` is validated before the target is removed. The project root, ancestors, paths
  outside the project, `src`, `dist`, `api`, `node_modules`, `.git`, `public`, `locales`,
  `Components`, `App`, `bundles`, `Slice` and non-directory targets are rejected.
- `slice export` imports the framework SEO API lazily and checks it. An older `slicejs-web-framework`
  now fails only `export` with a clear message, instead of breaking every CLI command at startup.

### Fixed

- `slice export --host cloudflare --spa` no longer writes `_redirects: /* /index.html 200`.
  Cloudflare rejects that rule as an infinite loop and `/* / 200` would intercept assets. The
  exporter now omits `404.html` so Cloudflare Pages uses its automatic SPA mode.
- Vercel locale redirects use `statusCode` (301/302). The previous `permanent` boolean produced
  308/307 instead of the status decided by the SEO context.
- GitHub/S3/`none` with `--spa` write the shell as `404.html` (soft 404) instead of the noindex
  not-found page, and the report no longer claims a 200 SPA fallback for those hosts.
- Vercel and nginx exports now include the same security headers as Cloudflare/Netlify
  (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`). nginx uses `always` so 404
  responses keep them.
- Export build parity: `slice-events.generated.js` is published only when `events.ui.enabled` (the
  event debugger is its only consumer), PWA files in `public/` keep Express's public-first
  precedence, a custom `translator.path` is copied, and the two ComponentsPage docs modules Express
  special-cases go into `bundles/`. `events/` and the rest of `Slice/` are no longer published.
- `slice export` now fails instead of silently replacing custom `_headers`, `_redirects`,
  `vercel.json` or `nginx.conf` found in `dist/public`.

### Changed

- `slice build` writes `dist/slice-env.json` and `dist/slice-env.generated.js`. The runtime imports
  the ESM shim, so production no longer needs an env endpoint; `slice dev` keeps the live endpoint
  and `slice start` serves the built files as static assets.
- Output pass: `Print` uses one symbol per severity (`✔ ! ✖ • →`), help descriptions are shorter,
  stack traces require `SLICE_DEBUG=1`, and emoji prefixes are gone from build, bundle, update and
  `get` output.
- `slice component list` is a compact category summary by default, with `--all`, `--category` and
  `--json`.
- `slice dev` / `slice start` print the READY banner once; the spawned server's readiness line is
  consumed instead of repeated.
- `slice build` is compact by default: phase successes, build size, bundle counts and request
  reduction. `--verbose` restores per-file sizes and the per-route bundle list. The obsolete
  "Update your Slice.js" next step is gone and the run ends with one `Build completed` block.
- Bundler warnings use the `!` line and are deduplicated. Dynamic `slice.build()` calls that cannot
  be linked are grouped into one warning with the file list instead of one long warning per call.
- `slice export --check` now validates `routes.js`, host-rule coherence, `.map.br`/`.map.gz`,
  `sourceMappingURL=`, `.env*`, package manifests, source-only folders and literal route coverage
  when there is no SPA fallback. Dynamic `${param}` routes and asset references remain explicitly out
  of scope.
- `slice init` adds `dist-static/` to the generated `.gitignore`.
- `slice export` is now explicitly **experimental** in `--help` and prints a
  warning on each run. Its flags/layout may change between releases.
- `slice export` host rules moved to `commands/export/hosts/*` strategy presets
  (`cloudflare`, `netlify`, `vercel`, `nginx`, `github`, `s3`, `none`).
  `export.js` is orchestration only; copy, prerender, check, file helpers and
  client redirects are separate modules. `--check` without `--host` detects the
  preset from the export files.

## [4.5.0] - 2026-10-29

### Added

- `slice translator check` understands `slice.t.list()` / `slice.t.ref.list()`: a list key must exist
  in every locale and be an array.
- `slice translator check` validates content documents: every `slice.t.content('name')` must have a
  file at `src/locales/content/name.json`, and each `copy` must have a branch for every locale, the
  same shape across branches, and no empty strings.
- `slice seo sitemap` expands a `${param}` route's `sitemap.paths` into one URL per published value
  and locale, with the usual alternates; `slice seo check` rejects a value missing a parameter.

## [4.4.0] - 2026-10-28

### Added

- `CHANGELOG.md` with Keep a Changelog format.
- `slice seo sitemap`, `slice seo check` and `slice seo images` (alias `slice og`): write and
  validate the committed `public/sitemap.xml`, and render the 1200×630 social card each indexable
  route advertises into `public/og/` plus the `manifest.json` the server merges via `seo.images`.
- `slice doctor` reports an `SEO` row: not configured warns, malformed input fails, and the
  verdicts come from the same validator as `slice seo check`.
- `scripts/release-check.mjs` (`npm run release:check`): packaging, unpublished-version, changelog
  and framework-range checks, so a release cannot ship a CLI that installs the wrong runtime.
- `slice doctor` checks three more things: `Dependencies` reports a declared framework range that
  rejects the installed version (or a CLI that requires one), `Configuration` validates the file
  against the published `sliceConfig.schema.json`, and the new `Server entry` row parses
  `api/index.js` (nothing had ever looked at it).
- `slice build` and `slice doctor` block a component registered under a category that has no
  `paths.components` entry, or in a category whose folder does not exist; both used to be skipped.
- Routes written as `/producto/:id` are reported: Slice only compiles `${id}` patterns, so a
  `:param` route is treated as a literal path and never matches.
- `commands/utils/semver.js` holds the range check shared by `slice doctor` and `release-check`.
- `slice setup lint --with-types` now also generates the first declarations and the `jsconfig.json`,
  so `slice lint` and `slice typecheck` work immediately after one command.
- `slice lint` creates the `jsconfig.json` when it is missing (it refreshed the `.d.ts` but not the
  config tsc needs).
- `slice typecheck` refreshes the generated declarations before compiling (the registry changes with
  every `slice get`, and a stale map produced false "not assignable to keyof" errors); `--no-types`
  opts out.
- `slice setup lint --with-types` also writes the `slice:types` script, so a project set up later
  matches the one `slice init` creates.
- `slice typecheck` runs the project's own TypeScript over the jsconfig that `slice types generate`
  maintains. ESLint does not type-check; this does. `slice setup lint --with-types` installs
  TypeScript and adds the script.
- `slice typecheck` covers `src/App/**/*.js` and `src/routes.js` in addition to the components, so a
  registered event emitted from the app entry is checked too. The generator writes
  `slice-runtime.generated.d.ts` so the entry's `/Slice/Slice.js` import resolves without tsc
  following the framework's untyped source.
- `slice doctor` reports four more advisories: component CSS selectors not scoped under the
  component tag (doctor-only, so build logs stay clean), a `destroy()`/`dispose()`/`teardown()` method
  the controller never calls, a `window`/`document` listener with no `removeEventListener` in the same
  file, and an `async beforeDestroy` (the framework does not await it).
- Prop metadata written as an expression (`type: TYPE_STRING`, `allowedValues: SIZES`, `schema: SHARED`,
  or `static props = SHARED`) is reported by `slice types generate`, `slice build` and `slice doctor`.
  The generator reads the AST, so those props silently became `any` with no warning anywhere.
- `slice setup lint` adds linting to an existing project: installs `eslint` and `slicejs-cli` when
  missing, writes `eslint.config.js` only if there is none, and adds `lint`/`lint:fix` scripts.
  Idempotent, `--dry-run` available, never overwrites a config or script. `slice init` prints it as
  a next step instead of installing ESLint for everyone.
- `slice lint` refreshes `src/slice-build.generated.d.ts` (and the event manifest) before running
  ESLint, when the project has a `slice:types` script or the file already exists. One command
  verifies the project: the editor never reads stale declarations. `--no-types` opts out.
- `slice lint` runs the project's ESLint, and the shared flat config ships as
  `slicejs-cli/eslint-config.js` (default = app/browser, `nodeConfig` = tooling). It does not
  duplicate build/doctor rules.
- `slice build` and `slice doctor` block `id`, `sliceId` and `singleton` declared in `static props`:
  the runtime strips them as build directives, so the prop can never reach the component.
- `slice init` writes a `.gitignore` (`node_modules/`, `dist/`, local `.env` files) when the project
  has none. A fresh project's first `git add .` used to stage the dependencies and every build.

### Changed

- Bundles have one home: `dist/bundles`. The generator and `bundle()` defaulted to `src/bundles`, and
  `slice build clean` / `slice build info` read `src/bundle.config.json`, a file nothing wrote, so
  they never found anything. Clean also removes the `.br`/`.gz` siblings of a `--compress` build and
  keeps a folder that still holds unrelated files; info reads the real config.
- Pointed the component registry and the Slice.js Components documentation catalog at the new
  `slicejs-components` repository (renamed from `slice.js_visual_library`).
- `slicejs-web-framework` range is `^4.0.2` (was `^3.5.0`, which made a fresh global install resolve
  a 3.x runtime).
- `slice doctor` and `slice build` now share one validation pass
  (`commands/utils/ProjectValidation.js`): config rules, unparseable/unloadable component files and
  prop definition errors block both, advisories only warn. Doctor's two component rows became one.
- `slice doctor` exits 1 when a row fails (0 with only warnings), so `slice doctor && slice build`
  is a usable gate.
- A component registered in `components.js` whose file is missing is now a blocking finding: the
  runtime resolves `<Category>/<Name>/<Name>.js`, so the name could never load and the loop used to
  skip it in silence.
- `src/routes.js` is validated by the shared pass: a syntax error or an unresolved relative import
  blocks `slice build` and `slice doctor` (the router loads that file as-is, so the bundle used to be
  built while navigation was broken); a route whose `component` is not in `components.js` warns.

### Fixed

- `slice lint --no-types` was wired but dropped the flag before calling the command, so it refreshed
  the declarations anyway. The refresh now also reports `reset_jsconfig`, `tsconfig_exists` and
  `editor_config_error` instead of changing the file silently.
- The shared config applied the browser globals to every file and only *added* Node globals to
  `api/`/`scripts/`, so `document` in the server passed lint. Browser and framework globals are now
  scoped to `src/`; a folder that mixes both opts in with the exported `nodeGlobals`/`sliceGlobals`.
- `slice build --analyze` wrote `dist/bundles/bundle.config.js` before returning; analysis-only runs
  no longer create output.
- `getLocalComponents()` referenced `componentsPath` from inside its `catch`, so it threw a
  ReferenceError exactly when the local registry could not be read (found by the new lint config).
- `slice init` writes `allowBuilds` for `esbuild` as well as `slicejs-cli`. The framework always ships
  esbuild, and without the entry the first `pnpm add` in a new project failed with
  `ERR_PNPM_IGNORED_BUILDS`.
- `slice doctor` reported `0 components checked, props look good` for a component that does not
  parse, while `slice build` blocked on it. Doctor now reports the same source errors.
- `slice doctor` called a `sliceConfig` valid that `slice build` refuses to bundle
  (`context.enabled` without `events.enabled`); the rule lives in one function now.
- `slice init` no longer delegates to a `slicejs-cli` found by walking up from the current folder.
  Running `npx`/`pnpm dlx slicejs-cli@latest init` inside another Slice project used that project's
  CLI instead of the requested one.
- `slice init` no longer scaffolds from a framework that sits next to a globally installed CLI.
  The only accepted fallback is the new project's own `node_modules`, and a failed install now
  stops with the retry command instead of continuing with a runtime the project does not depend on.

---

## [4.3.0] - 2026-10-23

### Added

- Added `slice docs list`, `slice docs search`, and `slice docs get`.
- Added framework, Slice.js Components, and cross-catalog documentation sources.
- Added JSON and raw Markdown output modes for agent and CI workflows.
- Added support for the Slice.js Components documentation manifest.

### Fixed

- Fixed `--no-version-check` so Commander’s negated option is respected.

---

## [4.2.0] - 2026-07-30

### ⚠️ The build now fails on things it used to let through

A minor rather than a major because no existing invocation breaks — every flag
that worked on 4.1.1 still works. But builds that passed on 4.1.1 can fail on
4.2.0, so read this before upgrading. Each of these was already a guaranteed
runtime failure: the build was reporting success on output that could not work.
The fix is in your source, not in pinning the old version.

- **A component registered in `components.js` with no default export.** The
  runtime loads components with `const { default: myClass } = await import(...)`,
  so such an entry can never resolve. Note `components.js` is auto-generated by
  scanning directories, so a plain module parked at
  `<Category>/<Name>/<Name>.js` gets registered by accident — move it out of the
  components tree.
- **An unresolved relative import.** `import { x } from './typo.js'` used to be
  dropped silently, leaving `x` undefined at runtime with nothing said at build.
- **An unresolved npm package.** Previously opt-in via `--strict-external`; now
  the default. Pass `--no-strict-external` if the package is provided some other
  way (a shim under `src/public/`).
- **A cycle between relative helper modules.** Bundled helpers are evaluated in
  dependency order and cannot reproduce ES module live bindings, so one side
  would read the other's exports before they exist. Cycles work in `slice dev`
  (real ES modules), which made this a dev/production divergence.
- **A file that cannot be minified.** It is still copied through so `dist/` stays
  usable, but the build now reports it and exits non-zero. Pass
  `--allow-unoptimized` to accept it.

`--strict-external` still parses (it now asks for the default) so existing CI
scripts keep working.

### Fixed

- **`slice build` exited 0 on failure.** `runWithVersionCheck` caught every
  command error, printed it, and returned normally, so a red `Build failed`
  still exited 0 — CI read it as a passing build. Both that path and
  `build()`'s `false` return now set a non-zero exit code.
- **Module-level named exports in a component broke the bundle.** `export const`
  / `export function` / `export class` survived into the class factory, where
  `export` is a syntax error. Only `export default` was being stripped.
- **Top-level `await` shipped unminified.** Terser ran without `module: true`,
  so it parsed sources as scripts, where top-level `await` is invalid; the error
  was caught and the file copied verbatim. The starter's own `App/index.js`
  documents this pattern in a comment, so it fired on every build that used it.
- **Component names that are not valid identifiers emitted invalid JavaScript.**
  A component named `my-btn` produced `window.my-btn = my-btn; return my-btn;`.
  The global is now keyed by string and the factory returns the module's real
  default export, whatever it is named.
- **A component using top-level `await` produced an invalid factory.** The
  factory is emitted `async` for those components, and its registration awaits
  it.
- **The generated `.d.ts` was invalid TypeScript for awkward names.** Component
  names, prop names and event payload keys went straight into identifier and
  property-key positions: `export interface my-btnProps`, `data-id?: string`.
  `jsconfig.json` includes that file, so a broken one took out editor tooling
  for the whole project.
- **vendor-shared could be emitted without part of its dependency closure.** A
  helper over `minVendorSharedTransformedSize` (2 KB) was extracted while a
  module it imports, being smaller, was not — so the helper bound a key
  vendor-shared never registered, and the bundle threw while loading.
- **Property mangling was inconsistent across files.** Source files mangled
  `/^_/` while bundles (since af946f8) did not, and both generators write into
  the same `dist/`. Measured: `_loadNotes` stayed itself inside a bundle and
  became `ki` in the individual file. Now off in both.

### Added

- **Every emitted bundle is verified to parse before it is written**, regardless
  of `--minify`. Errors name the component or dependency the invalid code came
  from, instead of a position in a generated file.
- **Source diagnostics with file, line, column and a code frame** for a
  component that does not parse, replacing Terser's `Unexpected token punc «(»`
  and a position inside the bundle.
- **Every component registered in `components.js` is validated**, not just the
  ones a route reaches. The bundler only ever sees routed components, so an
  unrouted one was checked nowhere.
- **A warning when a component builds a name that is not registered.** Kept a
  warning, not an error: components legitimately build optional ones — the
  framework's own `Button` does `if (this.icon) slice.build('Icon', ...)`.
- `--allow-unoptimized` to accept a build where some file could not be minified.
- All Terser configuration moved behind `commands/utils/JsMinifier.js`. It was
  hand-written in three places that had drifted; nothing else imports terser now.

---

## [4.1.1] - 2026-07-29

### Fixed

- **`moduleImports` survives the vendor-shared collection pipeline.** A relative
  helper extracted into `slice-bundle.vendor-shared.js` lost the record of its
  own imports in `collectRouteExternalDependencyIndex`,
  `indexExternalDependencyUsage` and
  `generateVendorSharedDependencyBundleContent`. Its IIFE was then emitted with
  no bindings for them and outside topological order, so the bundle threw on
  load — e.g. `ReferenceError: Check is not defined` for a helper importing
  named icons from `lucide`. Since the critical/vendor-shared bundles load
  before anything renders, this took down the whole production app while `dev`
  (no bundles) stayed green.

  Affects any project where a component imports a relative helper that itself
  imports a bare package, and that helper is used by enough routes to be
  extracted into `vendor-shared`.

### Known limitations

- The transitive closure of a shared dependency is not pulled into
  `vendor-shared` with it. If a helper clears `minVendorSharedTransformedSize`
  (2 KB) but a module it imports does not, the helper is emitted into
  `vendor-shared` while its dependency stays inlined in the route bundles, and
  the binding resolves to `undefined`. Pre-existing — this release changes the
  symptom (a load-time `TypeError` instead of a lazy `ReferenceError`), not the
  cause.

---

## [3.8.0] - 2026-07-07

### Added

- **Transitive dependency resolution for `slice get`**: downloading a component
  now installs the full dependency tree instead of just its own three files.
  Two dependency kinds are resolved from the downloaded source:
  - **Component dependencies** referenced via `slice.build('X')` or via a
    relative import of another component's entrypoint
    (e.g. `Pagination` → `../../Service/DataGridEngine/DataGridEngine.js`).
  - **Helper `.js` modules** imported relatively (e.g. `DragDropService` →
    `./dndGeometry.js`), downloaded into their mirrored location and scanned
    recursively for their own dependencies.
  - Resolution is recursive, deduplicated via a shared visited-set (a dependency
    shared by several requested components downloads once), and cycle-safe.
- **`--no-deps` flag** on `slice get` / `slice registry get` to restore the
  previous behavior and install only the requested component.
- New shared analyzer `commands/utils/analyzeSource.js` (Babel AST) that extracts
  `slice.build('X')` targets and relative import specifiers from a source file.
- **Self-contained production build**: `slice build` now copies the framework
  runtime entry into `dist/Slice/Slice.js`. The app bootstraps with
  `import Slice from '/Slice/Slice.js'`; emitting it into `dist` means serverless
  deploys (Vercel `includeFiles: dist/**`) ship the framework instead of relying
  on a runtime `node_modules` read — which is pruned by the file tracer and, under
  pnpm, hidden behind a symlink (fixed a 404-on-mount on Vercel). Resolution is
  done from the project root; if the framework can't be resolved the build warns
  and continues.

### Changed

- `ComponentRegistry.installComponent` accepts an options object
  (`{ seen, withDeps, isDep }`); transitively-pulled dependencies that already
  exist locally are skipped without an overwrite prompt.

---

## [3.6.5] - 2026-06-14

### Fixed

- **SIGINT/SIGTERM listener leak**: Handlers moved to module level and registered once. Watcher restarts no longer accumulate duplicate shutdown handlers.
- **Race condition in `components.js` writes**: `ComponentRegistry` is now a shared singleton. The `_registryLock` chain is preserved on error so subsequent writes are never lost.
- **Error stacks now visible**: All catch blocks across `client.js`, `bundle.js`, and `init.js` log `error.stack` in addition to `error.message`.
- **Port validation**: `parsePort()` validates `--port` values (1–65535) with a clear error for invalid input like `--port abc`.
- **`--no-version-check` now works**: `runWithVersionCheck` reads `program.opts().noVersionCheck` and skips version checks when set.
- **`parseUserAgent` test**: Passing explicit `undefined` triggered the default parameter. Changed to `null`.
- **Perf-budget test EPERM**: Replaced `ensureSymlink` + `.catch()` fallback with `fs.copy(..., { dereference: true })` for Windows compatibility.

### Changed

- **`loadConfig` deduplicated**: `startServer.js` now imports `loadConfigSync` from the shared module instead of maintaining a local copy.
- **`NODE_ENV` save/restore extracted**: The 5-line pattern duplicated in `build`, `dev`, and `start` was extracted to a `withNodeEnv(env, fn)` helper.
- **Init command** `--yes` refactored: positional `[name]` argument added, `-y`/`--yes` changed to boolean-only flag.

### Removed

- **`slice update` / `slice upgrade` commands**: Removed from CLI and documentation.
- **`postinstall` lifecycle hook**: `post.js` deleted, `"postinstall"` script removed from `package.json`.

[Unreleased]: https://github.com/VKneider/slicejs-cli/compare/v4.10.0...HEAD
[4.10.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.10.0
[4.9.3]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.9.3
[4.9.2]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.9.2
[4.9.1]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.9.1
[4.9.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.9.0
[4.8.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.8.0
[4.7.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.7.0
[4.6.2]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.6.2
[4.6.1]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.6.1
[4.6.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.6.0
[4.5.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.5.0
[4.4.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.4.0
[4.3.0]: https://github.com/VKneider/slicejs-cli/releases/tag/v4.3.0
[3.6.5]: https://github.com/VKneider/slicejs-cli/releases/tag/v3.6.5
