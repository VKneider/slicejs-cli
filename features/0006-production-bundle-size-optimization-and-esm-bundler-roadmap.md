---
id: "0006"
title: "Production bundle size optimization and ESM bundler roadmap"
repo: "slicejs-cli"
status: implemented
area: cli
priority: high
created: 2026-12-22
updated: 2026-12-23
target: "TBD"
owners: []
related: []
depends_on: []
blocks: []
---

# Production bundle size optimization and ESM bundler roadmap

## Summary

Significantly reduce production bundle size across Slice.js apps in two phases: first via targeted, low-risk fixes to the existing V2 bundler (stripping dev-only DevTools panels from `slice-bundle.framework.js`, enabling selective symbol tree-shaking in `ExternalModuleBundler`, minifying embedded HTML/CSS payloads, recognizing `DomService.reconcile()` in `DependencyAnalyzer`, and preventing `shared-core` mega-bundles); and second via a long-term migration of the production bundler from custom IIFE/Terser concatenation to native ESM code-splitting powered by `esbuild`, with content-hashed immutable caching by default.

## Problem / motivation

A workspace-wide production bundle audit (2026-12-22) across `conclave`, `slicejs-components`, and `slice.js_docs` revealed oversized production bundles caused by four structural defects in the current bundler pipeline:

| App | Total JS (raw) | Gzip | Brotli | Largest bundles |
|---|---:|---:|---:|---|
| `conclave` | 1,764.8 KB | 465.7 KB | 426.9 KB | `vendor-shared.js` (739.0 KB), `multiroute-appshell--p6.js` (241.0 KB), `framework.js` (148.3 KB) |
| `slicejs-components` | 6,270.1 KB | 1,447.0 KB | 1,112.6 KB | `shared-core.js` (5,009.6 KB, 186 comps), `vendor-shared.js` (743.4 KB), `framework.js` (193.8 KB) |
| `slice.js_docs` | 1,715.4 KB | 407.6 KB | 339.4 KB | `architecture-service-patterns.js` (1,064.4 KB, 48 comps), `shared-core.js` (232.3 KB), `framework.js` (197.4 KB) |

Root causes verified in source:

1. **DevTools panels ship inside production `slice-bundle.framework.js` as dead code.**
   - `commands/utils/bundling/DependencyAnalyzer.js` (lines 314–401) adds `Debugger`, `EventManagerDebugger`, `ContextManagerDebugger`, `TranslatorDebugger`, `LeakInspector`, and `LogViewer` to the framework bundle whenever enabled in `sliceConfig.json`.
   - At runtime, `Slice.js` (lines 748–798) gates all 6 panels behind `const isDev = !window.slice.isProduction()`, so none of them are ever mounted in production.
   - Those 6 panels account for **168.3 KB of unminified source (40.9% of all structural framework code)**.
2. **Zero tree-shaking for external npm packages (`export *`).**
   - `commands/utils/bundling/ExternalModuleBundler.js` (lines 260–266) generates a virtual entry with `export * from "<pkg>"`, forcing `esbuild` to bundle the entire library regardless of which named exports the app imports.
   - Measured minified sizes inside `vendor-shared.js`: `lucide` = **467.5 KB** in `ExternalModuleBundler` / **540.5 KB** raw esbuild `export *` — yet Conclave only imports **89 named icons**, which tree-shake down to **19.9 KB (-96.3%)**! Similarly, `chart.js/auto` = **203.4 KB** (default import; selective chart registration can cut further at app level), and `three` = **729.8 KB** in `slicejs-components` (namespace import `import * as THREE`).
3. **Embedded component HTML and CSS are serialized raw inside JS bundles.**
   - `BundleGenerator.js` (lines 1809–1810, 2866–2867) embeds `JSON.stringify(data.html)` and `JSON.stringify(data.css)` without stripping comments or whitespace, inflating every component entry.
   - Measured embedded payloads:
     - `conclave/slice-bundle.multiroute-appshell--p6.js` (240.3 KB): **65.0 KB CSS (27.0%)** → **44.5 KB** minified with `esbuild` (-20.5 KB in a single chunk) + 13.2 KB HTML.
     - `slicejs-components/slice-bundle.shared-core.js` (4,996.1 KB): **782.7 KB CSS (15.7%)** → **605.7 KB** minified (-177.1 KB) + **602.0 KB HTML (12.1%)**.
     - `slice.js_docs/slice-bundle.architecture-service-patterns.js` (1,061.7 KB): **113.7 KB CSS (10.7%)** → **82.5 KB** minified (-31.1 KB) + **258.6 KB HTML (24.4%)**.
4. **Unbounded `shared-core` and MultiRoute dependency avalanches.**
   - `BundleGenerator.js` pins `shared-core` (`pinnedKeys: new Set(['shared-core'])`, line 333) so it never splits even when far above `maxRouteBundleSize` (120 KB), producing a **5.0 MB** `shared-core.js` (186 components, including every `*Documentation` page) in `slicejs-components` and a **1.06 MB** single route bundle (48 doc pages) in `slice.js_docs`.
5. **Custom IIFE wrapping causes recurring bundler edge cases and prevents immutable caching.**
   - Same-bundle ESM imports between modules in `vendorShared` get stripped into unbound references (`conclave/docs/GOTCHAS.md` §36); module-level `export const` in Services crashes Terser (§37); `DependencyAnalyzer` misses dynamic helpers such as `DomService.reconcile(..., { component: 'Row' })`; `/bundles/` is served `Cache-Control: no-store` by default because `--hash-filenames` is opt-in; and `Controller.registerBundleLegacy` still carries `new Function(...)` (incompatible with strict CSP).

## Proposed direction

Split delivery into two clear phases so immediate size wins ship quickly without blocking on a full bundler rewrite:

### Phase 1 — High-ROI V2 bundler optimizations (backward-compatible)
- **Strip dev-only Structural panels in production builds:** `DependencyAnalyzer` excludes `Debugger`, `EventManagerDebugger`, `ContextManagerDebugger`, `TranslatorDebugger`, `LeakInspector`, and `LogViewer` when building for production (optional `--include-devtools` escape hatch if ever needed for staging diagnostics).
- **Selective symbol tree-shaking in `ExternalModuleBundler`:** Collect the union of imported specifiers per bare package across the project (`named` set, `needsDefault`, `needsNamespace`). When no consumer uses `import * as ns` or dynamic `import(pkg)`, emit `export { A, B, C } from "<pkg>"` instead of `export * from "<pkg>"`. Fall back to `export *` only when a namespace import exists.
- **Minify embedded HTML and CSS inside bundles:** Strip CSS comments/redundant whitespace (e.g., via `esbuild.transform(..., { loader: 'css', minify: true })`, zero new dependencies) and collapse safe HTML template whitespace before `JSON.stringify`.
- **Recognize `DomService.reconcile()` in `DependencyAnalyzer`:** Detect static `{ component: 'ComponentName' }` object-property literals passed to `.reconcile(...)` so reconciled child components are statically assigned to the owning route bundle.
- **Fix `shared-core` / MultiRoute over-grouping:** Avoid merging leaf route components referenced only through a `MultiRoute` / catalog map into `shared-core`, and allow `shared-core` splitting (or chunked dependency arrays) when exceeding a configurable budget.
- **Add per-package and per-bundle size breakdown to `slice build --analyze`:** Surface the top contributors (packages, components, CSS/HTML vs JS) so regressions are visible immediately.

### Phase 2 — Native ESM production bundler on `esbuild` + immutable caching
- Replace custom IIFE factory wrapping and Babel/Terser string rewriting with an `esbuild` multi-entry ESM build (`format: 'esm'`, `splitting: true`, virtual plugin for component `.html`/`.css` assets).
- Eliminates same-bundle import stripping (§36), Service `export const` Terser failures (§37), and redundant per-module boilerplate.
- Enable content-hashed bundle filenames by default (`slice-bundle.<key>.<hash>.js`) paired with `Cache-Control: public, max-age=31536000, immutable` in `api/framework/server.js` (keeping `bundle.config.json` `no-cache`).
- Remove legacy `Controller.registerBundleLegacy` (`new Function`) from `slice.js` to support strict CSP (`script-src 'self'`).

## Alternatives considered

- **Option A — Jump straight to a full `esbuild` ESM bundler rewrite:** Cleanest final architecture, but high scope and higher regression risk across `slice.js`, `slicejs-cli`, `slice export`, and Conclave. Delays 40–70% size savings that Phase 1 can deliver safely right away.
- **Option B — Ask app authors to manually split imports or inline icon data:** Already forced Conclave into manual workarounds (`GOTCHAS.md` §36); pushes bundler deficiencies onto every Slice user.
- **Option C — Only rely on Brotli/Gzip (`--compress`):** Helps transfer size somewhat, but does not eliminate parse/compile cost of 500 KB–5 MB of unused JS or unused DevTools panels, and still leaves Conclave at 427 KB br and `slicejs-components` at 1.11 MB br.

## Scope

### In scope
- Phase 1 optimizations in `repos/slicejs-cli/commands/utils/bundling/` (`DependencyAnalyzer.js`, `ExternalModuleBundler.js`, `BundleGenerator.js`).
- `slice build --analyze` size attribution report (JS vs HTML vs CSS, per-external-package sizes).
- Unit and integration tests covering selective tree-shaking, DevTools exclusion, HTML/CSS minification, `DomService.reconcile()` detection, and `shared-core` splitting.
- Phase 2 architectural RFC/spike and migration plan (tracked as follow-up milestone once Phase 1 ships).

### Out of scope
- Changing dev-mode zero-build architecture (dev continues serving native ESM + `/@slice-modules/`).
- Removing `slice build --no-minify` / `--sourcemap` debug options.
- Changing component authoring syntax (`.js` + `.html` + `.css` remains unchanged).

## Compatibility and risk

- **Public API impact:** None in Phase 1; Phase 2 changes internal bundle emission format (coordinated with `slice.js` `Controller`).
- **Existing apps affected:** All apps running `slice build` benefit automatically with smaller bundles.
- **Migration / breaking change:**
  - Phase 1: Non-breaking. Caveat: if any app dynamically accesses a property on a bare package via an untracked re-export, selective tree-shaking must fall back to `export *` whenever `import * as` or `export *` is detected.
  - Phase 2: Removing `registerBundleLegacy` drops Bundle V1 support (already deprecated since V2).
- **Security / performance:** Major improvement in First Load JS, parse/eval CPU time, and memory. Phase 2 also enables strict CSP (no `new Function`) and long-lived immutable CDN caching.

## Validation plan

- **Unit tests:** `pnpm test:cli` — add tests in `repos/slicejs-cli/tests/` for:
  - `ExternalModuleBundler` named-export tree-shaking vs namespace fallback.
  - `DependencyAnalyzer` excluding DevTools in production mode and detecting `dom.reconcile(..., { component: 'X' })`.
  - CSS/HTML minification preserving template semantics (`<pre>`, `<code>`, whitespace-sensitive text, `data-t` attributes).
- **Browser/e2e tests:** `pnpm test:components:gate` and `pnpm test:lab` after building `slicejs-components` and `slicejs-lab`.
- **Product check (Conclave):** `pnpm build:conclave`, `pnpm verify:conclave`, and full `pnpm test:conclave` (both `components` and `visual` projects), recording before/after raw, gzip, and brotli sizes.
- **Artifact/release check:** Compare `dist/bundles` total sizes across `conclave`, `slicejs-components`, and `slice.js_docs`; verify `slice export --check` parity.

## Documentation impact

- **Framework docs pages:** `repos/slice.js_docs/markdown/cli-commands.md`, `markdown/getting-started/development-workflow.md`, and bundling/performance docs.
- **Component docs:** None (unless `slicejs-components` build config changes).
- **Skill / agent guidance:** Update `repos/slice.js_docs/skill/slice-js-developer` (remove obsolete bundler workaround caveats once resolved; document `DomService.reconcile` bundling support) and run `pnpm sync:skill`.
- **Workspace docs:** Record measured size reductions in the decision log.

## Open questions

- [ ] Should Phase 1 ship with a `--include-devtools` flag on `slice build` for teams who want DevTools in a staging environment?
- [ ] For `slicejs-components` (`shared-core.js` = 5 MB), should documentation pages referenced by `MultiRoute` be treated as lazy per-route chunks rather than `shared-core` dependencies?
- [ ] In Phase 2, should `--hash-filenames` become the default for `slice build` (with `--no-hash-filenames` opt-out)?

## Decision log

- 2026-12-22 - Created as `proposed` after workspace-wide bundle audit measuring `conclave` (1,764.8 KB), `slicejs-components` (6,270.1 KB), and `slice.js_docs` (1,715.4 KB).
- 2026-12-22 - Promoted to `in-progress`. Phase 1 implemented and verified across all three apps:
  - `conclave`: total JS `1,764.8 KB → 1,039.5 KB` (-41.1% raw; gzip `465.7 KB → 293.8 KB`, brotli `426.9 KB → 273.0 KB`); `framework.js` `148.3 KB → 90.4 KB` (-39.0%); `vendor-shared.js` `739.0 KB → 19.6 KB` (`lucide` tree-shaken -96.3%); all 14 emitted bundles verified loading/registering cleanly at runtime with 0 dangling/orphan refs.
  - `slicejs-components`: `shared-core.js` `5,009.6 KB → 1,146.8 KB` (-77.1% initial shared payload; gzip `1,116.3 KB → 251.9 KB`); `framework.js` `193.8 KB → 96.1 KB` (-50.4%); 0 dangling/orphan refs.
  - `slice.js_docs`: total JS `1,715.4 KB → 1,549.1 KB` (-9.7%); `framework.js` `197.4 KB → 91.8 KB` (-53.5%); eliminated the 1,064.4 KB `architecture-service-patterns.js` merged mega-bundle into lazy 31–122 KB per-page chunks; 0 dangling/orphan refs.
  - Next milestone: branch off `master` to modularize `BundleGenerator.js` (3,780+ lines) into focused modules and prepare Phase 2 ESM bundling optimizations.
- **2026-12-23 (Modular Bundler Refactor on `refactor/modular-bundler`):** Decomposed the 4,002-line monolithic `BundleGenerator.js` into 12 focused, strictly acyclic modules across `shared/`, `planner/`, `transform/`, and `emit/`, leaving `BundleGenerator.js` (~470 lines) as a clean backward-compatible facade (`esbuild` remains encapsulated solely in `ExternalModuleBundler.js`; `terser` in `JsMinifier.js`).
  - Added `splitOversizedSharedCore()` in `planner/BudgetRebalancer.js` (default 450 KB unminified code threshold ≈ 180–225 KB minified / 40–60 KB gzipped) which splits oversized `shared-core` chunks into `shared-core--p1..pN` and rewrites every referencing route bundle's `dependencies` in lockstep (0 dangling, 0 orphans).
  - Verified on real apps: `slicejs-components`'s 1.15 MB `shared-core.js` now splits into 7 balanced chunks (largest 225.6 KB raw / 61.4 KB gzip / 58.2 KB brotli); `conclave` and `slice.js_docs` stay single `shared-core` bundles with 0 extra round-trips.
  - Added isolated unit suite `tests/bundling-modular.test.js` (15 tests); 125/125 CLI bundler tests passing.
- **2026-12-23 (Modular Bundler Optimizations on `refactor/modular-bundler`):** Built four high-ROI optimizations directly on the modular architecture, plus fixed a real `ExportRewriter` bug caught during runtime verification:
  - **Isolated heavy external vendor chunks** (`planner/SharedDepsPlanner.js`): heavy external packages (`>= 50 KB`) used by a strict subset of routes are isolated into `vendor-<pkg>` chunks (`registerVendorSharedDependencies: true`, zero runtime changes needed). On `slicejs-components`, `three` (738.2 KB) moved to `vendor-three` (loaded only by `/game` & `/playground`), cutting `vendor-shared.js` from `777.5 KB → 39.3 KB` (-94.9%) across the other 49+ routes.
  - **Coverage-aware targeted shared component chunks** (`planner/RoutePlanner.js`): heavy shared components (`>= 25 KB`, `< 50%` route coverage) are emitted as targeted `shared-<name>` chunks wired only to routes that use them (`shared-table`, `shared-datalist`, `shared-form`, `shared-enhancededitor`, `shared-card`). On `slicejs-components`, `shared-core` shrank from 7 chunks (`1,146.8 KB`) to 3 chunks, cutting median route First-Load JS from `~2,131 KB → 772.2 KB raw (202.3 KB gzip)` (-64% on top of Phase 1, -87% vs baseline!).
  - **Conditional boilerplate elision** (`emit/BundleEmitter.js`): pure component bundles omit unused `SLICE_BUNDLE_DEPENDENCIES` and `__sliceResolveDefaultExport` helpers.
  - **Size attribution report** (`emit/BundleReport.js` + `commands/bundle/bundle.js`): added JS/CSS/HTML composition, external package breakdown, and transitive First-Load JS per route to `--analyze` and `--verbose`/`--json`.
  - **Bugfix** (`transform/ExportRewriter.js`): preserved module-scope binding for `export default class Foo {}` / `export default function foo() {}` in helper modules (fixing `ReferenceError: ThemeOverride is not defined` in `slicejs-components` `vendor-shared.js`).
- **2026-12-23 (Parallel Bundle Loading + Default Content-Hashed Immutable Caching):**
  - `repos/slice.js`: `Controller.loadBundleWithDependencies()` and `Slice.js` route preloading now load sibling dependencies in parallel via `Promise.all` (collapsing multi-chunk route loads such as 19 chunks on `slicejs-components /docs/feedback/modal` into parallel HTTP/2 waves); `server.js` serves content-hashed `slice-bundle.*.<8-hex>.js` with `Cache-Control: public, max-age=31536000, immutable` while keeping `bundle.config.*` and unhashed bundles `no-store`; `buildBundleImportPath()` omits redundant `?v=` query strings on hashed filenames.
  - `repos/slicejs-cli`: `slice build` and `slice export` now enable `--hash-filenames` by default (with `--no-hash-filenames` opt-out); `vercel` and `nginx` export presets add immutable cache headers for content-hashed bundles.
- **2026-12-23 (Phase 2 Implemented on `feat/esm-native-bundler` — Native ESM `esbuild` Bundler + Strict CSP):**
  - `repos/slicejs-cli`: added `emit/EsmBundleCompiler.js` (single multi-entry `esbuild` pass with `format: 'esm'`, `splitting: true`, `keepNames: true`, `metafile: true`, virtual component entries, parallel HTML/CSS minification, automatic `slice-chunk.<name>.<hash>.js` splitting, `esbuild` strictly encapsulated in `ExternalModuleBundler.js`). Made Native ESM the default bundler (`format: 'esm'`, with `--legacy-bundler` opt-out for V2 comparison). Updated `ManifestBuilder.js` (`bundles.chunks` + per-entry `esmChunks`), `BundleReport.js` (ESM chunk + exact CSS/HTML/npm package attribution), `cleanBundles()` (`slice-chunk.*`), and `vercel`/`nginx` export presets (immutable cache headers for `slice-chunk.*`).
  - `repos/slice.js`: removed `Controller.registerBundleLegacy` (`new Function`) for strict CSP (`script-src 'self'`), and extended `Controller.buildBundleImportPath` and `server.js` immutable caching/precompression patterns to cover `slice-chunk.*.<8-char>.js`.
  - **Measured apples-to-apples benchmarks (V2 `--legacy-bundler` vs Native ESM default on exact same commits):**
    - **`conclave`** (88 components, 12 routes): bundle generation **`12.44s → 2.85s` (4.4× faster)**; total `slice build --compress` **`24.0s → 14.7s`**; total raw **`1,044.4 KB → 996.6 KB` (-47.8 KB)**; First-Load `/dashboard` **`703.5 KB → 685.7 KB`**; `lucide` tree-shaken to **`14.8 KB`**, `lz-string` to **`5.0 KB`**. Verified all 6 routes (`/`, `/dashboard`, `/comparar`, `/plantilla`, `/mis-respuestas`, `/resumen`) in Chromium with 24/24 bundles/chunks HTTP 200 and 0 errors.
    - **`slicejs-components`** (245 components, 133 routes): bundle generation **`48.14s → 7.08s` (6.8× faster)**; total `slice build` **`64.3s → 23.4s`**; total raw **`6,707.1 KB → 6,308.3 KB` (-398.8 KB)**, gzip **`1,683.6 KB → 1,640.4 KB` (-43.2 KB)**; `three` chunk tree-shaken **`738.2 KB → 551.9 KB` (-25.2% raw / -22.8% gzip)**; First-Load `/playground` **`1,659.6 KB (433.3 KB gz) → 1,432.8 KB (387.2 KB gz)` (-226.8 KB raw / -46.1 KB gzip)**.
    - **`slice.js_docs`** (112 components, 52 routes): bundle generation **`11.20s → 2.87s` (3.9× faster)**; total `slice build` **`19.0s → 11.8s`**; total raw **`1,563.0 KB → 1,541.7 KB`**; First-Load `/Documentation/CLI` **`560.5 KB (156.7 KB gz) → 546.6 KB (155.7 KB gz)`**.
  - **Verification:** `repos/slice.js` unit suite **275/275 pass**; `repos/slicejs-cli` bundler/ESM/contract suites **51/51 pass**; full framework Playwright E2E **13/13 pass** (plus **15/15** on `--repeat-each=5` stability gate for Journeys 7, 8, and 13); `pnpm doctor` 0 errors; `pnpm verify:conclave` green; `pnpm lint:conclave` 0 errors.
