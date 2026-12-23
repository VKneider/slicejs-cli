---
id: "0007"
title: "Dev server live reload, CSS hot-swap and browser error overlay"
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

# Dev server live reload, CSS hot-swap and browser error overlay

## Summary

Upgrade `slice dev` to provide a complete, modern browser feedback loop for **all** project files — not just `api/` restarts. Editing `.css` or theme files hot-swaps styles in place without losing UI state; editing `.js`, `.html`, `routes.js`, `locales/*.json`, or `sliceConfig.json` triggers an instant automatic browser reload; and syntax, module-load, or runtime build errors render an actionable in-browser Error Overlay with file and line information.

## Problem / motivation

Today, `commands/startServer/startServer.js` prints `Development mode: serving files from /src (HMR enabled)`, but `commands/startServer/watchServer.js` only watches `api/**/*` and kills/restarts the Node process on change. As a result:

- Editing any component `.js`, `.html`, `.css`, theme, route, or translation file under `src/` requires manually switching to the browser and hitting refresh every single time.
- CSS tweaks lose current route state, open modals, scroll position, and form inputs on every manual reload.
- When `slice.build()` fails in dev (e.g., syntax error, missing `.html`/`.css` 404, exception in `init()`, duplicate `sliceId`), `Slice.js` logs to the console and returns `null`, which often surfaces only as a secondary `appendChild: parameter 1 is not of type 'Node'` error instead of a clear diagnostic on screen.
- When `api/` restarts, the browser does not know the server came back up.

## Proposed direction

Coordinate a lightweight dev-only channel between `slicejs-cli` (`watchServer.js`) and `slice.js` (`api/framework/server.js` + `StylesManager`):

1. **Full-project file watching (`slice dev`):**
   - Extend `watchServer.js` (keeping `--no-hmr` / `--no-reload` opt-out) to watch both `api/**/*` (server restart) and `src/**/*` (`Components/**`, `App/**`, `public/Themes/**`, `locales/**`, `routes.js`, `sliceConfig.json`).
   - Also auto-sync `src/Components/components.js` when a component directory is added/removed in `src/Components/` (already done at startup via `syncComponentsRegistry`).
2. **Dev event stream (SSE `/@slice-hmr` or WebSocket) + injected client script:**
   - In `development` mode only, `createSliceServer()` exposes a lightweight SSE endpoint (zero extra dependencies, works through proxies cleanly) and injects a small `<script type="module" src="/@slice-hmr-client.js">` into `App/index.html` responses.
   - Never active or exposed in `production` mode (`slice start`, `slice build`, `slice export`).
3. **File-type update strategy (covers all files):**
   - **Component `.css` & global styles (`src/Components/**/*.css`, `src/Styles/*.css`):** Fetch the updated stylesheet and replace it in place in `StylesManager` (ideally backed by per-component `CSSStyleSheet` / `adoptedStyleSheets` or tagged `<style data-slice-style="ComponentName">`) — **zero page reload, full UI state preserved**.
   - **Theme `.css` (`src/public/Themes/*.css`):** Re-apply the active theme via `ThemeManager` in place without reload.
   - **`.js`, `.html`, `routes.js`, `sliceConfig.json`:** Trigger immediate `window.location.reload()` (preserving URL/route). Because Web Components cannot re-run `customElements.define()` for an already-registered tag name in the same document, full reload is reliable, fast (zero-build ESM), and avoids stale custom-element state.
   - **Locale dictionaries (`src/locales/**/*.json`):** Either reload or trigger `slice.translator` hot dictionary refresh when translator is enabled.
   - **`api/**/*` server restarts:** Client detects SSE disconnect, polls/reconnects automatically, and reloads once the restarted server is ready.
4. **In-browser Dev Error Overlay:**
   - Captures dev-time syntax/transform errors reported by the server, unhandled `window` errors/rejections, and fatal `slice.build()` / `Slice.js` initialization failures.
   - Renders a dismissible Shadow-DOM overlay (isolated from app CSS) showing error code, component name, `file:line`, message, and suggested fix — auto-dismissing when the next file save succeeds.

## Alternatives considered

- **Option A — CSS-only hot reload (no JS/HTML reload):** Leaves the most common workflow (editing `.js` and `.html`) still requiring manual refresh. Rejected per product direction (must cover all file types).
- **Option B — True JS HMR for Custom Elements via class-prototype patching/proxy wrappers:** Complex, brittle with private class fields (`#field`), constructor side effects, and `EventManager`/`ContextManager` bindings. Fast live reload on JS/HTML + true hot-swap on CSS/Themes hits 95% of the UX benefit with a fraction of the complexity.
- **Option C — Adopt Vite as the dev server:** Replaces `createSliceServer()` and breaks Slice's unified Express middleware/SEO/env parity between dev and prod. Keeping Slice's lightweight server + SSE client preserves zero-build simplicity and dev/prod parity.

## Scope

### In scope
- Watching `src/**/*` and `api/**/*` in `slice dev` with debouncing and `--no-hmr` opt-out.
- Dev-only SSE endpoint and client script injection in `api/framework/server.js`.
- Per-component / per-theme CSS hot-swap in `StylesManager` / `ThemeManager`.
- Automatic browser live reload on `.js`, `.html`, `routes.js`, `locales/`, `sliceConfig.json`, and after `api/` restarts.
- Dev-only Shadow-DOM Error Overlay for build/load/runtime errors.
- Automatic `components.js` resync when new component folders are added/deleted during `slice dev`.

### Out of scope
- Stateful JS module HMR (patching live Custom Element instances in place).
- Any changes to production (`slice start`, `slice build`, `slice export`) runtime behavior or bundle payload.
- Remote/tunnel live reload or multi-device synchronized browsing.

## Compatibility and risk

- **Public API impact:** Additive internal dev endpoints (`/@slice-hmr`, `/@slice-hmr-client.js`) and `StylesManager.updateComponentStyles(name, css)` helper.
- **Existing apps affected:** All apps using `slice dev` get automatic live reload, CSS hot-swap, and the error overlay automatically; `--no-hmr` disables it.
- **Migration / breaking change:** None. Apps that customize `api/index.js` via `createSliceServer()` receive it automatically.
- **Security / performance:**
  - Strictly gated to `runMode === 'development'`; endpoints return 404 and no script is injected in production.
  - Ensure `chokidar` ignores `node_modules/`, `dist/`, `.git/`, `.slice-deps/`, and generated files (`slice-build.generated.d.ts`, `AGENTS.md`) to avoid reload loops and OS file-watcher exhaustion on Windows.

## Validation plan

- **Unit tests:**
  - `pnpm test:cli`: test `watchServer.js` event classification (CSS hot-swap vs JS/HTML reload vs API restart vs ignored generated files).
  - `pnpm test:framework`: test `server.js` dev-only SSE route, HTML script injection in dev, and strict absence (404 / no injection) in production mode.
- **Browser/e2e tests:** Playwright test booting `slice dev` against a temp project: modify a `.css` file and verify style updates without resetting an in-memory JS counter (proving no reload); modify a `.js` and `.html` file and verify page reloads with updated DOM; introduce a syntax error and verify the Error Overlay appears and clears after fixing.
- **Product check (Conclave):** Run `pnpm dev:conclave` and verify zero watcher loops on Windows, clean shutdown (`Ctrl+C`), and `pnpm verify:conclave` / `pnpm build:conclave` remain unaffected.
- **Artifact/release check:** Verify `slice build` and `slice export --check` contain zero references to `/@slice-hmr`.

## Documentation impact

- **Framework docs pages:** `repos/slice.js_docs/markdown/cli-commands.md`, `markdown/getting-started/development-workflow.md`.
- **Component docs:** None.
- **Skill / agent guidance:** Update `slice-js-developer` CLI/dev workflow reference and run `pnpm sync:skill`.
- **Workspace docs:** None.

## Open questions

- [ ] Should `StylesManager` switch to per-component `CSSStyleSheet` (`adoptedStyleSheets`) for both dev and prod, or use tagged `<style data-slice-component="...">` elements as a fallback?
- [ ] Should editing `src/locales/*.json` hot-reload translations via `slice.translator` without page reload, or do a full reload like `.js`/`.html`?
- [ ] Should the Error Overlay also support opening files in an editor (`vscode://file/...`) or keep copyable `file:line` text first?

## Decision log

- 2026-12-22 - Created as `proposed` after reviewing `startServer.js` / `watchServer.js`; user confirmed live reload should cover all file types (CSS hot-swap + JS/HTML/config reload + error overlay).
- 2026-12-23 - Implemented full-project `api/` + `src/` watcher with `classifyDevChange()` and auto `components.js` resync in `slicejs-cli` (`watchServer.js`, `startServer.js`), paired with dev-only SSE `/@slice-hmr`, `/@slice-hmr-client.js`, localhost+token-guarded `/@slice-hmr/notify`, Shadow-DOM Error Overlay, and in-place CSS/theme hot-swap in `slice.js` (`devLiveReload.js`, `server.js`, `StylesManager.js`, `ThemeManager.js`). Strictly disabled/404 in production. Added `devLiveReload.test.js` and `tests/dev-live-reload.test.js`.
