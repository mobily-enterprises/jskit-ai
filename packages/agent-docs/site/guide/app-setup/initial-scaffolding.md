---
title: Application foundations
description: Understand and adapt JSKIT's tested minimal and adaptive-shell source patterns.
---

# Application foundations

JSKIT publishes tested source patterns instead of constructing an application
through a questionnaire. A foundation is a concrete reference application an
agent can copy, adapt, compose, or use as evidence.

## The adaptive-shell foundation

[`app/shell-foundation`](/patterns/app/shell-foundation) is the normal
browser-product baseline. It includes:

- Fastify server and health endpoint
- Vue/Vite client bootstrap
- app-local provider package
- responsive JSKIT shell
- surfaces, placements, topology, and settings
- lint, unit, client, build, and browser configuration

It has no accounts. Adding authentication through `auth/auth-surface` also adds
the standard managed-preview login (`tools/preview-identity` and its
`#### Preview identity` Outputs block).

Use it when navigation and settings are real product requirements. Replace its
home content and vocabulary; do not preserve the concrete `reading-room` name
when it is wrong for the product.

## The minimal foundation

[`app/minimal-foundation`](/patterns/app/minimal-foundation) keeps the same
server/client/package boundaries but does not install the full adaptive shell.
Use it for deliberately small or unusual products, not as a temporary hurdle
before installing what was already known to be required.

## Safe realization inside an existing repository

Read the entire selected `PATTERN.md` first. Each public pattern page links its
complete example source tree. Copy or author files directly in the initialized
project. Always preserve `.git`; when present, also preserve
existing project and agent context, including roots such as:

```text
.git/
.agents/
.codex/
```

Inspect every collision. A direct pattern copy must never need `--force` and
must never work through a temporary directory. Rename the packaged `gitignore`
asset to `.gitignore` when using it.

Keep the foundation's `packages/*` npm workspace declaration. Root and local
workspace manifests depend on app-local packages by their exact package
versions, not through `file:` paths. This lets npm resolve one coherent graph
and lets `npm run jskit:update` and `npm run jskit:check` inspect every manifest.

## Development modules and service-worker caching

Keep Vite's default `resolve.preserveSymlinks: false`. Linked application
packages under `node_modules/@local/` must resolve through their real
`/packages/` source paths during development. This keeps them watched as
mutable source and served with revalidation instead of a dependency `?v=` URL
and one-year immutable browser caching. The JSKIT client bootstrap plugin also
restores this safe setting for existing applications that still specify
`preserveSymlinks: true`.

The plugin adds the resolved client entries behind its virtual bootstrap to
Vite's dependency scan. Keep local packages as source rather than listing their
roots in `optimizeDeps.exclude`: excluding them also hides their transitive
browser dependencies from the scan and can trigger dependency rebuilds while a
page is loading. Explicit package-owned exclusions remain supported and their
client entries are scanned separately. Keep Vuetify's auto-imported components
and directives in `optimizeDeps.include`, as shown in the foundation configs;
those imports are introduced after scanning.

The foundations do not install a service worker. If an application adds PWA
caching, register it only for production and never cache development module
paths beginning with `/@fs/`, `/@id/`, `/@vite/`, `/node_modules/`,
`/packages/`, or `/src/`. Cache production JavaScript and CSS only through
content-hashed `/assets/` URLs. Fonts, images, and explicitly selected shell
files may use their own deliberate production policies.

## Ownership after copying

All copied files are ordinary application source. The pattern package does not
own future edits. There is no generated-file header, pattern receipt, template
hash, completion record, or replay journal. Framework packages continue to own
their public runtime APIs; the application owns its product source.

## Loading and errors

The foundations' home page reads nothing, so it has no loading state of its
own: it shows the product's empty state until the app adds its first screen.
A screen that loads shows structure-matching skeletons, never generic
spinners. Keep failures local when a
resource cannot render; use shared toast/snackbar feedback for transient user
commands so errors do not push the working page down.

## Health endpoint

Both foundations register `GET /api/health` after `createInstalledRuntime` and
answer from the installed runtime's `health.check()`: `200` with
`{ ok: true, checks, app }` when every check the installed packages register
passes, and `503` with `ok: false` when one fails. `@jskit-ai/database-runtime`
registers a `database` check that runs `select 1`. Each check has two seconds;
a failure is logged on the server and the response only names which checks
passed, so the route can stay public for load balancers and uptime monitors.
Requests that arrive while a check runs share it. An application that adopted
an older foundation, where the route answered `ok: true` before the runtime was
created, moves the route after `createInstalledRuntime` in the same way.

A package adds its own check through the optional `runtime.health`
capability: `optional: { health: "runtime.health" }`, then
`health?.register("queue", () => queue.ping())` in `setup()`. The check resolves
when healthy and rejects or hangs when not.

## Security headers

`createInstalledRuntime` adds security headers to every response its Fastify
server sends, including error and not-found responses. A route that sets one of
these headers itself keeps its own value.

| Header | When | Default |
| --- | --- | --- |
| `X-Content-Type-Options: nosniff` | always | on |
| `Referrer-Policy` | always | `strict-origin-when-cross-origin` |
| `Strict-Transport-Security` | staging, production | `max-age=31536000` |
| `Content-Security-Policy: frame-ancestors` | staging, production | `'self'` |
| `Content-Security-Policy-Report-Only` | staging, production | the content policy below |
| `Cache-Control` | API answers (under `/api`), always | `no-store, no-cache, must-revalidate` |

Staging and production are `APP_ENV=staging` and `APP_ENV=production` (see
[Environments](/guide/framework/environments)), which the host sets beside
`NODE_ENV=production`, for example `env APP_ENV=production NODE_ENV=production
npm start`. Development and test send only nosniff and the Referrer-Policy, so
an editor's preview, such as Vibe64's, can frame the application and inject its
bridge script.

API answers carry the signed-in person's data, such as the session and its CSRF
token, so no browser or proxy keeps them: each answer under `/api`, a failure
or a 404 included, gets `Cache-Control: no-store, no-cache, must-revalidate`
unless its route set its own Cache-Control, as a public logo that may be kept
for a day does. Socket.IO answers on the HTTP server outside Fastify's hooks;
`@jskit-ai/realtime` gives its answers, such as its refusal of a long-polling
request (it takes WebSocket only) and the 101 that opens a WebSocket,
`X-Content-Type-Options: nosniff` and the same Cache-Control.

The content policy allows JSKIT's client: the application's own scripts and
WebAssembly, inline styles (Vuetify and the loading shell use them), images
from the application, `data:`, `blob:` and any HTTPS source, fonts and media
from the application and `data:`, same-origin requests and sockets, and no
plugins, foreign base URLs or foreign form posts. It is reported, not enforced,
by default: browsers log violations in the console without blocking anything,
because an application's own additions, such as a sign-in provider, an
analytics script or a map, are not known to JSKIT. Enforce it once the
application's pages run without violations. Framing is always enforced, since
browsers ignore `frame-ancestors` in a report-only policy.

Change the defaults in `config/server.js`:

```js
export const config = {
  securityHeaders: {
    // Another site that frames production, such as the editor that previews it.
    frameAncestors: ["'self'", "https://editor.example.com"],
    contentSecurityPolicy: {
      mode: "enforce", // "report-only" (default), "enforce" or "off"
      directives: {
        "connect-src": ["'self'", "https://auth.example.com"],
        "form-action": false // false leaves a directive out
      }
    }
  }
};
```

`noSniff: false`, `referrerPolicy: false`, `strictTransportSecurity: false`,
`frameAncestors: false` and `apiCacheControl: false` leave that header out;
`referrerPolicy`, `strictTransportSecurity` and `apiCacheControl` also take their
own header value. A directive's
sources replace JSKIT's for that directive; framing is set only through
`frameAncestors`. An invalid value stops the server from starting, and so does
an unknown setting (a misspelt key, say).

Two headers are off until the application sets them. `permissionsPolicy`, a
header value such as `'camera=(self), geolocation=(), payment=(self "https://js.stripe.com")'`,
is sent as `Permissions-Policy` on every response, in every environment.
`frameOptions`, `"DENY"` or `"SAMEORIGIN"`, is sent as `X-Frame-Options` for
browsers that predate `frame-ancestors`, in staging and production only, as
the framing rule is, so an editor's preview can still frame the application
in development. Keep it consistent with `frameAncestors`: `"SAMEORIGIN"`
matches the default `'self'`, and an application that lets another site frame
it leaves `frameOptions` unset.

A server whose installed packages' providers were collected when it was built,
such as a single-file release bundle with no `node_modules` to read, starts
`createStaticInstalledRuntime` from `@jskit-ai/kernel/server/platform` in place
of `createInstalledRuntime`, with the build's registry as
`installed: { providers, packageOrder, providerPackageOrder, globalUiPaths }`.
It is the same runtime: the same APP_ENV check, security headers, environment
page tag, other names (below), startup line and health runtime. A server
composed without either calls `registerSecurityHeaders(fastify, { config, env
})` and `registerRedirectHosts(fastify, { env })` from
`@jskit-ai/kernel/server/http` before it registers any plugin.

## Stopping

`createInstalledRuntime` stops every feature (each provider's `shutdown()`) from
Fastify's `onClose`, which runs once the server's close has ended every
connection, so a stop waits only for the requests under way:

- Fastify closes the connections idle when the close begins, and answers a
  request that arrives after it with `503` and `Connection: close`.
- Once the close begins, every answer says `Connection: close`, so a request
  under way then, such as a long poll, ends its connection when it is
  answered rather than after Fastify's 72 s keep-alive.
- `@jskit-ai/realtime` closes every page's WebSocket when the close begins
  ([Realtime](/guide/app-extras/realtime#shutdown)).

A route's own long-lived connection (a stream or another WebSocket) still holds
the close until its owner ends it, at Fastify's `preClose`.

## Other names

An application may answer at more than one name, such as `www.example.com`
beside `example.com`. `APP_REDIRECT_HOSTS` lists its other names,
comma-separated, and `createInstalledRuntime` sends a request for one of them
on to the same path and query at `APP_PUBLIC_URL` with a 301, before any route
answers it, so people, links and search engines end up at one address:

```sh
APP_PUBLIC_URL=https://example.com APP_REDIRECT_HOSTS=www.example.com,example.net npm start
```

The name is the request's Host, or the `X-Forwarded-Host` of a proxy the
server believes, the ones `TRUSTED_PROXIES` names or, on mobilynet, its edge
(see [Authentication](/guide/app-setup/authentication#sign-in-protection));
a client's own `X-Forwarded-Host` changes nothing. `APP_PUBLIC_URL`'s own name
and every name the setting doesn't list, such as the instance's own name or
address a load balancer's health check uses, are served as before. Each name
still needs its own DNS record and certificate where the application is
hosted; the host that routes the names to the application usually sets both
settings. The server refuses to start when `APP_REDIRECT_HOSTS` is set without
an http or https `APP_PUBLIC_URL`, when an entry is not a host name (a scheme,
port, path or wildcard), and when it lists `APP_PUBLIC_URL`'s own name. Without
the setting, nothing changes.

## Verification

Pattern contract tests keep both examples concrete, parseable, npm-published,
free from interpolation tokens, and aligned with their public dependencies.
After adapting a foundation, verify the actual application rather than
comparing it byte-for-byte with the example.
