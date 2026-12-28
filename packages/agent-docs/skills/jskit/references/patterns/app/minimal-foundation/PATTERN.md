---
id: app/minimal-foundation
title: Minimal JSKIT application foundation
summary: A concrete Fastify, Vue, and JSKIT application foundation for products that do not yet need the full adaptive shell.
keywords: app, fastify, foundation, minimal, server, vite, vue
requires: @jskit-ai/http-runtime, @jskit-ai/kernel
---

# Minimal JSKIT application foundation

## Use when

Use this pattern when establishing a new JSKIT web application in an existing
project repository and the product does not yet need the full adaptive shell,
settings navigation, or placement topology. It provides a working server,
client bootstrap, app-local provider package, one public surface, linting, unit
tests, browser tests, and the normal build entrypoints.

The example is a concrete application named `reading-room`. Copy the useful
files into the project root, rename the application in normal source and
package metadata, and then edit the product-facing page. The name is spelt in
`package.json`, `app.json` and `index.html`'s `<title>` (the app's name, which
the shell's messages use), and, once the app adds sign-in, in the
`auth/auth-surface` pattern's `src/components/AppBrand.vue` (the brand on the
sign-in screens); rename them together. The files become ordinary application
source immediately.

## Do not use when

Do not use this pattern when the application already has an established
server/client foundation. Do not replace a working app merely to make it
resemble the example. Prefer the shell foundation when responsive navigation,
settings, or placement contributions are already clear requirements.

## Product decisions

Decide the application name, first useful route, public versus authenticated
surface access, and whether the product needs the adaptive shell. These are
product decisions for the user and agent; this pattern does not ask a
questionnaire or infer tenancy, authentication, or database requirements.

## Invariants

- Preserve `.git` and all unrelated project and agent context.
- Pages start with useful content and actions, never a default page header or
  standalone heading.
- Refuse or resolve real destination-file collisions before copying.
- Keep `packages/main` limited to app composition and lightweight glue.
- Declare `packages/*` as an npm workspace and depend on app-local packages by
  their exact package versions, never through `file:` paths.
- Use package public APIs; do not deep-import package internals.
- Keep one server entry, one client bootstrap, and explicit surface access.
- Keep one app-owned `npm run develop` entry that runs the API on loopback and
  Vite on the host-supplied preview port; do not require a host to infer or
  supervise framework-specific processes.
- Keep Vite's default `resolve.preserveSymlinks: false` so linked application
  packages resolve to mutable `/packages/` source during development.
- If the application adds a production service worker, never cache Vite
  development paths. Cache JavaScript and CSS only through content-hashed
  `/assets/` URLs.
- `server.js` sends the web build through `createWebBuildResponses({ distRoot })`
  from `@jskit-ai/kernel/server/http`, never `reply.sendFile()` itself: its
  `sendFile(reply, path)` keeps each content-hashed file under `assets/` for a
  year, immutable, and compresses it with brotli or gzip; its
  `sendDocument(reply, document)` sends the page with `Cache-Control: no-cache`
  ([Serving the build](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/site/guide/framework/speed-pass.md#serving-the-build)).
- Treat copied files as app-owned source. Do not add provenance, ownership
  markers, receipts, ledgers, or operation-history state.
- Keep browser dependencies aligned with the execution environment that will
  run the tests. A managed runner supplies its exact Playwright version.
- Server code the application adds follows
  [typed features](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/site/guide/framework/typed-features.md):
  a provided capability exports its type from `types.js`; collaborators arrive
  through declared capabilities, typed in a JSDoc `@param` and required, never
  probed or defaulted to nothing; slots are `optional` tokens with a named
  default; one `create<Name>Actions({ <api> })` per feature returns frozen
  actions whose `execute` is one call; every `create*` returns a frozen object
  of named functions; one copy of each helper per package; files stay under
  1,200 lines and functions under 600. `createServer({ runtimeEnv })` requires
  the environment it runs with, typed as the kernel's `RuntimeEnv` (the process
  environment, string values: `resolveRuntimeEnv()` keeps `PORT` a string), and
  `server.js` takes `API_BASE_PATH` and `toRequestPathname` from the kernel's
  `shared/surface/paths`. `server/lib/envFile.js` loads `.env` once per process
  for every entry point. `server/lib/loggerOptions.js` gives Fastify's logger
  the level `LOG_LEVEL` names, info without one (`jskit test` and the browser
  test servers set warn, so a test server does not log every request), and
  pino's error serializer under `error` as well as `err`, so
  `logger.error({ error }, "...")` keeps the error's message and stack. `eslint.config.mjs` holds
  server and shared code to every typed-features rule (`typedFeaturesConfig`),
  client code (`src/**` and `packages/*/src/client/**`, Vue components
  included) to the client rules (`clientFeaturesConfig`), all hand-written
  code to the size limits (`sizeLimitsConfig`), and server, config and script
  code to the formatter (`formatterConfig`), all as errors, so `npm run lint`
  reports code that breaks the
  [typed features guide](https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features)
  or the
  [client features guide](https://mobily-enterprises.github.io/jskit-ai/guide/framework/client-features).
  Client code the application adds keeps simple, direct code first, and types
  each provider hook with `@jskit-ai/kernel/client/types`.

## Framework APIs

The example composes `@jskit-ai/kernel` for provider/runtime composition and
`@jskit-ai/http-runtime` for the web runtime. `packages/main` demonstrates the
app-local provider boundary. Vite, Vue Router, Pinia, Vuetify, Fastify, and Vue
Query remain normal application dependencies.

## Example files

`example/` is a complete concrete application tree. Copy only after inspecting
collisions. Rename `example/gitignore` to `.gitignore` in the application;
the neutral filename ensures npm publishes the reference asset. Managed preview
identity belongs to the authentication surface pattern, not the neutral
foundation.

Important starting points are:

- `example/package.json`
- `example/server.js`, `example/bin/server.js`, and `example/bin/develop.js`
- `example/src/main.js` and `example/src/App.vue`
- `example/config/public.js`
- `example/packages/main/`
- `example/tests/`

## Variation points

Rename the package and title, replace the home page with the first real
product surface, add capabilities through their owning packages, and change
surface access deliberately. Add authentication, database, CRUD, shell, or
mobile patterns only when chosen. Do not pre-emptively include them.

## Development warmup

Keep development-server warmup limited to the selected application entry.
Warming every page and component transforms and caches screens before they are
visited, increasing startup work and memory as the application grows. Add a
specific frequently used file only when a measured loading delay justifies it.
Keep dependency optimization separate: reducing warmup does not require disabling
the dependency scanner or JSKIT's installed-package optimization settings.
The bootstrap plugin scans local client entries and their shared imports before
page loading. Do not exclude local package roots from optimization: Vite already
keeps their real paths as source, and exclusions hide their dependency imports.
Keep the example's Vuetify component/directive includes because auto-imports are
introduced after the initial scan.

## Verification

Keep the initial loading shell in `index.html`, with its critical inline styles
and Reload link. It must not depend on JavaScript, external fonts, or framework
components. Adapt its skeleton to the product without adding host branding.
Vue replaces it on mount; the bootstrap failure handler retains an actionable
error. A failed module download still leaves the static Reload link available.
Preserve `tests/e2e/startup.spec.ts`: it holds JavaScript requests while proving
visible loading feedback, with its layout checked at three widths, then releases
them and proves mounting. Like every browser test, it runs on the production
build, which `browserTestConfig()` makes once and reuses while its inputs are
unchanged.

After adapting the example, install the declared packages once and run
`npm run develop` for the live application. Then run the application's lint,
server tests, client tests, and focused browser smoke; the browser tests build
the frontend themselves, so no separate production build step is needed.
Confirm `/api/health` and the first product route. The health route answers
from the installed runtime's `health.check()` after `createInstalledRuntime`, so
it returns `503` while a registered check, such as the database's, fails.

## Avoid

- Do not run a scaffold questionnaire.
- Do not create a temporary app and copy its result over the project.
- Do not force-overwrite an existing repository.
- Do not keep `reading-room` names that no longer describe the product.
- Do not add a hidden file recording that this pattern was copied.
- Do not turn the example into a field interpolation language.
- Do not probe a collaborator, default one to `null`, `{}` or a no-op, fill a
  slot with a setter after construction, or keep a module-level registry.
