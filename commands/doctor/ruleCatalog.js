/**
 * Single source of truth for every diagnostic rule emitted by `slice doctor`
 * and `ProjectValidation.js`.
 *
 * Designed for scalability: adding a new rule only requires adding a declarative
 * entry here and wiring its evaluator in the corresponding rule module. A unit
 * contract test enforces 1:1 parity between emitted codes and `RULE_CATALOG`.
 */

export const RULE_CATEGORIES = Object.freeze([
  'config',
  'environment',
  'deps',
  'registry',
  'component',
  'lifecycle',
  'props',
  'routes',
  'css',
  'security',
  'events',
  'server',
  'seo',
  'translator',
  'docs',
  'tooling'
]);

const INITIAL_RULES = [
  // ── Environment & Project Setup ───────────────────────────────────────────
  {
    code: 'doctor.node-js-version',
    category: 'environment',
    severity: 'error',
    blocksBuild: false,
    fixable: false,
    summary: 'Node.js runtime must be v20 or newer.',
    why: 'Slice CLI and framework tooling rely on modern ESM, test runner, and standard library APIs shipped in Node.js >= 20.',
    fixCommand: 'Upgrade Node.js to v20+ (e.g. via nvm or fnm) and re-run "slice doctor".',
    docsId: 'getting-started/installation'
  },
  {
    code: 'doctor.project-structure',
    category: 'environment',
    severity: 'error',
    blocksBuild: false,
    fixable: false,
    summary: 'Required Slice project directories (src/ and api/) are missing.',
    why: 'A Slice.js project expects src/ for client code and api/ for the Express server entrypoint.',
    fixCommand: 'Run "slice init" in an empty folder or restore src/ and api/.',
    docsId: 'getting-started/project-anatomy'
  },
  {
    code: 'doctor.port-availability',
    category: 'environment',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Configured development server port is already in use.',
    why: 'Running `slice dev` will fail with EADDRINUSE unless the existing process stops or a different port is supplied.',
    fixCommand: 'Stop the process using that port or run "slice dev -p <other-port>".',
    docsId: 'cli-commands'
  },
  {
    code: 'doctor.package-manager',
    category: 'environment',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Package manager lockfiles, packageManager field, or local slicejs-cli install are inconsistent.',
    why: 'Mixed lockfiles or a missing project-local slicejs-cli cause inconsistent installs and prevent local CLI delegation.',
    fixCommand: 'Keep one lockfile, set "packageManager" in package.json, and install slicejs-cli as a devDependency.',
    docsId: 'getting-started/development-workflow'
  },
  {
    code: 'doctor.dependencies',
    category: 'deps',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'slicejs-web-framework is missing or its installed version disagrees with declared ranges.',
    why: 'A version mismatch between package.json, slicejs-cli, and node_modules leads to non-reproducible installs and runtime/CLI drift.',
    fixCommand: 'Align the slicejs-web-framework range in package.json and reinstall from the lockfile.',
    docsId: 'getting-started/installation'
  },
  {
    code: 'deps.missing-external',
    category: 'deps',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Bare npm package imported by a component is not installed in node_modules.',
    why: 'Slice resolves bare specifiers from node_modules during dev optimization and production bundling; a missing package fails the build.',
    fixCommand: 'Install the missing package with your package manager (e.g. "pnpm add <pkg>").',
    docsId: 'external-dependencies'
  },

  // ── Configuration ─────────────────────────────────────────────────────────
  {
    code: 'doctor.configuration',
    category: 'config',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'src/sliceConfig.json is missing, invalid JSON, or fails the published JSON Schema.',
    why: 'Wrong config types (e.g. string "port" or string "false" booleans) cause silent runtime failures in server and framework managers.',
    fixCommand: 'Fix src/sliceConfig.json against the Slice schema and re-run "slice doctor".',
    docsId: 'slice-config'
  },
  {
    code: 'config.context-requires-events',
    category: 'config',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'context.enabled is true while events.enabled is false.',
    why: 'ContextManager reactivity (setState -> watch/bind) dispatches through EventManager, which is only bundled when events.enabled is true.',
    bad: '{\n  "events": { "enabled": false },\n  "context": { "enabled": true }\n}',
    good: '{\n  "events": { "enabled": true },\n  "context": { "enabled": true }\n}',
    docsId: 'slice-config'
  },
  {
    code: 'config.invalid-rule',
    category: 'config',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'src/sliceConfig.json contains an invalid configuration combination.',
    why: 'Invalid manager combinations produce broken bundles or runtime errors.',
    fixCommand: 'Fix the reported field in src/sliceConfig.json and re-run "slice doctor".',
    docsId: 'slice-config'
  },

  // ── Registry & Component Files ────────────────────────────────────────────
  {
    code: 'registry.parse-error',
    category: 'registry',
    severity: 'error',
    blocksBuild: true,
    fixable: 'artifact',
    summary: 'src/Components/components.js cannot be parsed.',
    why: 'The runtime and bundler rely on components.js to map component names to categories.',
    fixCommand: 'Run "slice doctor --fix --only registry.parse-error" or "slice component list".',
    docsId: 'getting-started/project-anatomy'
  },
  {
    code: 'registry.orphan-folder',
    category: 'registry',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Folder inside src/Components/ is not mapped to any category in sliceConfig.json.',
    why: 'Components placed in unconfigured category folders (e.g. Service/ in apps with custom categories) are invisible to `slice component list` and fail at runtime with "not found in components.js".',
    fixCommand: 'Move the folder into a configured category under sliceConfig.json paths.components, or register the category in sliceConfig.json.',
    docsId: 'slice-config'
  },
  {
    code: 'component.unknown-category',
    category: 'registry',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Component is registered under a category absent from sliceConfig.json paths.components.',
    why: 'Slice resolves component URLs through paths.components; an unknown category always 404s.',
    fixCommand: 'Add the category under paths.components in src/sliceConfig.json or move the component to an existing category.',
    docsId: 'slice-config'
  },
  {
    code: 'component.duplicate-name',
    category: 'registry',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Component name exists in more than one configured category folder.',
    why: 'Slice resolves components through a flat components.js map and global customElements registry; duplicate names across categories cause the later category to silently overwrite the earlier one.',
    fixCommand: 'Rename the custom/library component with a domain prefix (e.g. ChartButton) or remove the duplicate to reuse the host app component, then run "slice component list".',
    docsId: 'getting-started/project-anatomy'
  },
  {
    code: 'component.missing-category-dir',
    category: 'registry',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Category directory declared in sliceConfig.json does not exist on disk.',
    why: 'Registered components in a missing folder cannot be loaded or bundled.',
    fixCommand: 'Create the category folder or fix its path in src/sliceConfig.json.',
    docsId: 'slice-config'
  },
  {
    code: 'component.missing-file',
    category: 'registry',
    severity: 'error',
    blocksBuild: true,
    fixable: 'artifact',
    summary: 'Component is listed in components.js, but its <Name>.js file does not exist.',
    why: 'slice.build(name) resolves <Category>/<Name>/<Name>.js; stale entries throw at runtime and fail bundling.',
    fixCommand: 'Run "slice doctor --fix --only component.missing-file" to rescan components.js, or create the missing file.',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.folder-missing-js',
    category: 'registry',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Component folder inside a category has no matching <Name>.js module.',
    why: 'Scanning folders registers the folder name in components.js, producing an unloadable component entry.',
    fixCommand: 'Create <Name>.js inside the folder or move non-component assets out of src/Components/.',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.syntax-error',
    category: 'component',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Component JavaScript file has a syntax error.',
    why: 'Unparseable modules break both browser ESM execution and production bundling.',
    fixCommand: 'Fix the syntax error at the reported file:line and re-run "slice doctor".',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.missing-default-export',
    category: 'component',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Component module has no `export default` class.',
    why: 'Slice loads components via `const { default: ComponentClass } = await import(...)`; without a default export the component cannot be built.',
    bad: 'export class UserCard extends HTMLElement {}',
    good: 'export default class UserCard extends HTMLElement {}',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.unresolved-import',
    category: 'component',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Component imports a relative JS module that does not exist on disk.',
    why: 'An unresolved relative import fails to load in the browser and breaks production bundling.',
    fixCommand: 'Fix the import specifier or create the missing relative file.',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.unregistered-build',
    category: 'component',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'slice.build("Name") references a component not registered in components.js.',
    why: 'Slice logs an error and returns null when a requested component name is missing from components.js.',
    fixCommand: 'Run "slice get <Name>", create it with "slice component create", or run "slice doctor --fix" to refresh components.js.',
    docsId: 'getting-started/build-method'
  },

  // ── Component Lifecycle & Runtime Correctness ─────────────────────────────
  {
    code: 'component.query-before-attach',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'DOM query runs before slice.attachTemplate(this) in constructor (or Visual with .html never calls attachTemplate).',
    why: 'Slice does not auto-attach templates; before slice.attachTemplate(this), the element has no children and querySelector returns null.',
    bad: 'constructor(props) {\n  super();\n  this.$title = this.querySelector(".title");\n  slice.attachTemplate(this);\n}',
    good: 'constructor(props) {\n  super();\n  slice.attachTemplate(this);\n  this.$title = this.querySelector(".title");\n  slice.controller.setComponentProps(this, props);\n}',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.set-props-not-last',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'slice.controller.setComponentProps(this, props) is followed by instance field assignments in constructor().',
    why: 'setComponentProps fires prop setters immediately; initializing `this._state = ...` afterward silently overwrites state written by eager setters.',
    bad: 'constructor(props) {\n  super();\n  slice.attachTemplate(this);\n  slice.controller.setComponentProps(this, props);\n  this._active = false;\n}',
    good: 'constructor(props) {\n  super();\n  slice.attachTemplate(this);\n  this._active = false;\n  slice.controller.setComponentProps(this, props);\n}',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.unawaited-build',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'slice.build(...) is invoked without await, .then(), Promise.all, or returning the promise.',
    why: 'slice.build() is asynchronous; forgetting `await` yields a Promise instead of a mounted component node and races with init().',
    bad: 'const card = slice.build("Card", { title: "Hi" });\nthis.$list.appendChild(card);',
    good: 'const card = await slice.build("Card", { title: "Hi" });\nthis.$list.appendChild(card);',
    docsId: 'getting-started/build-method'
  },
  {
    code: 'component.update-in-init',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'this.update() is called directly from inside init().',
    why: 'update() is framework-wrapped for cached revisits and live refreshes; calling it inside init() couples initial mount to refresh orchestration. Extract a private helper (e.g. _refresh()) called by both.',
    bad: 'async init() {\n  await this.update();\n}',
    good: 'async init() {\n  await this._refresh();\n}\nasync update() {\n  await this._refresh();\n}',
    docsId: 'getting-started/init-method'
  },
  {
    code: 'component.detached-update-isconnected',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Checking `.isConnected` inside `update()` fails when MultiRoute refreshes a detached cached view.',
    why: 'When switching between cached MultiRoute views, update() can execute before the element is re-attached to the DOM, making `.isConnected` false. Check `child.parentElement === container` instead.',
    bad: 'async update() {\n  if (!this.isConnected) return;\n}',
    good: 'async update() {\n  if (this.$child.parentElement !== this.$host) this.$host.appendChild(this.$child);\n}',
    docsId: 'getting-started/update-method'
  },
  {
    code: 'component.async-before-destroy',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'beforeDestroy() is declared async, but Slice does not await it.',
    why: 'Teardown runs synchronously during destroyComponent / destroyByContainer; awaiting inside beforeDestroy runs after the component is already detached.',
    bad: 'async beforeDestroy() {\n  await this.cleanup();\n}',
    good: 'beforeDestroy() {\n  this.cleanup();\n}',
    docsId: 'getting-started/before-destroy'
  },
  {
    code: 'component.dead-teardown',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Component defines destroy()/dispose()/teardown() instead of beforeDestroy().',
    why: 'Slice Controller only calls `beforeDestroy()`. A method named destroy/dispose/teardown is dead code unless invoked manually.',
    bad: 'destroy() {\n  clearInterval(this._timer);\n}',
    good: 'beforeDestroy() {\n  clearInterval(this._timer);\n}',
    docsId: 'getting-started/before-destroy'
  },
  {
    code: 'component.global-listener-leak',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'window/document addEventListener call has no matching removeEventListener or { once / signal } cleanup.',
    why: 'Global listeners outlive the component after teardown, leaking memory and firing handlers on detached instances.',
    bad: 'window.addEventListener("resize", () => this._layout());',
    good: 'this._ac = new AbortController();\nwindow.addEventListener("resize", () => this._layout(), { signal: this._ac.signal });\n// beforeDestroy(): this._ac.abort();',
    docsId: 'getting-started/before-destroy'
  },
  {
    code: 'component.unsafe-innerhtml-clear',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: 'ast',
    summary: 'Clearing `.innerHTML = ""` without calling destroyByContainer() leaks child Slice components.',
    why: 'Replacing or clearing innerHTML removes DOM nodes without invoking beforeDestroy(), leaving orphaned instances registered in slice.controller.activeComponents.',
    bad: 'this.$list.innerHTML = "";',
    good: 'slice.controller.destroyByContainer(this.$list);\nthis.$list.replaceChildren();',
    fixCommand: 'Run "slice doctor --fix --only component.unsafe-innerhtml-clear".',
    docsId: 'getting-started/before-destroy'
  },
  {
    code: 'component.duplicate-static-sliceid-in-loop',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'slice.build() uses a constant string literal `sliceId` inside a loop without `singleton: true`.',
    why: 'Every sliceId must be unique in slice.controller.activeComponents; reusing a constant literal sliceId inside a loop causes all iterations after the first to fail registration and return null.',
    bad: "for (const item of items) {\n  await slice.build('Card', { sliceId: 'item-card', title: item.title });\n}",
    good: "for (const item of items) {\n  await slice.build('Card', { sliceId: `item-card-${item.id}`, title: item.title });\n}",
    docsId: 'getting-started/build-method'
  },
  {
    code: 'component.double-init-call',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Component or Service `.init()` is called manually after `slice.build()`, running initialization twice.',
    why: 'slice.build() already runs the constructor and awaits init() before returning the instance. Calling `.init()` again duplicates listeners/children and crashes on fixed sliceIds.',
    bad: "const store = await slice.build('DataStore', { singleton: true });\nawait store.init();",
    good: "const store = await slice.build('DataStore', { singleton: true });",
    docsId: 'getting-started/init-method'
  },
  {
    code: 'component.shadow-dom-attach',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Visual component calls `this.attachShadow()`, which breaks Slice light-DOM lifecycle and theming.',
    why: 'Slice templates (slice.attachTemplate), global component CSS/ThemeManager, Translator data-t marks, Controller.childrenIndex, and destroyByContainer all walk light DOM. Shadow DOM isolates children from teardown and theme styles.',
    bad: "constructor() {\n  super();\n  this.attachShadow({ mode: 'open' });\n}",
    good: "constructor(props) {\n  super();\n  slice.attachTemplate(this);\n  slice.controller.setComponentProps(this, props);\n}",
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'component.timer-leak',
    category: 'lifecycle',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Component starts `setInterval()` with no matching `clearInterval()` in the file.',
    why: 'An uncleared interval keeps firing callbacks and retaining the component instance in memory after teardown or route changes.',
    bad: "init() {\n  setInterval(() => this._tick(), 1000);\n}",
    good: "init() {\n  this._timer = setInterval(() => this._tick(), 1000);\n}\nbeforeDestroy() {\n  clearInterval(this._timer);\n}",
    docsId: 'getting-started/before-destroy'
  },
  {
    code: 'component.missing-custom-element-define',
    category: 'component',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Registered Visual component extends HTMLElement without calling `customElements.define(...)`.',
    why: 'Browsers throw `TypeError: Illegal constructor` when `slice.build()` instantiates an HTMLElement subclass that was never registered with `customElements.define("slice-...", MyClass)`.',
    bad: "export default class StatusPill extends HTMLElement {\n  constructor(props) { super(); slice.attachTemplate(this); }\n}",
    good: "export default class StatusPill extends HTMLElement {\n  constructor(props) { super(); slice.attachTemplate(this); }\n}\ncustomElements.define('slice-status-pill', StatusPill);",
    docsId: 'getting-started/component-anatomy'
  },

  // ── Security ──────────────────────────────────────────────────────────────
  {
    code: 'component.unsafe-innerhtml-xss',
    category: 'security',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Interpolated template literal assigned to `.innerHTML` without HtmlService.sanitize() or esc().',
    why: 'Interpolating unescaped expressions into innerHTML creates an XSS vector. Use `.textContent` for plain text, or sanitize rich HTML with HtmlService / an escape helper.',
    bad: 'this.$bio.innerHTML = `<p>${user.bio}</p>`;',
    good: 'this.$bio.textContent = user.bio;\n// or rich HTML: this.$bio.innerHTML = html.sanitize(richHtml);',
    docsId: 'getting-started/component-anatomy'
  },

  // ── Static Props ──────────────────────────────────────────────────────────
  {
    code: 'prop.reserved-directive',
    category: 'props',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'Reserved build directive (id, sliceId, or singleton) declared in static props.',
    why: 'The runtime strips id/sliceId/singleton before prop setters execute, so declaring them in static props is a silent no-op.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.invalid-type',
    category: 'props',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'static props declares an unknown type name.',
    why: 'Slice validates and generates types only for string, number, boolean, object, array, function, and any.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.schema-type-mismatch',
    category: 'props',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'static props declares `schema` on a prop whose type does not include "object".',
    why: 'Nested `schema` metadata only applies to object props.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.items-type-mismatch',
    category: 'props',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'static props declares `items` on a prop whose type does not include "array".',
    why: 'Element `items` metadata only applies to array props.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.allowed-values-mismatch',
    category: 'props',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'static props `allowedValues` entries do not match the declared prop type.',
    why: 'Mismatched allowedValues break static type generation and runtime expectations.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.computed-metadata',
    category: 'props',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'static props metadata is dynamically computed and degrades to `any` in generated types.',
    why: 'slice types generate statically resolves literals, top-level consts, Object.freeze, spreads, and relative const exports, but cannot evaluate arbitrary runtime calls.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.type-any',
    category: 'props',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'static props uses type "any" instead of a concrete type.',
    why: 'Concrete types catch prop mismatches in `slice typecheck` and improve IDE/agent autocomplete.',
    docsId: 'getting-started/static-props'
  },
  {
    code: 'prop.required-no-default',
    category: 'props',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'static props marks a prop as required without a safe default value.',
    why: 'Providing a safe default prevents undefined crashes during early renders or debugger inspection.',
    docsId: 'getting-started/static-props'
  },

  // ── Routes ────────────────────────────────────────────────────────────────
  {
    code: 'route.syntax-error',
    category: 'routes',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'src/routes.js has a JavaScript syntax error.',
    why: 'The browser loads src/routes.js directly; a syntax error breaks all client-side navigation.',
    docsId: 'getting-started/routing'
  },
  {
    code: 'route.unresolved-import',
    category: 'routes',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'src/routes.js imports a relative module that does not exist.',
    why: 'routes.js is served as-is to the browser; an unresolved import fails module evaluation and stops routing.',
    docsId: 'getting-started/routing'
  },
  {
    code: 'route.colon-param',
    category: 'routes',
    severity: 'warning',
    blocksBuild: false,
    fixable: 'ast',
    summary: 'Route path uses Express-style `:param` syntax instead of Slice `${param}`.',
    why: 'Slice Router only compiles `${param}` placeholders; `:param` is treated as a literal URL segment and never matches.',
    bad: "{ path: '/users/:id', component: 'UserPage' }",
    good: "{ path: '/users/${id}', component: 'UserPage' }",
    fixCommand: 'Run "slice doctor --fix --only route.colon-param".',
    docsId: 'getting-started/routing'
  },
  {
    code: 'route.unregistered-component',
    category: 'routes',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Route references a component name not registered in components.js.',
    why: 'Navigating to that route calls slice.build(name) and fails when the component is absent from components.js.',
    docsId: 'getting-started/routing'
  },
  {
    code: 'route.missing-update',
    category: 'routes',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Dynamic routed view does not implement update(), so cached MultiRoute/Router revisits show stale data.',
    why: 'Router and MultiRoute reuse cached view instances and invoke `update()` on revisit instead of re-running `init()`.',
    bad: 'export default class OrdersView extends HTMLElement {\n  async init() { await this._load(); }\n}',
    good: 'export default class OrdersView extends HTMLElement {\n  async init() { await this._load(); }\n  async update() { await this._load(); }\n}',
    docsId: 'getting-started/update-method'
  },
  {
    code: 'route.history-bypass',
    category: 'routes',
    severity: 'warning',
    blocksBuild: false,
    fixable: 'ast',
    summary: 'Direct history.pushState/replaceState bypasses Slice Router state.',
    why: 'Mutating history directly desynchronizes slice.router.activeRoute, document titles, and router:change listeners. Use slice.router.navigate().',
    bad: "window.history.replaceState({}, '', '/orders');",
    good: "slice.router.navigate('/orders', { replace: true });",
    fixCommand: 'Run "slice doctor --fix --only route.history-bypass".',
    docsId: 'getting-started/routing'
  },
  {
    code: 'route.native-internal-link',
    category: 'routes',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Raw internal `<a href="/...">` triggers a full page reload in a routed Slice SPA.',
    why: 'Plain internal anchors reload the document and wipe in-memory Slice state. Use Visual/Link or intercept clicks with slice.router.navigate().',
    bad: '<a href="/settings">Settings</a>',
    good: '<!-- Build Visual/Link in JS, or intercept click with e.preventDefault() + slice.router.navigate() -->',
    docsId: 'getting-started/routing'
  },

  // ── CSS ───────────────────────────────────────────────────────────────────
  {
    code: 'component.css-unscoped',
    category: 'css',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Component CSS selector is not scoped under the component custom-element tag.',
    why: 'Slice component CSS is light-DOM global; unscoped selectors leak into other views. Prefix with the component tag (or opt out with `/* slice:unscoped */`).',
    bad: '.title { color: red; }',
    good: 'slice-user-card .title { color: red; }',
    docsId: 'getting-started/component-anatomy'
  },
  {
    code: 'css.hidden-overridden-by-display',
    category: 'css',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Component sets `.hidden` (or uses `<dialog>`) while its CSS declares `display:` without a `[hidden]` / `:not([open])` rule.',
    why: 'Author CSS always overrides the browser User-Agent `[hidden] { display: none }` and `dialog:not([open]) { display: none }` rules, so setting `el.hidden = true` silently fails to hide the element.',
    bad: 'slice-row { display: flex; }',
    good: 'slice-row { display: flex; }\nslice-row[hidden] { display: none; }',
    docsId: 'getting-started/component-anatomy'
  },

  // ── Events ────────────────────────────────────────────────────────────────
  {
    code: 'events.undeclared-event',
    category: 'events',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Event emitted or subscribed is not declared in slice.events.register(...).',
    why: 'When a project opts into the event registry, undeclared literal event names trigger dev warnings and usually indicate a typo or stale contract.',
    bad: "slice.events.emit('toats:show', { text: 'Saved' });",
    good: "slice.events.register({ 'toast:show': { payload: { text: 'string' } } });\nslice.events.emit('toast:show', { text: 'Saved' });",
    docsId: 'event-registry'
  },

  // ── Server ────────────────────────────────────────────────────────────────
  {
    code: 'server.syntax-error',
    category: 'server',
    severity: 'error',
    blocksBuild: true,
    fixable: false,
    summary: 'api/index.js has a syntax error.',
    why: 'slice build bundles src/ and does not execute api/index.js; a syntax error there crashes production deploys.',
    docsId: 'project-architecture/server-entrypoint'
  },
  {
    code: 'server.express5-sendfile-abs',
    category: 'server',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Express 5 project calls res.sendFile(path.join(...)) with an absolute path instead of `{ root }`.',
    why: 'Express 5 rejects absolute paths passed directly to res.sendFile() with 500 Not Found unless `{ root }` is passed.',
    bad: "res.sendFile(path.join(__dirname, '..', 'dist', 'App', 'index.html'));",
    good: "res.sendFile('index.html', { root: path.join(__dirname, '..', 'dist', 'App') });",
    docsId: 'project-architecture/server-entrypoint'
  },

  // ── SEO, Translator, Docs & Tooling ───────────────────────────────────────
  {
    code: 'doctor.seo',
    category: 'seo',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'SEO configuration is missing, invalid, or has warnings in seo.json.',
    why: 'Without a valid seo.json manifest, all routes share one <head> and unknown paths return 200 soft-404s.',
    fixCommand: 'Run "slice seo check" for full details.',
    docsId: 'project-architecture/seo'
  },
  {
    code: 'seo.sitemap-stale',
    category: 'seo',
    severity: 'warning',
    blocksBuild: false,
    fixable: 'artifact',
    summary: 'src/public/sitemap.xml is missing or out of date relative to seo.json.',
    why: 'The sitemap is a committed deploy artifact; stale sitemaps cause search engines to index removed or missing routes.',
    fixCommand: 'Run "slice doctor --fix --only seo.sitemap-stale" or "slice seo sitemap --yes".',
    docsId: 'project-architecture/seo'
  },
  {
    code: 'doctor.translator',
    category: 'translator',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Translator is unconfigured or has missing/invalid locale keys.',
    why: 'Missing translation keys fall back to raw key strings in the UI.',
    fixCommand: 'Run "slice translator check" for the full report.',
    docsId: 'translator'
  },
  {
    code: 'docs.drift',
    category: 'docs',
    severity: 'warning',
    blocksBuild: false,
    fixable: 'artifact',
    summary: 'Generated AGENTS.md inventories, generated types, or event docs are out of date.',
    why: 'Coding agents and developers rely on current AGENTS.md inventories and event catalogs to navigate the project accurately.',
    fixCommand: 'Run "slice doctor --fix --only docs.drift" or "slice docs generate".',
    docsId: 'getting-started/documentation-and-agents'
  },
  {
    code: 'types.missing',
    category: 'tooling',
    severity: 'warning',
    blocksBuild: false,
    fixable: 'artifact',
    summary: 'Generated Slice type declaration file (src/slice-build.generated.d.ts) is missing.',
    why: 'Without generated declarations, IDE intellisense and `slice typecheck` cannot validate slice.build() props or event payloads.',
    fixCommand: 'Run "slice doctor --fix --only types.missing" or "slice types generate".',
    docsId: 'cli-commands'
  },
  {
    code: 'skill.version-drift',
    category: 'tooling',
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    summary: 'Installed slice-js-developer skill targets a different framework major version.',
    why: 'An outdated coding-agent skill causes agents to emit deprecated APIs or outdated CLI flags.',
    fixCommand: 'Run "slice skill add --force" to align the installed skill with your slicejs-web-framework version.',
    docsId: 'cli-commands'
  }
];

const catalogMap = new Map();
for (const entry of INITIAL_RULES) {
  catalogMap.set(entry.code, Object.freeze({ ...entry }));
}

/**
 * Registers an additional rule into the catalog at runtime (for extensibility/tests).
 */
export function registerRule(rule) {
  if (!rule?.code) throw new Error('Rule definition must include a `code`.');
  const frozen = Object.freeze({
    severity: 'warning',
    blocksBuild: false,
    fixable: false,
    ...rule
  });
  catalogMap.set(frozen.code, frozen);
  return frozen;
}

export function getRule(code) {
  return catalogMap.get(code) || null;
}

export function getAllRuleCodes() {
  return [...catalogMap.keys()];
}

export function listRules({ category, severity, fixable } = {}) {
  let rules = [...catalogMap.values()];
  if (category) {
    const normalized = String(category).trim().toLowerCase();
    rules = rules.filter((r) => r.category === normalized);
  }
  if (severity) {
    const normalized = String(severity).trim().toLowerCase();
    rules = rules.filter((r) => r.severity === normalized);
  }
  if (fixable) {
    rules = rules.filter((r) => Boolean(r.fixable));
  }
  return rules;
}

export const RULE_CATALOG = Object.freeze([...catalogMap.values()]);
