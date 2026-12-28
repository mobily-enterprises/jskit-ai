---
id: app/shell-foundation
title: Adaptive-shell JSKIT application foundation
summary: A concrete JSKIT web application foundation with responsive shell navigation, settings, placements, and browser verification.
keywords: app, foundation, material, navigation, placements, shell, vite, vue
requires: @jskit-ai/http-runtime, @jskit-ai/kernel, @jskit-ai/shell-web
---

# Adaptive-shell JSKIT application foundation

## Use when

Use this pattern for a new browser application that needs the normal JSKIT
adaptive shell: responsive navigation, route surfaces, settings, placement
topology, app-local providers, server/runtime composition, and representative
browser coverage. It is the normal starting point for a full JSKIT product.

The example is a concrete `reading-room` application. An agent may copy it
directly, adapt a narrow set of files, or use it as evidence while authoring a
different layout through the same public framework APIs.

## Do not use when

Do not impose this tree on an existing application. Do not use it for a
command-line service, an API-only service, or a product whose navigation model
is still unknown. Use the minimal foundation when the shell would be
premature.

## Product decisions

Decide the application name, initial surface, navigation vocabulary, public or
authenticated access, and which settings actually exist. Decide database,
authentication, tenancy, and domain capabilities separately. The pattern does
not convert those choices into a generator questionnaire.

## Invariants

- Materialize source inside the existing project without disturbing `.git` or
  any existing project/agent context.
- Pages start with useful content and actions, never a default page header or
  standalone heading.
- Inspect and resolve file collisions; never force-overwrite product source.
- Keep placements and topology explicit and use shell public components.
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
- Keep `packages/main` as composition and light glue, not a feature dumping
  ground.
- Declare `packages/*` as an npm workspace and depend on app-local packages by
  their exact package versions, never through `file:` paths.
- Preserve accessible navigation, 48px compact interaction targets, warm-cache
  state hydration, skeleton loading, and toast-based transient errors.
- Use public shell controls in browser tests rather than implementation-detail
  scrims or coordinates.
- Do not attach generator provenance, receipts, completion state, or replay
  history to copied source.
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

The example uses `@jskit-ai/shell-web` for layout, navigation, placement, and
adaptive shell testing; `@jskit-ai/kernel` for provider/runtime composition;
and `@jskit-ai/http-runtime` for the server boundary. Application routes,
placement declarations, surface access, and app-local providers remain normal
source files.

## Example files

`example/` contains the complete reference tree. Rename `example/gitignore` to
`.gitignore` when copying it to an app. Managed preview identity belongs to the
authentication surface pattern, not the shell foundation.

The shell files are the `shell/application-shell` pattern's example from
`@jskit-ai/shell-web`, and the remaining files are the minimal foundation's,
byte for byte, except the shell foundation's own files below. Change those
owners first and keep the copies identical.

The shell foundation's own files, which differ from the minimal foundation's
or exist in neither owner, so they are edited here:

- `example/package.json`
- `example/packages/main/package.json`
- `example/packages/main/src/client/index.js`
- `example/packages/main/src/client/providers/MainClientProvider.js`
- `example/tests/e2e/base-shell.spec.ts`

Read these together before adapting the shell:

- `example/src/App.vue`
- `example/src/components/ShellLayout.vue`
- `example/src/placement.js`
- `example/src/placementTopology.js`
- `example/config/surfaceAccessPolicies.js`
- `example/src/pages/home.vue`
- `example/src/pages/home/settings.vue`
- `example/tests/e2e/adaptive-shell.spec.ts`

## Variation points

Rename the example (its name is spelt in `package.json`, `app.json` and
`index.html`'s `<title>`, and, once the app adds sign-in, in the
`auth/auth-surface` pattern's `src/components/AppBrand.vue`; rename them
together), replace the home content, add or remove settings routes,
and change placements through their public contracts. Use package-owned
patterns for auth, users, databases, CRUD, realtime, and other capabilities.
Do not preinstall capabilities solely because they appear in another app.

## Development warmup

Keep the development-server warmup, dependency optimization, and Vuetify
includes exactly as the
[minimal foundation](../minimal-foundation/PATTERN.md) describes in its
Development warmup section.

## Verification

Keep the initial loading shell in `index.html` and preserve
`tests/e2e/startup.spec.ts` as the minimal foundation's Verification section
describes: like every browser test, it runs on the production build that
`browserTestConfig()` makes once and reuses.

Install the declared packages once, run `npm run develop` for the live
application, then run lint, server tests, client tests, and the adaptive browser
smoke at compact, medium, and expanded viewports; the browser tests build the
frontend themselves, so no separate production build step is needed.
Verify navigation through accessible controls and confirm there is no
horizontal overflow.

## Avoid

- Do not run `create-app` or reproduce its options in another command.
- Do not create a temporary scaffold directory.
- Do not require `.generated-ui-screen` or another magic class to recognize a
  valid screen.
- Do not add spinners for ordinary screen loading; use structure-matching
  skeletons.
- Do not push content down with persistent transient-error banners; use the
  standard toast/error presentation.
- Do not preserve historical template ownership after copying.
- Do not probe a collaborator, default one to `null`, `{}` or a no-op, fill a
  slot with a setter after construction, or keep a module-level registry.
